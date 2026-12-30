"use server";


import {
  getArgentinaDateKey,
  getArgentinaDateString,
  getArgentinaDayBounds,
  getArgentinaMinutesSinceMidnight,
} from "@/lib/argentina-time";
import { computeSlotsForDay } from "./slots";
import type { DateOverrideEntry, Slot, StaffScheduleEntry } from "./slots";
import { MercadoPagoConfig, Preference } from "mercadopago";
import { buildMpPaymentMethods, fetchShopMpPaymentConfig } from "@/lib/payments/mp-payment-config";
import { buildShopNotificationUrl, resolveShopMpToken } from "@/lib/payments/shop-mp";
import type { ActionResult } from "@/lib/types";
import { sendAppointmentConfirmationEmail, scheduleAppointmentReminderEmail } from "@/lib/email/booking-emails";
import { createRateLimiter } from "@/lib/rate-limiter";
import { headers } from "next/headers";
import type { DateOverride } from "@/lib/dashboard/shop/business-actions";
import { createStoreOrderRecord, type StoreCheckoutItem } from "@/lib/dashboard/store/public-store-actions";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { restoreOrderStock } from "@/lib/dashboard/store/stock";
import { isOverlapViolation } from "@/lib/db/overlap-violation";
import "server-only";
import { createAdminClient } from "../appointments/shared";
import { completedBookingCache } from "@/lib/booking-cache";
import { trackProductEvent } from "@/lib/analytics/product-events";

const slotsLimiter = createRateLimiter({ intervalMs: 60_000, maxRequests: 30 });

type AdminClient = Awaited<ReturnType<typeof createAdminClient>>;

/**
 * Lee excepciones/feriados del local para el flujo publico de reserva.
 * No exige membresia: un cliente logueado que no pertenece al local tambien
 * debe ver los dias/horarios bloqueados. El dashboard usa fetchShopDateOverrides
 * (con check de acceso).
 */
export async function fetchPublicShopDateOverrides(
  shopId: string,
  startDate: string,
  endDate: string
): Promise<ActionResult<DateOverride[]>> {
  try {
    if (!shopId) return { success: false, error: "LOCAL_INVALIDO" };
    const admin = await createAdminClient();
    const { data, error } = await admin
      .from("shop_date_overrides")
      .select("id, staff_id, date, is_closed, start_time, end_time, break_start, break_end")
      .eq("shop_id", shopId)
      .gte("date", startDate)
      .lte("date", endDate)
      .order("date", { ascending: true });

    if (error) return { success: false, error: error.message };

    return {
      success: true,
      data: (data || []).map((o) => ({
        id: o.id,
        staff_id: o.staff_id,
        staff_name: null,
        date: o.date,
        is_closed: o.is_closed,
        start_time: o.start_time?.slice(0, 5) ?? null,
        end_time: o.end_time?.slice(0, 5) ?? null,
        break_start: o.break_start?.slice(0, 5) ?? null,
        break_end: o.break_end?.slice(0, 5) ?? null,
        reason: null,
      })),
    };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : "Error al cargar excepciones" };
  }
}

/**
 * Find or create a customer for (shop_id, telefono).
 * Tolerant of concurrent duplicate inserts (unique_customer_phone_per_shop):
 * if the INSERT fails with 23505 we re-read the existing row and update it instead.
 * NEVER key the customer by the authenticated user id: customers.id es un uuid
 * generado y la identidad por cada local se resuelve por (shop_id, telefono).
 * user_id es solo informativo (nullable).
 */
export async function resolveCustomer(
  admin: AdminClient,
  input: {
    shopId: string;
    customerName: string;
    customerPhone: string;
    customerEmail?: string | null;
    authenticatedUserId?: string;
  }
): Promise<ActionResult<{ customerId: string }>> {
  const { shopId, customerName, customerPhone, customerEmail, authenticatedUserId } = input;

  const selectByPhone = () =>
    admin
      .from("customers")
      .select("id")
      .eq("shop_id", shopId)
      .eq("telefono", customerPhone)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

  const updateCustomer = (id: string, extra?: { user_id?: string }) =>
    admin
      .from("customers")
      .update({
        nombre: customerName,
        email: customerEmail ?? null,
        ...extra,
        updated_at: new Date().toISOString(),
      })
      .eq("id", id);

  const existing = await selectByPhone();
  if (existing.data) {
    const { error: updateError } = await updateCustomer(existing.data.id, {
      user_id: authenticatedUserId ?? undefined,
    });
    if (updateError) return { success: false, error: updateError.message };
    return { success: true, data: { customerId: existing.data.id } };
  }

  const { data: created, error: insertError } = await admin
    .from("customers")
    .insert({
      user_id: authenticatedUserId ?? null,
      shop_id: shopId,
      nombre: customerName,
      telefono: customerPhone,
      email: customerEmail ?? null,
    })
    .select("id")
    .single();

  if (insertError) {
    // Race: another request created this customer between our SELECT and INSERT.
    if (insertError.code === "23505") {
      const retry = await selectByPhone();
      if (retry.data) {
        const { error: updateError } = await updateCustomer(retry.data.id, {
          user_id: authenticatedUserId ?? undefined,
        });
        if (updateError) return { success: false, error: updateError.message };
        return { success: true, data: { customerId: retry.data.id } };
      }
    }
    return { success: false, error: insertError.message };
  }

  return { success: true, data: { customerId: created.id } };
}

type ComboService = { id: string; name: string; duration_minutes: number; price: number; pay_at_shop: boolean };
type ComboRow = { id: string; name: string; description: string | null; price: number; total_duration: number; duration_minutes: number | null; services: ComboService[] };

export async function fetchPublicCombos(shopId: string): Promise<ActionResult<ComboRow[]>> {
  try {
    const admin = await createAdminClient();

    const { data: combos, error } = await admin
      .from("combos")
      .select("id, name, description, price, duration_minutes")
      .eq("shop_id", shopId)
      .eq("active", true);

    if (error) return { success: false, error: error.message };
    if (!combos || combos.length === 0) return { success: true, data: [] };

    const comboIds = combos.map((c) => c.id);
    const { data: links } = await admin
      .from("combo_services")
      .select("combo_id, service_id")
      .in("combo_id", comboIds);

    const allServiceIds = [...new Set((links || []).map((l) => l.service_id))];
    const serviceById = new Map<string, ComboService>();

    if (allServiceIds.length > 0) {
      const { data: servicesData } = await admin
        .from("services")
        .select("id, name, duration_minutes, price, pay_at_shop")
        .in("id", allServiceIds);
      for (const s of servicesData || []) {
        serviceById.set(s.id, s as ComboService);
      }
    }

    const linkMap = new Map<string, ComboService[]>();
    for (const link of links || []) {
      const list = linkMap.get(link.combo_id) || [];
      const svc = serviceById.get(link.service_id);
      if (svc) list.push(svc);
      linkMap.set(link.combo_id, list);
    }

    const result: ComboRow[] = combos.map((combo) => {
      const services = linkMap.get(combo.id) || [];
      const total_duration = services.reduce((sum, s) => sum + (s.duration_minutes || 0), 0);
      return {
        id: combo.id,
        name: combo.name,
        description: combo.description,
        price: Number(combo.price) || 0,
        total_duration,
        duration_minutes: combo.duration_minutes ?? null,
        services,
      };
    });

    return { success: true, data: result };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : "Error al obtener combos" };
  }
}

const DAY_KEYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

const DEFAULT_WEEK_HOURS: Record<string, { open: boolean; start: string; end: string; break_start?: string | null; break_end?: string | null }> = {
  sunday:    { open: false, start: "09:00", end: "20:00" },
  monday:    { open: true,  start: "09:00", end: "20:00" },
  tuesday:   { open: true,  start: "09:00", end: "20:00" },
  wednesday: { open: true,  start: "09:00", end: "20:00" },
  thursday:  { open: true,  start: "09:00", end: "20:00" },
  friday:    { open: true,  start: "09:00", end: "20:00" },
  saturday:  { open: true,  start: "09:00", end: "20:00" },
};

function hhmmToMinutes(t: string): number {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
}
function minutesToHHmm(m: number): string {
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
}
function getWeekdayFromDateString(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function normalizeHours(raw: unknown): Record<string, { open?: boolean; start?: string; end?: string; break_start?: string | null; break_end?: string | null }> {
  if (!raw) return {};
  const parsed: Record<string, unknown> | null =
    typeof raw === "string" ? safeJsonParse(raw) : (raw as Record<string, unknown>);
  if (!parsed || typeof parsed !== "object") return {};

  const normalized: Record<string, { open?: boolean; start?: string; end?: string; break_start?: string | null; break_end?: string | null }> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (v && typeof v === "object") {
      normalized[k.toLowerCase()] = v as { open?: boolean; start?: string; end?: string };
    }
  }
  return normalized;
}

function safeJsonParse(s: string): Record<string, unknown> | null {
  try {
    let result: unknown = JSON.parse(s);
    let attempts = 0;
    // Doble parseo: si el resultado sigue siendo string, estÃ¡ escapado dos veces
    while (typeof result === "string" && attempts < 3) {
      result = JSON.parse(result);
      attempts++;
    }
    if (typeof result !== "object" || result === null) return null;
    return result as Record<string, unknown>;
  } catch {
    return null;
  }
}

function resolveDayHours(
  normalizedHours: Record<string, { open?: boolean; start?: string; end?: string; break_start?: string | null; break_end?: string | null }>,
  dayIndex: number
): { open: boolean; start: string; end: string; break_start?: string | null; break_end?: string | null } | null {
  const key = DAY_KEYS[dayIndex];
  const dayData = normalizedHours[key];
  if (dayData) {
    return {
      open: dayData.open === true,
      start: dayData.start || "09:00",
      end: dayData.end || "20:00",
      break_start: dayData.break_start || null,
      break_end: dayData.break_end || null,
    };
  }
  return null;
}

type ResolvedCombo = { name: string; price: number; services: ComboService[] };

/**
 * Resuelve un combo contra la base y devuelve sus valores reales.
 *
 * `createPublicComboAppointment` es un Server Action publico: sin sesion, sin
 * firma. Si el precio del combo o el de cada servicio vinieran del cliente,
 * cualquiera podria mandar comboPrice: 1, que es lo que se prorrateaba a cada
 * turno y terminaba siendo el `service_price` guardado y el monto cobrado.
 *
 * El ORDEN de los servicios se conserva del cliente a proposito: es el orden
 * que el cliente vio en pantalla y el que define los bloques de tiempo. Lo que
 * cambia es de donde salen nombre, duracion y precio.
 */
async function resolveComboFromDb(
  admin: SupabaseClient<Database>,
  shopId: string,
  comboId: string,
  clientServiceIds: string[]
): Promise<ResolvedCombo | null> {
  const { data: combo } = await admin
    .from("combos")
    .select("id, name, price, active, shop_id")
    .eq("id", comboId)
    .eq("shop_id", shopId)
    .maybeSingle();

  // Un combo inactivo o de otro local no se puede agendar. Sin este chequeo, el
  // comboId tambien seria controlados por el cliente.
  if (!combo || !combo.active) return null;

  const { data: links } = await admin
    .from("combo_services")
    .select("service_id")
    .eq("combo_id", comboId);

  const comboServiceIds = (links || []).map((l) => l.service_id);

  // El set de servicios tambien se valida: sin esto se podrian agregar
  // servicios sueltos al combo, o quitar los que el combo no incluye.
  const requested = new Set(clientServiceIds);
  if (
    comboServiceIds.length === 0 ||
    comboServiceIds.length !== requested.size ||
    comboServiceIds.some((id) => !requested.has(id))
  ) {
    return null;
  }

  const { data: services } = await admin
    .from("services")
    .select("id, name, duration_minutes, price, pay_at_shop, shop_id")
    .in("id", comboServiceIds);

  const byId = new Map((services || []).map((s) => [s.id, s]));

  // Todos tienen que existir, ser del mismo local y durar algo.
  if (byId.size !== comboServiceIds.length) return null;
  for (const s of byId.values()) {
    if (s.shop_id !== shopId) return null;
    if (!s.duration_minutes || s.duration_minutes <= 0) return null;
  }

  return {
    name: combo.name,
    price: Number(combo.price) || 0,
    services: clientServiceIds.map((id) => {
      const s = byId.get(id)!;
      return {
        id: s.id,
        name: s.name,
        // El guard de arriba ya salio con null si es null o <= 0.
        duration_minutes: s.duration_minutes ?? 0,
        price: Number(s.price) || 0,
        pay_at_shop: s.pay_at_shop,
      };
    }),
  };
}

const PENDING_PAYMENT_HOLD_MINUTES = 10;

function shouldBlockSlot(status: string | null | undefined, createdAt: string | null | undefined): boolean {
  if (status === "cancelled") return false;
  if (status !== "pending_payment") return true;
  if (!createdAt) return false;
  const createdAtMs = new Date(createdAt).getTime();
  if (Number.isNaN(createdAtMs)) return false;
  return Date.now() - createdAtMs <= PENDING_PAYMENT_HOLD_MINUTES * 60 * 1000;
}

async function cancelExpiredPendingPaymentAppointments(
  admin: Awaited<ReturnType<typeof createAdminClient>>,
  shopId: string
) {
  const cutoff = new Date(Date.now() - PENDING_PAYMENT_HOLD_MINUTES * 60 * 1000).toISOString();
  try {
    await admin
      .from("appointments")
      .update({ status: "cancelled", was_pending_payment: true })
      .eq("shop_id", shopId)
      .eq("status", "pending_payment")
      .lt("created_at", cutoff);
  } catch (e) {
    console.error("[booking] cleanup expired pending_payment appointments failed:", e);
  }
}

export async function fetchPublicAvailableSlots(
  shopId: string,
  serviceDuration: number,
  date: string,
  staffIds?: string[],
  serviceId?: string
): Promise<ActionResult<Slot[]>> {
  try {
    const headersList = await headers();
    const ip = headersList.get("x-forwarded-for")?.split(",")[0]?.trim() || headersList.get("x-real-ip") || "unknown";
    const rateCheck = await slotsLimiter.check(`fetch-slots:${ip}:${shopId}`);
    if (!rateCheck.allowed) {
      return { success: true, data: [] };
    }

    const admin = await createAdminClient();

    // Auto-cancel stale pending_payment appointments (expired hold) so they don't
    // remain as "occupied" forever and cause confusion/double-booking attempts.
    await cancelExpiredPendingPaymentAppointments(admin, shopId);

    const { data: shop } = await admin
      .from("shops")
      .select("business_hours")
      .eq("id", shopId)
      .maybeSingle();

    const dbHours = normalizeHours(shop?.business_hours);
    const dayIndex = getWeekdayFromDateString(date);
    const dayName = DAY_KEYS[dayIndex];

    const resolved = resolveDayHours(dbHours, dayIndex);
    let shopDayConfig = (resolved || DEFAULT_WEEK_HOURS[dayName])!;
    if (!shopDayConfig.open) return { success: true, data: [] };

    const [shopSh, shopSm] = shopDayConfig.start.split(":").map(Number);
    let shopOpenMinutes = shopSh * 60 + shopSm;
    const [shopEh, shopEm] = shopDayConfig.end.split(":").map(Number);
    let shopCloseMinutes = shopEh * 60 + shopEm;
    if (shopOpenMinutes >= shopCloseMinutes) return { success: true, data: [] };

    const { data: allStaff } = await admin
      .from("shop_memberships")
      .select("user_id")
      .eq("shop_id", shopId)
      .eq("is_active", true)
      .in("role", ["owner", "staff"]);

    const allStaffIds = (allStaff || []).map((s) => s.user_id);
    if (allStaffIds.length === 0) return { success: true, data: [] };

    // Find all staff who can perform the selected service
    let serviceCapableStaffIds: string[] = allStaffIds;
    if (serviceId) {
      const { data: serviceStaffRows } = await admin
        .from("staff_services")
        .select("staff_id")
        .eq("service_id", serviceId);
      const ids = (serviceStaffRows || []).map((r) => r.staff_id).filter(Boolean);
      if (ids.length > 0) serviceCapableStaffIds = ids;
    }

    // Narrow to selected staff if provided
    let poolIds = serviceCapableStaffIds;
    if (staffIds && staffIds.length > 0) {
      poolIds = staffIds.filter(id => serviceCapableStaffIds.includes(id));
    }
    if (poolIds.length === 0) return { success: true, data: [] };

    const staffIdsToQuery = poolIds;
    const { data: staffSchedules } = await admin
      .from("staff_schedules")
      .select("staff_id, day_of_week, is_active, start_time, end_time, break_start, break_end")
      .in("staff_id", staffIdsToQuery);

    // Se traen TODOS los dias, no solo el de hoy, para poder distinguir "no
    // cargo ningun horario" (hereda el del local) de "no trabaja ese dia".
    // Filtrando por `day_of_week` los dos casos son indistinguibles y un
    // part-time aparece disponible los dias que no configuro.
    const scheduleMap = new Map<string, StaffScheduleEntry>();
    const staffWithAnySchedule = new Set<string>();
    for (const s of staffSchedules || []) {
      staffWithAnySchedule.add(s.staff_id);
      if (s.day_of_week === dayIndex) scheduleMap.set(s.staff_id, s);
    }

    // Fetch date overrides for this date
    const overrideResult = await fetchPublicShopDateOverrides(shopId, date, date);
    const overrides = overrideResult.success ? (overrideResult.data || []) : [];
    const shopOverride = overrides.find(o => o.staff_id === null);

    // Build staff override map for fast lookup
    const staffOverrideMap = new Map<string, DateOverrideEntry>();
    for (const o of overrides) {
      if (o.staff_id) staffOverrideMap.set(o.staff_id, o);
    }

    if (shopOverride) {
      if (shopOverride.is_closed) {
        return { success: true, data: [] };
      }
      if (shopOverride.start_time && shopOverride.end_time) {
        const overrideStart = hhmmToMinutes(shopOverride.start_time);
        const overrideEnd = hhmmToMinutes(shopOverride.end_time);
        shopOpenMinutes = Math.max(shopOpenMinutes, overrideStart);
        shopCloseMinutes = Math.min(shopCloseMinutes, overrideEnd);
        if (shopOpenMinutes >= shopCloseMinutes) {
          return { success: true, data: [] };
        }
      }
      // Override break from shop override if provided
      if (shopOverride.break_start && shopOverride.break_end) {
        const bs = hhmmToMinutes(shopOverride.break_start);
        const be = hhmmToMinutes(shopOverride.break_end);
        if (shopOpenMinutes < bs && bs < be && be < shopCloseMinutes) {
          shopDayConfig = {
            ...shopDayConfig,
            break_start: shopOverride.break_start,
            break_end: shopOverride.break_end,
          };
        }
      }
    }

    const { start: dayStart, end: dayEnd } = getArgentinaDayBounds(date);
    const { data: appointmentsRaw } = await admin
      .from("appointments")
      .select("start_time, end_time, staff_id, status, created_at")
      .eq("shop_id", shopId)
      .lt("start_time", dayEnd.toISOString())
      .gt("end_time", dayStart.toISOString());

    const appointments = (appointmentsRaw || []).filter((apt) =>
      shouldBlockSlot(apt.status as string | null | undefined, apt.created_at as string | null | undefined)
    );

    const { data: pendingBookings } = await admin
      .from("pending_bookings")
      .select("start_time, end_time, staff_id")
      .eq("shop_id", shopId)
      .eq("status", "pending")
      .gt("expires_at", new Date().toISOString())
      .lt("start_time", dayEnd.toISOString())
      .gt("end_time", dayStart.toISOString());

    const allBlocks = [
      ...appointments,
      ...(pendingBookings || []).map((pb) => ({
        start_time: pb.start_time,
        end_time: pb.end_time,
        staff_id: pb.staff_id,
      })),
    ];

    const slots = computeSlotsForDay({
      date,
      serviceDuration,
      shopDayConfig,
      shopOpenMinutes,
      shopCloseMinutes,
      poolIds,
      scheduleMap,
      staffWithAnySchedule,
      staffOverrideMap,
      allBlocks,
    });

    return { success: true, data: slots };
  } catch (e) {
    console.error("[fetchPublicAvailableSlots] error:", e);
    return { success: false, error: "Error al calcular disponibilidad" };
  }
}

async function resolveShopDayConfig(admin: Awaited<ReturnType<typeof createAdminClient>>, shopId: string, dayIndex: number, businessHours?: unknown): Promise<{ open: boolean; start: string; end: string; break_start?: string | null; break_end?: string | null }> {
  const rawHours = businessHours
    ? businessHours
    : (await admin.from("shops").select("business_hours").eq("id", shopId).maybeSingle()).data?.business_hours;
  const normalizedHours = normalizeHours(rawHours);
  const dayName = DAY_KEYS[dayIndex];
  const resolved = resolveDayHours(normalizedHours, dayIndex);
  return resolved || DEFAULT_WEEK_HOURS[dayName] || { open: false, start: "09:00", end: "20:00" };
}

export async function createPublicAppointment(data: {
  shopId: string;
  serviceId: string;
  staffId?: string;
  customerName: string;
  customerEmail?: string;
  customerPhone: string;
  authenticatedUserId?: string;
  status?: "confirmed" | "pending_payment";
  skipRepeatCache?: boolean;
  startTime: string;
  endTime: string;
}): Promise<ActionResult<{ customerId: string; appointmentId: string }>> {
  try {
    const headersList = await headers();
    const ip = headersList.get("x-forwarded-for")?.split(",")[0]?.trim() || headersList.get("x-real-ip") || "unknown";
    const ipKey = `completed-booking:${ip}:${data.shopId}`;
    const isRepeatBooking = completedBookingCache.has(ipKey);

    if (isRepeatBooking && !data.authenticatedUserId) {
      return { success: false, error: "login_required" };
    }

    const admin = await createAdminClient();

    const startDate = new Date(data.startTime);
    const endDate = new Date(data.endTime);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || endDate <= startDate) {
      return { success: false, error: "Horario invalido" };
    }

    if (data.customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.customerEmail)) {
      return { success: false, error: "Email invÃ¡lido" };
    }
    const cleanPhone = data.customerPhone.replace(/\D/g, "");
    if (cleanPhone.length < 7 || cleanPhone.length > 15) {
      return { success: false, error: "TelÃ©fono invÃ¡lido" };
    }

    const customerName = data.customerName.trim();
    if (customerName.length < 2 || customerName.length > 100) {
      return { success: false, error: "Nombre invÃ¡lido" };
    }

    const bookingDate = getArgentinaDateKey(data.startTime);
    const todayAr = getArgentinaDateString();
    if (bookingDate < todayAr) {
      return { success: false, error: "No se puede reservar en una fecha pasada" };
    }
    if (bookingDate === todayAr) {
      const nowMinutes = getArgentinaMinutesSinceMidnight(new Date());
      const bookingMinutes = getArgentinaMinutesSinceMidnight(data.startTime);
      if (bookingMinutes < nowMinutes) {
        return { success: false, error: "No se puede reservar en un horario pasado" };
      }
    }

    const dayIndex = getWeekdayFromDateString(bookingDate);
    const startMinutes = getArgentinaMinutesSinceMidnight(data.startTime);
    const endMinutes = getArgentinaMinutesSinceMidnight(data.endTime);

    // Fetch shop hours once for all resolveShopDayConfig calls in this function
    const { data: shopHoursRow } = await admin
      .from("shops")
      .select("business_hours")
      .eq("id", data.shopId)
      .maybeSingle();
    const businessHours = shopHoursRow?.business_hours;

    // Resolve effective schedule: staff schedule takes priority, fallback to shop hours
    let effectiveDayConfig: { open: boolean; start: string; end: string; break_start?: string | null; break_end?: string | null };

    if (data.staffId) {
      // Se piden TODOS los dias del profesional: con solo el de hoy no se puede
      // distinguir "no cargo ningun horario" (hereda el del local) de "no trabaja
      // hoy" (no se lo deja reservar).
      const { data: staffSchedules } = await admin
        .from("staff_schedules")
        .select("day_of_week, is_active, start_time, end_time, break_start, break_end")
        .eq("staff_id", data.staffId);
      const staffSchedule = (staffSchedules || []).find((s) => s.day_of_week === dayIndex) ?? null;

      if (staffSchedule) {
        if (!staffSchedule.is_active) {
          return { success: false, error: "El profesional no trabaja este dia" };
        }
        effectiveDayConfig = {
          open: true,
          start: staffSchedule.start_time.slice(0, 5),
          end: staffSchedule.end_time.slice(0, 5),
          break_start: staffSchedule.break_start?.slice(0, 5) ?? null,
          break_end: staffSchedule.break_end?.slice(0, 5) ?? null,
        };
        // Intersect staff schedule with shop hours
          const shopConfig = await resolveShopDayConfig(admin, data.shopId, dayIndex, businessHours);
          if (shopConfig.open) {
            const interStart = Math.max(hhmmToMinutes(effectiveDayConfig.start), hhmmToMinutes(shopConfig.start));
            const interEnd = Math.min(hhmmToMinutes(effectiveDayConfig.end), hhmmToMinutes(shopConfig.end));
            effectiveDayConfig.start = minutesToHHmm(interStart);
            effectiveDayConfig.end = minutesToHHmm(interEnd);
          }
        } else if ((staffSchedules || []).length > 0) {
          // Cargo horarios, pero ninguno es de hoy: hoy no trabaja.
          return { success: false, error: "El profesional no trabaja este dia" };
        } else {
          effectiveDayConfig = await resolveShopDayConfig(admin, data.shopId, dayIndex, businessHours);
        }
      } else {
        effectiveDayConfig = await resolveShopDayConfig(admin, data.shopId, dayIndex, businessHours);
      }

    // Apply date overrides (defense in depth)
    const aptOverrideResult = await fetchPublicShopDateOverrides(data.shopId, bookingDate, bookingDate);
    if (aptOverrideResult.success && aptOverrideResult.data) {
      const aptShopOverride = aptOverrideResult.data.find(o => o.staff_id === null);
      if (aptShopOverride) {
        if (aptShopOverride.is_closed) {
          return { success: false, error: "El local esta cerrado este dia" };
        }
        if (aptShopOverride.start_time && aptShopOverride.end_time) {
          const ovStart = Math.max(hhmmToMinutes(effectiveDayConfig.start), hhmmToMinutes(aptShopOverride.start_time));
          const ovEnd = Math.min(hhmmToMinutes(effectiveDayConfig.end), hhmmToMinutes(aptShopOverride.end_time));
          effectiveDayConfig.start = minutesToHHmm(ovStart);
          effectiveDayConfig.end = minutesToHHmm(ovEnd);
        }
        if (aptShopOverride.break_start && aptShopOverride.break_end) {
          const bs = hhmmToMinutes(aptShopOverride.break_start);
          const be = hhmmToMinutes(aptShopOverride.break_end);
          const st = hhmmToMinutes(effectiveDayConfig.start);
          const en = hhmmToMinutes(effectiveDayConfig.end);
          if (st < bs && bs < be && be < en) {
            effectiveDayConfig.break_start = aptShopOverride.break_start;
            effectiveDayConfig.break_end = aptShopOverride.break_end;
          }
        }
      }
      if (data.staffId) {
        const aptStaffOverride = aptOverrideResult.data.find(o => o.staff_id === data.staffId);
        if (aptStaffOverride) {
          if (aptStaffOverride.is_closed) {
            return { success: false, error: "El profesional no trabaja este dia" };
          }
          if (aptStaffOverride.start_time && aptStaffOverride.end_time) {
            const ovStart = Math.max(hhmmToMinutes(effectiveDayConfig.start), hhmmToMinutes(aptStaffOverride.start_time));
            const ovEnd = Math.min(hhmmToMinutes(effectiveDayConfig.end), hhmmToMinutes(aptStaffOverride.end_time));
            effectiveDayConfig.start = minutesToHHmm(ovStart);
            effectiveDayConfig.end = minutesToHHmm(ovEnd);
          }
          if (aptStaffOverride.break_start && aptStaffOverride.break_end) {
            const bs = hhmmToMinutes(aptStaffOverride.break_start);
            const be = hhmmToMinutes(aptStaffOverride.break_end);
            const st = hhmmToMinutes(effectiveDayConfig.start);
            const en = hhmmToMinutes(effectiveDayConfig.end);
            if (st < bs && bs < be && be < en) {
              effectiveDayConfig.break_start = aptStaffOverride.break_start;
              effectiveDayConfig.break_end = aptStaffOverride.break_end;
            }
          }
        }
      }
    }

    if (!effectiveDayConfig.open) {
      const msg = data.staffId
        ? "El profesional no trabaja en este horario"
        : "El local esta cerrado en ese horario";
      return { success: false, error: msg };
    }

    const [sh, sm] = effectiveDayConfig.start.split(":").map(Number);
    const [eh, em] = effectiveDayConfig.end.split(":").map(Number);
    const openMinutes = sh * 60 + sm;
    const closeMinutes = eh * 60 + em;

    if (openMinutes >= closeMinutes || startMinutes < openMinutes || endMinutes > closeMinutes) {
      return { success: false, error: "El horario seleccionado esta fuera del horario de atencion" };
    }

    if (effectiveDayConfig.break_start && effectiveDayConfig.break_end) {
      const [bsh, bsm] = effectiveDayConfig.break_start.split(":").map(Number);
      const [beh, bem] = effectiveDayConfig.break_end.split(":").map(Number);
      const breakStart = bsh * 60 + bsm;
      const breakEnd = beh * 60 + bem;
      if (startMinutes < breakEnd && endMinutes > breakStart) {
        return { success: false, error: "El horario seleccionado coincide con el descanso" };
      }
    }

    // Staff-service validation + auto-assign when Sin preferencia
    let resolvedStaffId = data.staffId || null;

    // Check staff-service compatibility
    if (resolvedStaffId) {
      const { data: staffServiceRows } = await admin
        .from("staff_services")
        .select("service_id")
        .eq("staff_id", resolvedStaffId);
      if (staffServiceRows && staffServiceRows.length > 0) {
        const assigned = staffServiceRows.some((r) => r.service_id === data.serviceId);
        if (!assigned) {
          return { success: false, error: "El profesional no realiza este servicio" };
        }
      }
    } else {
      // Build staff override map for auto-assign candidate checks
      const aptOverrides = aptOverrideResult.success ? (aptOverrideResult.data || []) : [];
      const staffOverrideMap = new Map<string, (typeof aptOverrides)[0]>();
      for (const o of aptOverrides) {
        if (o.staff_id) staffOverrideMap.set(o.staff_id, o);
      }

      // Sin preferencia â†’ auto-assign first available staff
      const { data: allStaff } = await admin
        .from("shop_memberships")
        .select("user_id")
        .eq("shop_id", data.shopId)
        .eq("is_active", true)
        .in("role", ["owner", "staff"]);

      const staffIds = (allStaff || []).map((m) => m.user_id);

      // Check staff_services for all staff
      const { data: allStaffServices } = await admin
        .from("staff_services")
        .select("staff_id, service_id")
        .in("staff_id", staffIds);

      const servicesByStaff = new Map<string, Set<string>>();
      for (const row of allStaffServices || []) {
        if (!servicesByStaff.has(row.staff_id)) servicesByStaff.set(row.staff_id, new Set());
        servicesByStaff.get(row.staff_id)!.add(row.service_id);
      }

      // Get appointments that conflict with this slot (including null-staff blocks)
      const { data: conflictingAppts } = await admin
        .from("appointments")
        .select("staff_id, status, created_at")
        .eq("shop_id", data.shopId)
        .lt("start_time", data.endTime)
        .gt("end_time", data.startTime)
        .not("status", "eq", "cancelled");

      const busyStaffIds = new Set<string>();
      let nullStaffBlocks = 0;
      for (const apt of conflictingAppts || []) {
        if (shouldBlockSlot(apt.status, apt.created_at)) {
          if (apt.staff_id) busyStaffIds.add(apt.staff_id as string);
          else nullStaffBlocks += 1;
        }
      }

      // Get pending bookings that conflict (including null-staff blocks)
      const { data: pendingConflicts } = await admin
        .from("pending_bookings")
        .select("staff_id")
        .eq("shop_id", data.shopId)
        .eq("status", "pending")
        .gt("expires_at", new Date().toISOString())
        .lt("start_time", data.endTime)
        .gt("end_time", data.startTime);

      for (const pb of pendingConflicts || []) {
        if (pb.staff_id) busyStaffIds.add(pb.staff_id);
        else nullStaffBlocks += 1;
      }

      // Get staff schedules for this day
      const { data: daySchedules } = await admin
        .from("staff_schedules")
        .select("staff_id, day_of_week, is_active, start_time, end_time, break_start, break_end")
        .in("staff_id", staffIds)
        // Se piden todos los dias, no solo el de hoy: asi se puede distinguir "no cargo
        // ningun horario" (hereda el del local) de "no trabaja hoy" (no se lo auto-asigna).
        .limit(1000);

      const scheduleMap = new Map(
        (daySchedules || []).filter((s) => s.day_of_week === dayIndex).map((s) => [s.staff_id, s]),
      );
      // Con todos los dias a la vista se puede saltear al que no trabaja hoy.
      const staffConHorario = new Set((daySchedules || []).map((s) => s.staff_id));

      const eligibleStaffIds: string[] = [];
      for (const sid of staffIds) {
        // Skip if busy
        if (busyStaffIds.has(sid)) continue;

        // Skip if staff not assigned to this service (only if they have assignments)
        const assignedServices = servicesByStaff.get(sid);
        if (assignedServices && assignedServices.size > 0 && !assignedServices.has(data.serviceId)) continue;

        // Check schedule
        const sched = scheduleMap.get(sid);
        // Cargo horarios pero ninguno es de hoy: no se lo auto-asigna.
        if (!sched && staffConHorario.has(sid)) continue;
        if (sched) {
          if (!sched.is_active) continue;
          const [ssh, ssm] = sched.start_time.slice(0, 5).split(":").map(Number);
          const [seh, sem] = sched.end_time.slice(0, 5).split(":").map(Number);
          const staffOpen = ssh * 60 + ssm;
          const staffClose = seh * 60 + sem;
          if (startMinutes < staffOpen || endMinutes > staffClose) continue;
          if (sched.break_start && sched.break_end) {
            const [bsh, bsm] = sched.break_start.slice(0, 5).split(":").map(Number);
            const [beh, bem] = sched.break_end.slice(0, 5).split(":").map(Number);
            const breakStart = bsh * 60 + bsm;
            const breakEnd = beh * 60 + bem;
            if (startMinutes < breakEnd && endMinutes > breakStart) continue;
          }
        }
        // Check staff override break
        const staffOv = staffOverrideMap.get(sid);
        if (staffOv && staffOv.break_start && staffOv.break_end) {
          const [bsh, bsm] = staffOv.break_start.split(":").map(Number);
          const [beh, bem] = staffOv.break_end.split(":").map(Number);
          const breakStart = bsh * 60 + bsm;
          const breakEnd = beh * 60 + bem;
          if (startMinutes < breakEnd && endMinutes > breakStart) continue;
        }
        // else: no schedule -> falls within shop hours (already validated above)

        eligibleStaffIds.push(sid);
      }

      // Null-staff appointments/pending bookings consume generic capacity.
      if (eligibleStaffIds.length <= nullStaffBlocks) {
        return { success: false, error: "No hay profesionales disponibles para este turno" };
      }

      resolvedStaffId = eligibleStaffIds[nullStaffBlocks] || eligibleStaffIds[0] || null;

      if (!resolvedStaffId) {
        return { success: false, error: "No hay profesionales disponibles para este turno" };
      }
    }

    // Clean up expired pending bookings / stale pending_payment appointments
    try { await admin.from("pending_bookings").delete().lt("expires_at", new Date().toISOString()); } catch (cleanErr) { console.error("[cleanup] expired pending_bookings delete failed:", cleanErr); }
    await cancelExpiredPendingPaymentAppointments(admin, data.shopId);

    // Conflict check for resolved staff (also consider null-staff blocks)
    const [{ data: finalConflicts, error: checkError }, { data: finalPendingConflicts }] = await Promise.all([
      admin
        .from("appointments")
        .select("id, staff_id, status, created_at")
        .eq("shop_id", data.shopId)
        .or(`staff_id.eq.${resolvedStaffId},staff_id.is.null`)
        .lt("start_time", data.endTime)
        .gt("end_time", data.startTime)
        .not("status", "eq", "cancelled"),
      admin
        .from("pending_bookings")
        .select("id, staff_id")
        .eq("shop_id", data.shopId)
        .or(`staff_id.eq.${resolvedStaffId},staff_id.is.null`)
        .eq("status", "pending")
        .gt("expires_at", new Date().toISOString())
        .lt("start_time", data.endTime)
        .gt("end_time", data.startTime),
    ]);

    if (checkError) return { success: false, error: checkError.message };

    const blockingApts = (finalConflicts || []).filter((apt) =>
      shouldBlockSlot(apt.status as string | null | undefined, apt.created_at as string | null | undefined)
    );
    const hasOwnStaffConflict = blockingApts.some((apt) => apt.staff_id === resolvedStaffId);
    const nullStaffConflictCount = blockingApts.filter((apt) => !apt.staff_id).length
      + (finalPendingConflicts || []).filter((pb: any) => !pb.staff_id).length;
    const ownPendingConflict = (finalPendingConflicts || []).some((pb: any) => pb.staff_id === resolvedStaffId);

    if (hasOwnStaffConflict || ownPendingConflict || nullStaffConflictCount > 0) {
      return { success: false, error: "slot_taken" };
    }

    // Create or find customer (atomic: tolerant of concurrent duplicate inserts)
    const customerResolve = await resolveCustomer(admin, {
      shopId: data.shopId,
      customerName,
      customerPhone: data.customerPhone,
      customerEmail: data.customerEmail ?? null,
      authenticatedUserId: data.authenticatedUserId,
    });

    if (!customerResolve.success) return { success: false, error: customerResolve.error };
    if (!customerResolve.data) return { success: false, error: "No se pudo registrar el cliente" };
    const customerId = customerResolve.data.customerId;

    const { data: serviceRow } = await admin
      .from("services")
      .select("price")
      .eq("id", data.serviceId)
      .maybeSingle();

    const servicePrice = serviceRow?.price ?? null;

    // Re-check conflict right before insert to minimize TOCTOU window
    const [{ data: lastMinuteConflict }, { data: lastMinutePending }] = await Promise.all([
      admin
        .from("appointments")
        .select("id, staff_id, status, created_at")
        .eq("shop_id", data.shopId)
        .or(`staff_id.eq.${resolvedStaffId},staff_id.is.null`)
        .lt("start_time", data.endTime)
        .gt("end_time", data.startTime)
        .not("status", "eq", "cancelled"),
      admin
        .from("pending_bookings")
        .select("id, staff_id")
        .eq("shop_id", data.shopId)
        .or(`staff_id.eq.${resolvedStaffId},staff_id.is.null`)
        .eq("status", "pending")
        .gt("expires_at", new Date().toISOString())
        .lt("start_time", data.endTime)
        .gt("end_time", data.startTime),
    ]);

    const lastBlockingApts = (lastMinuteConflict || []).filter((apt) =>
      shouldBlockSlot(apt.status as string | null | undefined, apt.created_at as string | null | undefined)
    );
    const hasLastOwnConflict = lastBlockingApts.some((apt) => apt.staff_id === resolvedStaffId);
    const lastNullConflictCount = lastBlockingApts.filter((apt) => !apt.staff_id).length
      + (lastMinutePending || []).filter((pb: any) => !pb.staff_id).length;
    const lastOwnPending = (lastMinutePending || []).some((pb: any) => pb.staff_id === resolvedStaffId);

    if (hasLastOwnConflict || lastOwnPending || lastNullConflictCount > 0) {
      return { success: false, error: "slot_taken" };
    }

    const { data: createdAppointment, error: aptError } = await admin
      .from("appointments")
      .insert({
        shop_id: data.shopId,
        customer_id: customerId,
        staff_id: resolvedStaffId,
        service_id: data.serviceId,
        service_price: servicePrice,
        start_time: data.startTime,
        end_time: data.endTime,
        date_key_ar: getArgentinaDateKey(data.startTime),
        status: data.status ?? "confirmed",
        is_paid: false,
      })
      .select("id")
      .single();

    if (aptError) {
      // La constraint de la migracion 109 rejects esto cuando otro request
      // gano la carrera entre el ultimo chequeo y este insert. Se traduce al
      // mismo error que usan los chequeos para que la UI no cambie.
      if (isOverlapViolation(aptError)) return { success: false, error: "slot_taken" };
      return { success: false, error: aptError.message };
    }

    if (data.customerEmail) {
      try {
        const [{ data: shop }, { data: service }] = await Promise.all([
          admin.from("shops").select("nombre, address, localidad, google_maps_url, phone, instagram_url, whatsapp_template").eq("id", data.shopId).maybeSingle(),
          admin.from("services").select("name").eq("id", data.serviceId).maybeSingle(),
        ]);

        const shopData = (shop as { nombre?: string | null; address?: string | null; localidad?: string | null; google_maps_url?: string | null; phone?: string | null; instagram_url?: string | null; whatsapp_template?: string | null } | null) || null;
        const serviceName = (service as { name?: string | null } | null)?.name || "Servicio";
        const locationParts = [shopData?.address?.trim(), shopData?.localidad?.trim()].filter(Boolean);
        const shopAddress = locationParts.length > 0 ? locationParts.join(", ") : undefined;
        const mapsUrl = shopData?.google_maps_url?.trim() || undefined;
        const cleanPhone = shopData?.phone?.replace(/^\+/, "").replace(/\D/g, "") || "";
        const whatsappUrl = cleanPhone.length >= 7 ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(shopData?.whatsapp_template || "Hola! Quiero consultar sobre un turno")}` : undefined;

        await sendAppointmentConfirmationEmail({
          to: data.customerEmail,
          customerName: customerName,
          shopName: shopData?.nombre || "Klip",
          serviceName,
          shopAddress,
          startTime: data.startTime,
          endTime: data.endTime,
          mapsUrl,
          instagramUrl: shopData?.instagram_url?.trim() || undefined,
          whatsappUrl,
        });

        await scheduleAppointmentReminderEmail({
          to: data.customerEmail,
          customerName: customerName,
          shopName: shopData?.nombre || "Klip",
          serviceName,
          shopAddress,
          startTime: data.startTime,
          endTime: data.endTime,
          mapsUrl,
          instagramUrl: shopData?.instagram_url?.trim() || undefined,
          whatsappUrl,
        });
      } catch (mailError) {
        console.error("[createPublicAppointment] confirmation email error:", mailError);
      }
    }

    if (data.status !== "pending_payment" && !data.skipRepeatCache) {
      completedBookingCache.set(ipKey, true);
    }

    await trackProductEvent(data.shopId, "first_booking_confirmed", {
      actorUserId: data.authenticatedUserId ?? null,
    });

    return { success: true, data: { customerId, appointmentId: createdAppointment.id } };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : "Error al crear turno" };
  }
}

export async function createPublicComboAppointment(data: {
  shopId: string;
  comboId: string;
  comboName: string;
  comboPrice: number;
  services: { id: string; name: string; duration_minutes: number; price: number }[];
  staffId?: string;
  customerName: string;
  customerEmail?: string;
  customerPhone: string;
  authenticatedUserId?: string;
  status?: "confirmed" | "pending_payment";
  startTime: string;
}): Promise<ActionResult<{ customerId: string; appointmentIds: string[] }>> {
  try {
    const headersList = await headers();
    const ip = headersList.get("x-forwarded-for")?.split(",")[0]?.trim() || headersList.get("x-real-ip") || "unknown";
    const ipKey = `completed-booking:${ip}:${data.shopId}`;
    const isRepeatBooking = completedBookingCache.has(ipKey);

    if (isRepeatBooking && !data.authenticatedUserId) {
      return { success: false, error: "login_required" };
    }

    const admin = await createAdminClient();

    const startDate = new Date(data.startTime);
    if (Number.isNaN(startDate.getTime())) {
      return { success: false, error: "Horario invalido" };
    }

    if (data.customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.customerEmail)) {
      return { success: false, error: "Email invÃ¡lido" };
    }
    const cleanPhone = data.customerPhone.replace(/\D/g, "");
    if (cleanPhone.length < 7 || cleanPhone.length > 15) {
      return { success: false, error: "TelÃ©fono invÃ¡lido" };
    }

    const customerName = data.customerName.trim();
    if (customerName.length < 2 || customerName.length > 100) {
      return { success: false, error: "Nombre invÃ¡lido" };
    }

    const combo = await resolveComboFromDb(
      admin,
      data.shopId,
      data.comboId,
      data.services.map((s) => s.id)
    );
    if (!combo) {
      return { success: false, error: "El combo no esta disponible" };
    }

    // A partir de aca el precio y las duraciones son los de la base. Todo lo
    // que sigue (prorrateo, service_price, monto de la seÃ±a) sale de `combo`.
    const comboPrice = combo.price;
    const comboName = combo.name;
    const comboServices = combo.services;

    const totalDuration = comboServices.reduce((sum, s) => sum + (s.duration_minutes || 0), 0);
    if (totalDuration <= 0) {
      return { success: false, error: "Duracion invalida" };
    }
    const endDate = new Date(startDate.getTime() + totalDuration * 60000);

    const bookingDate = getArgentinaDateKey(data.startTime);
    const todayAr = getArgentinaDateString();
    if (bookingDate < todayAr) {
      return { success: false, error: "No se puede reservar en una fecha pasada" };
    }
    if (bookingDate === todayAr) {
      const nowMinutes = getArgentinaMinutesSinceMidnight(new Date());
      const bookingMinutes = getArgentinaMinutesSinceMidnight(data.startTime);
      if (bookingMinutes < nowMinutes) {
        return { success: false, error: "No se puede reservar en un horario pasado" };
      }
    }

    const dayIndex = getWeekdayFromDateString(bookingDate);
    const startMinutes = getArgentinaMinutesSinceMidnight(data.startTime);
    const endMinutes = getArgentinaMinutesSinceMidnight(endDate.toISOString());

    // Fetch shop hours once for all resolveShopDayConfig calls in this function
    const { data: shopHoursRow } = await admin
      .from("shops")
      .select("business_hours")
      .eq("id", data.shopId)
      .maybeSingle();
    const businessHours = shopHoursRow?.business_hours;

    // Resolve effective schedule: staff schedule takes priority, fallback to shop hours
    let effectiveDayConfig: { open: boolean; start: string; end: string; break_start?: string | null; break_end?: string | null };

    if (data.staffId) {
      // Igual que en la reserva simple: todos los dias, para poder decir "no
      // trabaja hoy" cuando cargo horarios pero ninguno es de este dia.
      const { data: staffSchedules } = await admin
        .from("staff_schedules")
        .select("day_of_week, is_active, start_time, end_time, break_start, break_end")
        .eq("staff_id", data.staffId);
      const staffSchedule = (staffSchedules || []).find((s) => s.day_of_week === dayIndex) ?? null;

      if (staffSchedule) {
        if (!staffSchedule.is_active) {
          return { success: false, error: "El profesional no trabaja este dia" };
        }
        effectiveDayConfig = {
          open: true,
          start: staffSchedule.start_time.slice(0, 5),
          end: staffSchedule.end_time.slice(0, 5),
          break_start: staffSchedule.break_start?.slice(0, 5) ?? null,
          break_end: staffSchedule.break_end?.slice(0, 5) ?? null,
        };
        // Intersect staff schedule with shop hours
        const shopConfig = await resolveShopDayConfig(admin, data.shopId, dayIndex, businessHours);
        if (shopConfig.open) {
          const interStart = Math.max(hhmmToMinutes(effectiveDayConfig.start), hhmmToMinutes(shopConfig.start));
          const interEnd = Math.min(hhmmToMinutes(effectiveDayConfig.end), hhmmToMinutes(shopConfig.end));
          effectiveDayConfig.start = minutesToHHmm(interStart);
          effectiveDayConfig.end = minutesToHHmm(interEnd);
        }
      } else if ((staffSchedules || []).length > 0) {
        return { success: false, error: "El profesional no trabaja este dia" };
      } else {
        effectiveDayConfig = await resolveShopDayConfig(admin, data.shopId, dayIndex, businessHours);
      }
    } else {
      effectiveDayConfig = await resolveShopDayConfig(admin, data.shopId, dayIndex, businessHours);
    }

    // Apply date overrides (defense in depth)
    const comboOverrideResult = await fetchPublicShopDateOverrides(data.shopId, bookingDate, bookingDate);
    if (comboOverrideResult.success && comboOverrideResult.data) {
      const comboShopOverride = comboOverrideResult.data.find(o => o.staff_id === null);
      if (comboShopOverride) {
        if (comboShopOverride.is_closed) {
          return { success: false, error: "El local esta cerrado este dia" };
        }
        if (comboShopOverride.start_time && comboShopOverride.end_time) {
          const ovStart = Math.max(hhmmToMinutes(effectiveDayConfig.start), hhmmToMinutes(comboShopOverride.start_time));
          const ovEnd = Math.min(hhmmToMinutes(effectiveDayConfig.end), hhmmToMinutes(comboShopOverride.end_time));
          effectiveDayConfig.start = minutesToHHmm(ovStart);
          effectiveDayConfig.end = minutesToHHmm(ovEnd);
        }
        if (comboShopOverride.break_start && comboShopOverride.break_end) {
          const bs = hhmmToMinutes(comboShopOverride.break_start);
          const be = hhmmToMinutes(comboShopOverride.break_end);
          const st = hhmmToMinutes(effectiveDayConfig.start);
          const en = hhmmToMinutes(effectiveDayConfig.end);
          if (st < bs && bs < be && be < en) {
            effectiveDayConfig.break_start = comboShopOverride.break_start;
            effectiveDayConfig.break_end = comboShopOverride.break_end;
          }
        }
      }
      if (data.staffId) {
        const comboStaffOverride = comboOverrideResult.data.find(o => o.staff_id === data.staffId);
        if (comboStaffOverride) {
          if (comboStaffOverride.is_closed) {
            return { success: false, error: "El profesional no trabaja este dia" };
          }
          if (comboStaffOverride.start_time && comboStaffOverride.end_time) {
            const ovStart = Math.max(hhmmToMinutes(effectiveDayConfig.start), hhmmToMinutes(comboStaffOverride.start_time));
            const ovEnd = Math.min(hhmmToMinutes(effectiveDayConfig.end), hhmmToMinutes(comboStaffOverride.end_time));
            effectiveDayConfig.start = minutesToHHmm(ovStart);
            effectiveDayConfig.end = minutesToHHmm(ovEnd);
          }
          if (comboStaffOverride.break_start && comboStaffOverride.break_end) {
            const bs = hhmmToMinutes(comboStaffOverride.break_start);
            const be = hhmmToMinutes(comboStaffOverride.break_end);
            const st = hhmmToMinutes(effectiveDayConfig.start);
            const en = hhmmToMinutes(effectiveDayConfig.end);
            if (st < bs && bs < be && be < en) {
              effectiveDayConfig.break_start = comboStaffOverride.break_start;
              effectiveDayConfig.break_end = comboStaffOverride.break_end;
            }
          }
        }
      }
    }

    if (!effectiveDayConfig.open) {
      const msg = data.staffId
        ? "El profesional no trabaja en este horario"
        : "El local esta cerrado en ese horario";
      return { success: false, error: msg };
    }

    const [sh, sm] = effectiveDayConfig.start.split(":").map(Number);
    const [eh, em] = effectiveDayConfig.end.split(":").map(Number);
    const openMinutes = sh * 60 + sm;
    const closeMinutes = eh * 60 + em;

    if (openMinutes >= closeMinutes || startMinutes < openMinutes || endMinutes > closeMinutes) {
      return { success: false, error: "El horario seleccionado esta fuera del horario de atencion" };
    }

    if (effectiveDayConfig.break_start && effectiveDayConfig.break_end) {
      const [bsh, bsm] = effectiveDayConfig.break_start.split(":").map(Number);
      const [beh, bem] = effectiveDayConfig.break_end.split(":").map(Number);
      const breakStart = bsh * 60 + bsm;
      const breakEnd = beh * 60 + bem;
      if (startMinutes < breakEnd && endMinutes > breakStart) {
        return { success: false, error: "El horario seleccionado coincide con el descanso" };
      }
    }

    // Staff-service validation + auto-assign when Sin preferencia

    let resolvedStaffId = data.staffId || null;

    if (resolvedStaffId) {
      const { data: staffServiceRows } = await admin
        .from("staff_services")
        .select("service_id")
        .eq("staff_id", resolvedStaffId);
      if (staffServiceRows && staffServiceRows.length > 0) {
        const assigned = comboServices.every((svc) => staffServiceRows.some((r) => r.service_id === svc.id));
        if (!assigned) {
          return { success: false, error: "El profesional no realiza uno de los servicios del combo" };
        }
      }
    } else {
      // Sin preferencia â†’ auto-assign first available staff
      const { data: allStaff } = await admin
        .from("shop_memberships")
        .select("user_id")
        .eq("shop_id", data.shopId)
        .eq("is_active", true)
        .in("role", ["owner", "staff"]);

      const staffIds = (allStaff || []).map((m) => m.user_id);

      const { data: allStaffServices } = await admin
        .from("staff_services")
        .select("staff_id, service_id")
        .in("staff_id", staffIds);

      const servicesByStaff = new Map<string, Set<string>>();
      for (const row of allStaffServices || []) {
        if (!servicesByStaff.has(row.staff_id)) servicesByStaff.set(row.staff_id, new Set());
        servicesByStaff.get(row.staff_id)!.add(row.service_id);
      }

      const { data: conflictingAppts } = await admin
        .from("appointments")
        .select("staff_id, status, created_at")
        .eq("shop_id", data.shopId)
        .lt("start_time", endDate.toISOString())
        .gt("end_time", data.startTime)
        .not("status", "eq", "cancelled");

      const busyStaffIds = new Set<string>();
      let nullStaffBlocks = 0;
      for (const apt of conflictingAppts || []) {
        if (shouldBlockSlot(apt.status, apt.created_at)) {
          if (apt.staff_id) busyStaffIds.add(apt.staff_id as string);
          else nullStaffBlocks += 1;
        }
      }

      const { data: pendingConflicts } = await admin
        .from("pending_bookings")
        .select("staff_id")
        .eq("shop_id", data.shopId)
        .eq("status", "pending")
        .gt("expires_at", new Date().toISOString())
        .lt("start_time", endDate.toISOString())
        .gt("end_time", data.startTime);

      for (const pb of pendingConflicts || []) {
        if (pb.staff_id) busyStaffIds.add(pb.staff_id);
        else nullStaffBlocks += 1;
      }

      const { data: daySchedules } = await admin
        .from("staff_schedules")
        .select("staff_id, day_of_week, is_active, start_time, end_time, break_start, break_end")
        .in("staff_id", staffIds)
        // Se piden todos los dias, no solo el de hoy: asi se puede distinguir "no cargo
        // ningun horario" (hereda el del local) de "no trabaja hoy" (no se lo auto-asigna).
        .limit(1000);

      const scheduleMap = new Map(
        (daySchedules || []).filter((s) => s.day_of_week === dayIndex).map((s) => [s.staff_id, s]),
      );
      // Con todos los dias a la vista se puede saltear al que no trabaja hoy.
      const staffConHorario = new Set((daySchedules || []).map((s) => s.staff_id));

      // Build staff override map for auto-assign candidate checks
      const comboOverrides = comboOverrideResult.success ? (comboOverrideResult.data || []) : [];
      const staffOverrideMap = new Map<string, (typeof comboOverrides)[0]>();
      for (const o of comboOverrides) {
        if (o.staff_id) staffOverrideMap.set(o.staff_id, o);
      }

      const eligibleStaffIds: string[] = [];
      for (const sid of staffIds) {
        if (busyStaffIds.has(sid)) continue;

        const assignedServices = servicesByStaff.get(sid);
        if (assignedServices && assignedServices.size > 0) {
          const canDoAllComboServices = comboServices.every((svc) => assignedServices!.has(svc.id));
          if (!canDoAllComboServices) continue;
        }

        const sched = scheduleMap.get(sid);
        // Cargo horarios pero ninguno es de hoy: no se lo auto-asigna.
        if (!sched && staffConHorario.has(sid)) continue;
        if (sched) {
          if (!sched.is_active) continue;
          const [ssh, ssm] = sched.start_time.slice(0, 5).split(":").map(Number);
          const [seh, sem] = sched.end_time.slice(0, 5).split(":").map(Number);
          const staffOpen = ssh * 60 + ssm;
          const staffClose = seh * 60 + sem;
          if (startMinutes < staffOpen || endMinutes > staffClose) continue;
          if (sched.break_start && sched.break_end) {
            const [bsh, bsm] = sched.break_start.slice(0, 5).split(":").map(Number);
            const [beh, bem] = sched.break_end.slice(0, 5).split(":").map(Number);
            const breakStart = bsh * 60 + bsm;
            const breakEnd = beh * 60 + bem;
            if (startMinutes < breakEnd && endMinutes > breakStart) continue;
          }
        }
        // Check staff override break
        const staffOv = staffOverrideMap.get(sid);
        if (staffOv && staffOv.break_start && staffOv.break_end) {
          const [bsh, bsm] = staffOv.break_start.split(":").map(Number);
          const [beh, bem] = staffOv.break_end.split(":").map(Number);
          const breakStart = bsh * 60 + bsm;
          const breakEnd = beh * 60 + bem;
          if (startMinutes < breakEnd && endMinutes > breakStart) continue;
        }

        eligibleStaffIds.push(sid);
      }

      // Null-staff appointments/pending bookings consume generic capacity.
      if (eligibleStaffIds.length <= nullStaffBlocks) {
        return { success: false, error: "No hay profesionales disponibles para este turno" };
      }

      resolvedStaffId = eligibleStaffIds[nullStaffBlocks] || eligibleStaffIds[0] || null;

      if (!resolvedStaffId) {
        return { success: false, error: "No hay profesionales disponibles para este turno" };
      }
    }

    // Create or find customer (atomic: tolerant of concurrent duplicate inserts)
    const comboCustomerResolve = await resolveCustomer(admin, {
      shopId: data.shopId,
      customerName,
      customerPhone: data.customerPhone,
      customerEmail: data.customerEmail ?? null,
      authenticatedUserId: data.authenticatedUserId,
    });

    if (!comboCustomerResolve.success) return { success: false, error: comboCustomerResolve.error };
    if (!comboCustomerResolve.data) return { success: false, error: "No se pudo registrar el cliente" };
    const customerId = comboCustomerResolve.data.customerId;

    // Clean up expired pending bookings
    admin.from("pending_bookings").delete().lt("expires_at", new Date().toISOString()).then(() => {}, () => {});

    // Check conflicts for the full time block (including null-staff blocks)
    const [{ data: finalConflicts, error: checkError }, { data: finalPendingConflicts }] = await Promise.all([
      admin
        .from("appointments")
        .select("id, staff_id, status, created_at")
        .eq("shop_id", data.shopId)
        .or(`staff_id.eq.${resolvedStaffId},staff_id.is.null`)
        .lt("start_time", endDate.toISOString())
        .gt("end_time", data.startTime)
        .not("status", "eq", "cancelled"),
      admin
        .from("pending_bookings")
        .select("id, staff_id")
        .eq("shop_id", data.shopId)
        .or(`staff_id.eq.${resolvedStaffId},staff_id.is.null`)
        .eq("status", "pending")
        .gt("expires_at", new Date().toISOString())
        .lt("start_time", endDate.toISOString())
        .gt("end_time", data.startTime),
    ]);

    if (checkError) return { success: false, error: checkError.message };

    const blockingApts = (finalConflicts || []).filter((apt) =>
      shouldBlockSlot(apt.status as string | null | undefined, apt.created_at as string | null | undefined)
    );
    const hasOwnStaffConflict = blockingApts.some((apt: any) => apt.staff_id === resolvedStaffId);
    const nullStaffConflictCount = blockingApts.filter((apt: any) => !apt.staff_id).length
      + (finalPendingConflicts || []).filter((pb: any) => !pb.staff_id).length;
    const ownPendingConflict = (finalPendingConflicts || []).some((pb: any) => pb.staff_id === resolvedStaffId);

    if (hasOwnStaffConflict || ownPendingConflict || nullStaffConflictCount > 0) {
      return { success: false, error: "slot_taken" };
    }

    // Prorate combo price across services
    const totalOriginalPrice = comboServices.reduce((sum, s) => sum + s.price, 0);
    const proratedPrices: number[] = [];

    for (const svc of comboServices) {
      const rawPrice = totalOriginalPrice > 0
        ? (comboPrice * svc.price) / totalOriginalPrice
        : comboPrice / comboServices.length;
      proratedPrices.push(Math.round(rawPrice * 100) / 100);
    }

    // Adjust last service to absorb rounding remainder so sum matches comboPrice exactly
    const priceSum = proratedPrices.reduce((a, b) => a + b, 0);
    const diff = Math.round((comboPrice - priceSum) * 100) / 100;
    if (proratedPrices.length > 0 && Math.abs(diff) > 0) {
      proratedPrices[proratedPrices.length - 1] = Math.round((proratedPrices[proratedPrices.length - 1] + diff) * 100) / 100;
    }

    let runningMinutes = 0;
    const appointmentIds: string[] = [];
    const combTotalDuration = comboServices.reduce((sum, s) => sum + s.duration_minutes, 0);
    const combEndTime = new Date(startDate.getTime() + combTotalDuration * 60000).toISOString();

    for (let i = 0; i < comboServices.length; i++) {
      const svc = comboServices[i];
      const aptStart = new Date(startDate.getTime() + runningMinutes * 60000);
      const aptEnd = new Date(aptStart.getTime() + svc.duration_minutes * 60000);

      const { data: created, error: aptError } = await admin
        .from("appointments")
        .insert({
          shop_id: data.shopId,
          customer_id: customerId,
          staff_id: resolvedStaffId,
          service_id: svc.id,
          service_price: proratedPrices[i],
          start_time: aptStart.toISOString(),
          end_time: aptEnd.toISOString(),
          date_key_ar: getArgentinaDateKey(data.startTime),
          status: data.status ?? "confirmed",
          is_paid: false,
        })
        .select("id")
        .single();

      if (aptError) {
        // Rollback created appointments (batch delete)
        if (appointmentIds.length > 0) {
          const { error: rollbackError } = await admin.from("appointments").delete().in("id", appointmentIds);
          if (rollbackError) {
            console.error("[createPublicComboAppointment] CRITICAL: rollback delete failed:", rollbackError);
          }
        }
        if (isOverlapViolation(aptError)) return { success: false, error: "slot_taken" };
        return { success: false, error: aptError.message };
      }

      appointmentIds.push(created.id);
      runningMinutes += svc.duration_minutes;
    }

    // Send confirmation email
    if (data.customerEmail) {
      try {
        const [{ data: shop }, firstSvc] = await Promise.all([
          admin.from("shops").select("nombre, address, localidad, google_maps_url, phone, instagram_url, whatsapp_template").eq("id", data.shopId).maybeSingle(),
          Promise.resolve(comboServices[0]),
        ]);
        const shopData = (shop as { nombre?: string | null; address?: string | null; localidad?: string | null; google_maps_url?: string | null; phone?: string | null; instagram_url?: string | null; whatsapp_template?: string | null } | null) || null;
        const serviceName = comboName || firstSvc?.name || "Combo";
        const locationParts = [shopData?.address?.trim(), shopData?.localidad?.trim()].filter(Boolean);
        const shopAddress = locationParts.length > 0 ? locationParts.join(", ") : undefined;
        const mapsUrl = shopData?.google_maps_url?.trim() || undefined;
        const cleanPhone = shopData?.phone?.replace(/^\+/, "").replace(/\D/g, "") || "";
        const whatsappUrl = cleanPhone.length >= 7 ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(shopData?.whatsapp_template || "Hola! Quiero consultar sobre un turno")}` : undefined;

        await sendAppointmentConfirmationEmail({
          to: data.customerEmail,
          customerName: customerName,
          shopName: shopData?.nombre || "Klip",
          serviceName,
          shopAddress,
          startTime: data.startTime,
          endTime: combEndTime,
          mapsUrl,
          instagramUrl: shopData?.instagram_url?.trim() || undefined,
          whatsappUrl,
        });

        await scheduleAppointmentReminderEmail({
          to: data.customerEmail,
          customerName: customerName,
          shopName: shopData?.nombre || "Klip",
          serviceName,
          shopAddress,
          startTime: data.startTime,
          endTime: combEndTime,
          mapsUrl,
          instagramUrl: shopData?.instagram_url?.trim() || undefined,
          whatsappUrl,
        });
      } catch (mailError) {
        console.error("[createPublicComboAppointment] confirmation email error:", mailError);
      }
    }

    if (data.status !== "pending_payment") {
      completedBookingCache.set(ipKey, true);
    }

    await trackProductEvent(data.shopId, "first_booking_confirmed", {
      actorUserId: data.authenticatedUserId ?? null,
    });

    return { success: true, data: { customerId, appointmentIds } };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : "Error al crear turno combo" };
  }
}

type CreatePaymentPreferenceInput = {
  appointmentId: string;
  shopId: string;
  shopSlug: string;
  comboId?: string;
  comboAppointmentIds?: string[];
};

type CreatePaymentPreferenceOutput = {
  initPoint: string;
  preferenceId: string;
  chargedAmount: number;
  isDeposit: boolean;
};

type DeletePublicAppointmentInput = {
  appointmentId: string;
  shopId: string;
};

export async function deletePublicAppointment(input: DeletePublicAppointmentInput): Promise<ActionResult> {
  try {
    const admin = await createAdminClient();
    const { error } = await admin
      .from("appointments")
      .delete()
      .eq("id", input.appointmentId)
      .eq("shop_id", input.shopId)
      .eq("status", "pending_payment");

    if (error) return { success: false, error: error.message };
    return { success: true };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : "Error al eliminar turno pendiente" };
  }
}

export async function createPaymentPreference(
  appointmentData: CreatePaymentPreferenceInput
): Promise<ActionResult<CreatePaymentPreferenceOutput>> {
  try {
    const admin = await createAdminClient();
    const { data: appointment, error: appointmentError } = await admin
      .from("appointments")
      .select("id, shop_id, service_id, customers(email)")
      .eq("id", appointmentData.appointmentId)
      .eq("shop_id", appointmentData.shopId)
      .maybeSingle();

    if (appointmentError || !appointment) {
      return { success: false, error: "Turno no encontrado para generar preferencia" };
    }

    const { data: service, error: serviceError } = await admin
      .from("services")
      .select("name, price")
      .eq("id", appointment.service_id ?? "")
      .maybeSingle();

    if (serviceError || !service) {
      return { success: false, error: "Servicio no encontrado para generar preferencia" };
    }

    const serviceName = service.name;
    // MP pide payer.email en la preferencia para bajar rechazos por fraude.
    const customerEmail = (appointment.customers as unknown as { email?: string | null } | null)?.email?.trim();

    // El monto sale de la base, nunca del cliente.
    //
    // Antes se aceptaba `overridePrice`, que el cliente mandaba desde el Server
    // Action: llamar a createPaymentPreference con overridePrice: 1 cobraba 1
    // peso por un servicio de 40000. Es un Server Action publico, asi que eso
    // era un descuento arbitrario a pedido.
    //
    // Para combos y carritos el total sale de la base. Antes se sumaba
    // services.price, y eso estaba mal para los combos: un combo ES un
    // descuento, asi que su precio es menor que la suma de sus partes. En los
    // 11 combos de la base, por ejemplo, "color y keratina" cuesta 25.000 pero
    // sus dos servicios suman 60.000, y se cobraba el doble.
    //
    // Se usa appointments.service_price, que ya es confiable: para combos
    // createPublicComboAppointment prorratea desde el precio verificado en la
    // base y ajusta el ultimo servicio para que la suma de EXACTAMENTE el
    // precio del combo; para el carrito, createPublicAppointment guarda el
    // precio del servicio que leyo de la base. services.price queda solo como
    // fallback para turnos con service_price null.
    const appointmentIds = Array.from(
      new Set([appointment.id, ...(appointmentData.comboAppointmentIds || [])])
    );

    const { data: chargeRows } = await admin
      .from("appointments")
      .select("id, service_id, service_price")
      .in("id", appointmentIds)
      .eq("shop_id", appointmentData.shopId);

    // Solo los turnos que realmente existen y son de este local entran al total.
    const existingIds = new Set((chargeRows || []).map((r) => r.id));
    if (!existingIds.has(appointment.id)) {
      return { success: false, error: "Turno no encontrado para generar preferencia" };
    }

    const serviceIds = Array.from(
      new Set((chargeRows || []).map((r) => r.service_id).filter((id): id is string => Boolean(id)))
    );
    const { data: chargeServices } = await admin
      .from("services")
      .select("id, name, price, hide_price")
      .in("id", serviceIds);

    const serviceById = new Map((chargeServices || []).map((s) => [s.id, s]));

    // Un combo tiene precio propio: se cobra entero, sin filtro de hide_price.
    // Si uno de sus servicios esta marcado "a convenir", el precio del combo
    // sigue siendo el que se cobrar, y todos sus turnos entran como pagados.
    //
    // comboId lo manda el cliente pero se verifica contra la base: tiene que
    // ser de este local, estar activo, y sus servicios tienen que ser
    // exactamente los de estos turnos. Si no verifica, cae al camino del
    // carrito, que igual cobra el precio de la base (service_price).
    let effectivePrice = 0;
    let paidAppointmentIds: string[] = [];

    const resolvedCombo = appointmentData.comboId
      ? await resolveComboFromDb(admin, appointmentData.shopId, appointmentData.comboId, serviceIds)
      : null;

    if (resolvedCombo) {
      effectivePrice = resolvedCombo.price;
      // Orden de appointmentIds: es el orden de los bloques de tiempo.
      paidAppointmentIds = appointmentIds.filter((id) => existingIds.has(id));
    } else {
      for (const row of chargeRows || []) {
        const svc = row.service_id ? serviceById.get(row.service_id) : null;
        if (!svc || svc.hide_price) continue;
        const stored = Number(row.service_price);
        effectivePrice += stored > 0 ? stored : Number(svc.price) || 0;
        paidAppointmentIds.push(row.id);
      }
    }

    if (effectivePrice <= 0) {
      return { success: false, error: "No hay nada para cobrar" };
    }

    const { data: shopPolicy, error: shopPolicyError } = await admin
      .from("shops")
      .select("booking_deposit_enabled, booking_deposit_amount, mp_access_token")
      .eq("id", appointment.shop_id)
      .maybeSingle();

    let resolvedShopPolicy = shopPolicy;
    if ((!resolvedShopPolicy || shopPolicyError) && appointmentData.shopSlug) {
      const { data: bySlug } = await admin
        .from("shops")
        .select("booking_deposit_enabled, booking_deposit_amount, mp_access_token")
        .eq("slug", appointmentData.shopSlug)
        .maybeSingle();
      if (bySlug) resolvedShopPolicy = bySlug;
    }

    // La sena la cobra el LOCAL, con su propia cuenta de Mercado Pago. Sin
    // fallback a MP_ACCESS_TOKEN: ese token es de Klip y la plata se perdia.
    const shopMpToken = resolveShopMpToken(resolvedShopPolicy);
    if (!shopMpToken.ok) {
      return { success: false, error: shopMpToken.error };
    }
    const accessToken = shopMpToken.accessToken;
    const paymentMethods = buildMpPaymentMethods(
      await fetchShopMpPaymentConfig(admin, appointmentData.shopId)
    );

    const servicePrice = Math.max(0, effectivePrice);
    const depositEnabled = resolvedShopPolicy?.booking_deposit_enabled !== false;
    const configuredDeposit = Math.max(0, Number(resolvedShopPolicy?.booking_deposit_amount ?? 0));
    const chargeAmount = depositEnabled
      ? Math.max(1, Math.min(servicePrice, configuredDeposit > 0 ? configuredDeposit : servicePrice))
      : Math.max(1, servicePrice);

    await admin
      .from("appointments")
      .update({
        deposit_amount: chargeAmount,
        updated_at: new Date().toISOString(),
      })
      .eq("id", appointment.id)
      .eq("shop_id", appointmentData.shopId);

    const baseUrl = (process.env.NEXT_PUBLIC_SITE_URL || process.env.NEXT_PUBLIC_BASE_URL || "https://klip.com.ar").replace(/\/+$/, "");
    const successUrl = `${baseUrl}/confirmacion?status=success&slug=${encodeURIComponent(appointmentData.shopSlug)}`;
    const pendingUrl = `${baseUrl}/confirmacion?status=pending&slug=${encodeURIComponent(appointmentData.shopSlug)}`;
    const failureUrl = `${baseUrl}/confirmacion?status=failure&slug=${encodeURIComponent(appointmentData.shopSlug)}`;
    const notificationUrl = buildShopNotificationUrl(baseUrl, appointmentData.shopId);
    const canUseBackUrls = /^https?:\/\//.test(baseUrl) && !/localhost|127\.0\.0\.1/.test(baseUrl);
    const shouldSendWebhook = notificationUrl.startsWith("https://");

    const client = new MercadoPagoConfig({ accessToken });
    const preference = new Preference(client);

    const preferenceResult = await preference.create({
      body: {
        items: [
          {
            id: appointment.id,
            title: depositEnabled ? `SeÃ±a - ${serviceName}` : serviceName,
            description: `${depositEnabled ? "SeÃ±a" : "Turno"} - ${serviceName}`,
            quantity: 1,
            unit_price: chargeAmount,
            currency_id: "ARS",
          },
        ],
        ...(customerEmail ? { payer: { email: customerEmail } } : {}),
        back_urls: canUseBackUrls
          ? {
              success: successUrl,
              pending: pendingUrl,
              failure: failureUrl,
            }
          : undefined,
        auto_return: canUseBackUrls ? "approved" : undefined,
        external_reference: appointment.id,
        notification_url: shouldSendWebhook ? notificationUrl : undefined,
        ...(paymentMethods ? { payment_methods: paymentMethods } : {}),
        metadata: {
          appointment_id: appointment.id,
          shop_id: appointmentData.shopId,
          // Set que calcula el servidor. El webhook confirma estos turnos y
          // ningun otro: mandarle la lista desde el cliente permitia meter en
          // el pago un servicio "a convenir" y que quedara confirmado sin pago.
          paid_appointment_ids: JSON.stringify(paidAppointmentIds),
          ...(appointmentData.comboAppointmentIds ? { combo_appointment_ids: JSON.stringify(appointmentData.comboAppointmentIds) } : {}),
        },
      },
    });

    if (!preferenceResult.id || !preferenceResult.init_point) {
      return { success: false, error: "No se pudo crear la preferencia de pago" };
    }

    return {
      success: true,
      data: {
        initPoint: preferenceResult.init_point,
        preferenceId: preferenceResult.id,
        chargedAmount: chargeAmount,
        isDeposit: depositEnabled,
      },
    };
  } catch (error) {
    console.error("[createPaymentPreference] error:", error);
    const sdkMessage =
      error && typeof error === "object" && "message" in error
        ? String((error as { message?: unknown }).message || "")
        : "";
    const sdkCause =
      error && typeof error === "object" && "cause" in error
        ? JSON.stringify((error as { cause?: unknown }).cause)
        : "";
    const detailedMessage = [sdkMessage, sdkCause].filter(Boolean).join(" | ");
    return {
      success: false,
      error: detailedMessage || (error instanceof Error ? error.message : "Error al crear preferencia de pago"),
    };
  }
}

export type CombinedCheckoutInput = {
  shopId: string;
  shopSlug: string;
  customerName: string;
  customerEmail?: string;
  customerPhone: string;
  authenticatedUserId?: string;
  paymentMethod: "mp" | "bank_transfer";
  staffId?: string;
  startTime: string;
  combo?: {
    comboId: string;
    comboName: string;
    comboPrice: number;
    services: { id: string; name: string; duration_minutes: number; price: number }[];
    totalDuration: number;
  };
  cartServices?: { id: string; name: string; duration_minutes: number; price: number }[];
  storeItems: StoreCheckoutItem[];
};

export type CombinedCheckoutOutput = {
  appointmentIds: string[];
  orderId: string;
  serviceAmount: number;
  productsAmount: number;
  totalAmount: number;
  chargedAmount: number;
  isDeposit: boolean;
  initPoint?: string;
  preferenceId?: string;
  bankTransfer?: { cbu: string; alias: string; bankName: string };
};

/**
 * Combined checkout: reserves the appointment(s) AND creates the store order in one
 * action, paying everything together (one Mercado Pago preference or one bank transfer).
 * On failure it rolls back both the appointments and the order (restoring stock).
 */
export async function createCombinedCheckout(
  input: CombinedCheckoutInput
): Promise<ActionResult<CombinedCheckoutOutput>> {
  try {
    const admin = await createAdminClient();
    const appointmentIds: string[] = [];

    const rollbackAppointments = async () => {
      if (appointmentIds.length === 0) return;
      await admin
        .from("appointments")
        .delete()
        .eq("shop_id", input.shopId)
        .eq("status", "pending_payment")
        .in("id", appointmentIds);
    };

    // 1. Create appointments (pending_payment)
    if (input.combo) {
      const combo = input.combo;
      const result = await createPublicComboAppointment({
        shopId: input.shopId,
        comboId: combo.comboId,
        comboName: combo.comboName,
        comboPrice: combo.comboPrice,
        services: combo.services.map((s) => ({ id: s.id, name: s.name, duration_minutes: s.duration_minutes, price: s.price })),
        staffId: input.staffId,
        customerName: input.customerName,
        customerEmail: input.customerEmail?.trim() || undefined,
        customerPhone: input.customerPhone,
        authenticatedUserId: input.authenticatedUserId,
        status: "pending_payment",
        startTime: input.startTime,
      });
      if (!result.success) return result;
      if (result.data) appointmentIds.push(...result.data.appointmentIds);
    } else if (input.cartServices && input.cartServices.length > 0) {
      let prevEnd = input.startTime;
      for (const svc of input.cartServices) {
        const svcStart = prevEnd;
        const svcEnd = new Date(new Date(svcStart).getTime() + svc.duration_minutes * 60000).toISOString();
        const result = await createPublicAppointment({
          shopId: input.shopId,
          serviceId: svc.id,
          staffId: input.staffId,
          customerName: input.customerName,
          customerEmail: input.customerEmail?.trim() || undefined,
          customerPhone: input.customerPhone,
          authenticatedUserId: input.authenticatedUserId,
          status: "pending_payment",
          startTime: svcStart,
          endTime: svcEnd,
        });
        if (!result.success) {
          await rollbackAppointments();
          return result;
        }
        if (result.data) appointmentIds.push(result.data.appointmentId);
        prevEnd = svcEnd;
      }
    } else {
      return { success: false, error: "No seleccionaste servicios ni combo" };
    }

    if (appointmentIds.length === 0) {
      return { success: false, error: "No se pudo crear el turno" };
    }

    // El monto sale de los turnos recien creados, no del input. createPublicComboAppointment
    // ya verifica el combo contra la base, asi que su service_price prorrateado
    // es confiable; createPublicAppointment guarda el precio del servicio que leyo.
    // Releerlos evita depender de lo que mandaba el cliente.
    const { data: createdRows } = await admin
      .from("appointments")
      .select("id, service_id, service_price")
      .in("id", appointmentIds)
      .eq("shop_id", input.shopId);

    const createdServiceIds = Array.from(
      new Set((createdRows || []).map((r) => r.service_id).filter((id): id is string => Boolean(id)))
    );

    // Mismo criterio que createPaymentPreference: si es un combo verificado se
    // cobra combos.price entero, sin filtro de hide_price. Si no, los servicios
    // "a convenir" quedan fuera: se pagan en el local, y cobrarlos aqui los
    // confirmaba sin pago.
    const verifiedCombo = input.combo?.comboId
      ? await resolveComboFromDb(admin, input.shopId, input.combo.comboId, createdServiceIds)
      : null;

    let serviceAmount: number;
    let paidAppointmentIds: string[];

    if (verifiedCombo) {
      serviceAmount = verifiedCombo.price;
      paidAppointmentIds = appointmentIds.slice();
    } else {
      const { data: createdServices } = await admin
        .from("services")
        .select("id, hide_price")
        .in("id", createdServiceIds);
      const hidePriceIds = new Set(
        (createdServices || []).filter((s) => s.hide_price).map((s) => s.id)
      );

      const payableRows = (createdRows || []).filter(
        (r) => !(r.service_id && hidePriceIds.has(r.service_id))
      );

      serviceAmount = payableRows.reduce(
        (sum, row) => sum + (Number(row.service_price) || 0),
        0
      );

      // En el orden en que se crearon: es el orden de los bloques de tiempo.
      const payableIdSet = new Set(payableRows.map((r) => r.id));
      paidAppointmentIds = appointmentIds.filter((id) => payableIdSet.has(id));
    }

    if (serviceAmount <= 0) {
      await rollbackAppointments();
      return { success: false, error: "No hay nada para cobrar" };
    }

    // 2. Create the store order (stock already decremented)
    const orderResult = await createStoreOrderRecord({
      shopId: input.shopId,
      items: input.storeItems,
      customerName: input.customerName,
      customerEmail: input.customerEmail?.trim() || "",
      customerPhone: input.customerPhone,
    });
    if (!orderResult.success) {
      await rollbackAppointments();
      return { success: false, error: orderResult.error || "No se pudo crear el pedido" };
    }
    if (!orderResult.data) {
      await rollbackAppointments();
      return { success: false, error: "No se pudo crear el pedido" };
    }
    const { orderId, lineItems, totalAmount: productsAmount } = orderResult.data;

    const rollbackOrder = async () => {
      await restoreOrderStock(admin, input.shopId, orderId);
      await admin.from("orders").delete().eq("id", orderId).eq("shop_id", input.shopId);
    };

    const totalAmount = serviceAmount + productsAmount;
    // El turno principal es el external_reference del pago y el primero que
    // procesa el webhook, asi que tiene que ser uno de los que se cobran. El
    // cliente manda el carrito completo, que puede arrancar con un servicio "a
    // convenir"; si ese fuera el principal, quedaria confirmado sin pago.
    const mainAppointmentId = paidAppointmentIds[0];

    // 3. Bank transfer â€” return the details so the client can show them
    if (input.paymentMethod === "bank_transfer") {
      const { data: shop } = await admin
        .from("shops")
        .select("bank_cvu_cbu, bank_alias, bank_name")
        .eq("id", input.shopId)
        .maybeSingle();

      return {
        success: true,
        data: {
          appointmentIds,
          orderId,
          serviceAmount,
          productsAmount,
          totalAmount,
          chargedAmount: totalAmount,
          isDeposit: false,
          bankTransfer: {
            cbu: shop?.bank_cvu_cbu || "",
            alias: shop?.bank_alias || "",
            bankName: shop?.bank_name || "",
          },
        },
      };
    }

    // 4. Mercado Pago â€” one combined preference
    const { data: shop } = await admin
      .from("shops")
      .select("booking_deposit_enabled, booking_deposit_amount, mp_access_token")
      .eq("id", input.shopId)
      .maybeSingle();

    // Cobro combinado (servicios + productos): tambien es plata del local.
    const shopMpToken = resolveShopMpToken(shop);
    if (!shopMpToken.ok) {
      await rollbackOrder();
      await rollbackAppointments();
      return { success: false, error: shopMpToken.error };
    }
    const accessToken = shopMpToken.accessToken;

    const paymentMethods = buildMpPaymentMethods(
      await fetchShopMpPaymentConfig(admin, input.shopId)
    );

    // Deposit applies only to the service portion; products always charge full price
    const depositEnabled = shop?.booking_deposit_enabled !== false;
    const configuredDeposit = Math.max(0, Number(shop?.booking_deposit_amount ?? 0));
    const depositCharge = depositEnabled
      ? Math.max(1, Math.min(serviceAmount, configuredDeposit > 0 ? configuredDeposit : serviceAmount))
      : Math.max(1, serviceAmount);
    const isDeposit = depositEnabled && depositCharge < serviceAmount;
    const chargedAmount = depositCharge + productsAmount;

    const cartLen = input.cartServices?.length ?? 0;
    const serviceTitle = input.combo
      ? input.combo.comboName
      : cartLen === 1
        ? (input.cartServices?.[0]?.name ?? "Servicio")
        : `${cartLen} servicios`;

    const baseUrl = (process.env.NEXT_PUBLIC_SITE_URL || process.env.NEXT_PUBLIC_BASE_URL || "https://klip.com.ar").replace(/\/+$/, "");
    const successUrl = `${baseUrl}/confirmacion?status=success&slug=${encodeURIComponent(input.shopSlug)}`;
    const pendingUrl = `${baseUrl}/confirmacion?status=pending&slug=${encodeURIComponent(input.shopSlug)}`;
    const failureUrl = `${baseUrl}/confirmacion?status=failure&slug=${encodeURIComponent(input.shopSlug)}`;
    const notificationUrl = buildShopNotificationUrl(baseUrl, input.shopId);
    const canUseBackUrls = /^https?:\/\//.test(baseUrl) && !/localhost|127\.0\.0\.1/.test(baseUrl);
    const shouldSendWebhook = notificationUrl.startsWith("https://");

    const client = new MercadoPagoConfig({ accessToken });
    const preference = new Preference(client);

    let preferenceResult;
    try {
      preferenceResult = await preference.create({
        body: {
          items: [
            {
              id: mainAppointmentId,
              title: isDeposit ? `SeÃ±a - ${serviceTitle}` : serviceTitle,
              description: `${isDeposit ? "SeÃ±a" : "Turno"} - ${serviceTitle}`,
              quantity: 1,
              unit_price: depositCharge,
              currency_id: "ARS",
            },
            ...lineItems.map((li) => ({
              id: li.productId,
              title: li.name,
              description: li.name,
              quantity: li.quantity,
              unit_price: li.unitPrice,
              currency_id: "ARS",
            })),
          ],
          ...(input.customerEmail?.trim() ? { payer: { email: input.customerEmail.trim() } } : {}),
          back_urls: canUseBackUrls
            ? { success: successUrl, pending: pendingUrl, failure: failureUrl }
            : undefined,
          auto_return: canUseBackUrls ? "approved" : undefined,
          external_reference: mainAppointmentId,
          notification_url: shouldSendWebhook ? notificationUrl : undefined,
          ...(paymentMethods ? { payment_methods: paymentMethods } : {}),
          metadata: {
            type: "combined",
            appointment_id: mainAppointmentId,
            shop_id: input.shopId,
            order_id: orderId,
            // Set que calcula el servidor; el webhook confirma estos turnos y
            // ninguno mas. Ver createPaymentPreference para el detalle.
            paid_appointment_ids: JSON.stringify(paidAppointmentIds),
            ...(input.combo ? { combo_appointment_ids: JSON.stringify(appointmentIds) } : {}),
          },
        },
      });
    } catch (e) {
      await rollbackOrder();
      await rollbackAppointments();
      throw e;
    }

    if (!preferenceResult.id || !preferenceResult.init_point) {
      await rollbackOrder();
      await rollbackAppointments();
      throw new Error("No se pudo crear la preferencia de pago");
    }

    await admin
      .from("orders")
      .update({ mp_preference_id: preferenceResult.id, updated_at: new Date().toISOString() })
      .eq("id", orderId)
      .eq("shop_id", input.shopId);

    await admin
      .from("appointments")
      .update({ deposit_amount: depositCharge, updated_at: new Date().toISOString() })
      .eq("id", mainAppointmentId)
      .eq("shop_id", input.shopId);

    return {
      success: true,
      data: {
        appointmentIds,
        orderId,
        serviceAmount,
        productsAmount,
        totalAmount,
        chargedAmount,
        isDeposit,
        initPoint: preferenceResult.init_point,
        preferenceId: preferenceResult.id,
      },
    };
  } catch (error) {
    console.error("[createCombinedCheckout] error:", error);
    const sdkMessage =
      error && typeof error === "object" && "message" in error
        ? String((error as { message?: unknown }).message || "")
        : "";
    const sdkCause =
      error && typeof error === "object" && "cause" in error
        ? JSON.stringify((error as { cause?: unknown }).cause)
        : "";
    const detailedMessage = [sdkMessage, sdkCause].filter(Boolean).join(" | ");
    return {
      success: false,
      error: detailedMessage || (error instanceof Error ? error.message : "Error inesperado al procesar el pago"),
    };
  }
}

// Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ MP booking intents (phase 2): no appointments before payment approval Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬

type MpIntentServiceItem = { id: string; name: string; duration_minutes: number; price: number; startTime?: string; endTime?: string };

type CreateMpServiceIntentInput = {
  shopId: string;
  shopSlug: string;
  /** Payable services in order (hidden-price/at-shop services must be booked separately as confirmed). */
  services: MpIntentServiceItem[];
  staffId?: string;
  customerName: string;
  customerEmail?: string;
  customerPhone: string;
  authenticatedUserId?: string;
  startTime: string;
  /** Overall end time of the block covering all payable items (use when items are not contiguous in the original cart). */
  endTime?: string;
};

type CreateMpComboIntentInput = {
  shopId: string;
  shopSlug: string;
  comboId: string;
  comboName: string;
  comboPrice: number;
  services: { id: string; name: string; duration_minutes: number; price: number }[];
  staffId?: string;
  customerName: string;
  customerEmail?: string;
  customerPhone: string;
  authenticatedUserId?: string;
  startTime: string;
};

type CreateMpIntentOutput = {
  intentId: string;
  initPoint: string;
  preferenceId: string;
  chargedAmount: number;
  isDeposit: boolean;
};

type CreateMpCombinedIntentInput = {
  shopId: string;
  shopSlug: string;
  customerName: string;
  customerEmail?: string;
  customerPhone: string;
  authenticatedUserId?: string;
  staffId?: string;
  startTime: string;
  combo?: {
    comboId: string;
    comboName: string;
    comboPrice: number;
    services: { id: string; name: string; duration_minutes: number; price: number }[];
    totalDuration: number;
  };
  cartServices?: MpIntentServiceItem[];
  storeItems: StoreCheckoutItem[];
};

type CreateMpCombinedIntentOutput = {
  intentId: string;
  orderId?: never;
  appointmentIds?: never;
  serviceAmount: number;
  productsAmount: number;
  totalAmount: number;
  chargedAmount: number;
  isDeposit: boolean;
  initPoint: string;
  preferenceId: string;
};

function mpBaseUrls(shopSlug: string) {
  const baseUrl = (process.env.NEXT_PUBLIC_SITE_URL || process.env.NEXT_PUBLIC_BASE_URL || "https://klip.com.ar").replace(/\/+$/, "");
  const encodedSlug = encodeURIComponent(shopSlug);
  return {
    baseUrl,
    successUrl: `${baseUrl}/confirmacion?status=success&slug=${encodedSlug}`,
    pendingUrl: `${baseUrl}/confirmacion?status=pending&slug=${encodedSlug}`,
    failureUrl: `${baseUrl}/confirmacion?status=failure&slug=${encodedSlug}`,
    canUseBackUrls: /^https?:\/\//.test(baseUrl) && !/localhost|127\.0\.0\.1/.test(baseUrl),
  };
}

async function createMpPreferenceForIntent(params: {
  admin: Awaited<ReturnType<typeof createAdminClient>>;
  shopId: string;
  shopSlug: string;
  intentId: string;
  title: string;
  unitPrice: number;
  isDeposit: boolean;
  customerEmail?: string;
  metadata: Record<string, unknown>;
  items?: Array<{ id: string; title: string; description?: string; quantity: number; unit_price: number; currency_id: "ARS" }>;
}) {
  const { data: shop } = await params.admin
    .from("shops")
    .select("mp_access_token")
    .eq("id", params.shopId)
    .maybeSingle();

  const shopMpToken = resolveShopMpToken(shop);
  if (!shopMpToken.ok) return { success: false as const, error: shopMpToken.error };

  const paymentMethods = buildMpPaymentMethods(await fetchShopMpPaymentConfig(params.admin, params.shopId));
  const { baseUrl, successUrl, pendingUrl, failureUrl, canUseBackUrls } = mpBaseUrls(params.shopSlug);
  const notificationUrl = buildShopNotificationUrl(baseUrl, params.shopId);
  const shouldSendWebhook = notificationUrl.startsWith("https://");

  const client = new MercadoPagoConfig({ accessToken: shopMpToken.accessToken });
  const preference = new Preference(client);
  const preferenceResult = await preference.create({
    body: {
      items: params.items ?? [
        {
          id: params.intentId,
          title: params.isDeposit ? `SeÃƒÂ±a - ${params.title}` : params.title,
          description: `${params.isDeposit ? "SeÃƒÂ±a" : "Turno"} - ${params.title}`,
          quantity: 1,
          unit_price: params.unitPrice,
          currency_id: "ARS",
        },
      ],
      ...(params.customerEmail?.trim() ? { payer: { email: params.customerEmail.trim() } } : {}),
      back_urls: canUseBackUrls ? { success: successUrl, pending: pendingUrl, failure: failureUrl } : undefined,
      auto_return: canUseBackUrls ? "approved" : undefined,
      external_reference: `pending_booking:${params.intentId}`,
      notification_url: shouldSendWebhook ? notificationUrl : undefined,
      ...(paymentMethods ? { payment_methods: paymentMethods } : {}),
      metadata: {
        ...params.metadata,
        intent_id: params.intentId,
        shop_id: params.shopId,
      },
    },
  });

  if (!preferenceResult.id || !preferenceResult.init_point) {
    return { success: false as const, error: "No se pudo crear la preferencia de pago" };
  }

  return {
    success: true as const,
    data: { initPoint: preferenceResult.init_point, preferenceId: preferenceResult.id },
  };
}

export async function createMpServiceBookingIntent(
  input: CreateMpServiceIntentInput
): Promise<ActionResult<CreateMpIntentOutput>> {
  try {
    if (!input.services || input.services.length === 0) {
      return { success: false, error: "No seleccionaste servicios" };
    }

    const headersList = await headers();
    const ip = headersList.get("x-forwarded-for")?.split(",")[0]?.trim() || headersList.get("x-real-ip") || "unknown";
    const ipKey = `completed-booking:${ip}:${input.shopId}`;
    if (completedBookingCache.has(ipKey) && !input.authenticatedUserId) {
      return { success: false, error: "login_required" };
    }

    const admin = await createAdminClient();
    const startDate = new Date(input.startTime);
    if (Number.isNaN(startDate.getTime())) return { success: false, error: "Horario invalido" };

    if (input.customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.customerEmail)) {
      return { success: false, error: "Email invÃƒÂ¡lido" };
    }
    const cleanPhone = input.customerPhone.replace(/\D/g, "");
    if (cleanPhone.length < 7 || cleanPhone.length > 15) return { success: false, error: "TelÃƒÂ©fono invÃƒÂ¡lido" };
    const customerName = input.customerName.trim();
    if (customerName.length < 2 || customerName.length > 100) return { success: false, error: "Nombre invÃƒÂ¡lido" };

    const totalDuration = input.services.reduce((sum, s) => sum + (s.duration_minutes || 0), 0);
    if (totalDuration <= 0) return { success: false, error: "DuraciÃƒÂ³n invÃƒÂ¡lida" };
    let overallEnd = new Date(startDate.getTime() + totalDuration * 60000).toISOString();
    if (input.endTime) {
      const parsedEnd = new Date(input.endTime);
      if (!Number.isNaN(parsedEnd.getTime()) && parsedEnd > startDate) {
        overallEnd = parsedEnd.toISOString();
      }
    }

    const bookingDate = getArgentinaDateKey(input.startTime);
    const todayAr = getArgentinaDateString();
    if (bookingDate < todayAr) return { success: false, error: "No se puede reservar en una fecha pasada" };
    if (bookingDate === todayAr) {
      const nowMinutes = getArgentinaMinutesSinceMidnight(new Date());
      const bookingMinutes = getArgentinaMinutesSinceMidnight(input.startTime);
      if (bookingMinutes < nowMinutes) return { success: false, error: "No se puede reservar en un horario pasado" };
    }

    // Load service data from DB (trusted)
    const serviceIds = input.services.map((s) => s.id);
    const { data: dbServices } = await admin
      .from("services")
      .select("id, name, duration_minutes, price, hide_price, shop_id")
      .in("id", serviceIds);
    const byId = new Map((dbServices || []).map((s) => [s.id, s]));
    for (const sid of serviceIds) {
      const s = byId.get(sid);
      if (!s || s.shop_id !== input.shopId) return { success: false, error: "Servicio no disponible" };
      if (!s.duration_minutes || s.duration_minutes <= 0) return { success: false, error: "DuraciÃƒÂ³n invÃƒÂ¡lida" };
    }

    const items = input.services.map((s) => {
      const db = byId.get(s.id)!;
      return {
        serviceId: db.id,
        name: db.name,
        durationMinutes: db.duration_minutes!,
        price: Number(db.price) || 0,
        hidePrice: !!db.hide_price,
      };
    });
    // MP intent should only include payable services; caller must have booked at-shop ones separately.
    if (items.some((i) => i.hidePrice)) {
      return { success: false, error: "Los servicios a convenir no se cobran online" };
    }

    const { data: shopHoursRow } = await admin.from("shops").select("business_hours").eq("id", input.shopId).maybeSingle();
    const businessHours = shopHoursRow?.business_hours;
    const dayIndex = getWeekdayFromDateString(bookingDate);
    const startMinutes = getArgentinaMinutesSinceMidnight(input.startTime);
    const endMinutes = getArgentinaMinutesSinceMidnight(overallEnd);

    // Resolve staff (similar to combo/cart block)
    let resolvedStaffId = input.staffId || null;
    if (resolvedStaffId) {
      const { data: staffServiceRows } = await admin.from("staff_services").select("service_id").eq("staff_id", resolvedStaffId);
      if (staffServiceRows && staffServiceRows.length > 0) {
        const assignedSet = new Set(staffServiceRows.map((r) => r.service_id));
        const ok = items.every((it) => assignedSet.has(it.serviceId));
        if (!ok) return { success: false, error: "El profesional no realiza uno de los servicios seleccionados" };
      }
    }

    // Resolve effective schedule for block (use provided staff or find one)
    let effectiveDayConfig: { open: boolean; start: string; end: string; break_start?: string | null; break_end?: string | null };

    const resolveBlockSchedule = async (staffId: string | null) => {
      if (staffId) {
        const { data: staffSchedules } = await admin
          .from("staff_schedules")
          .select("day_of_week, is_active, start_time, end_time, break_start, break_end")
          .eq("staff_id", staffId);
        const staffSchedule = (staffSchedules || []).find((s) => s.day_of_week === dayIndex) ?? null;
        if (staffSchedule) {
          if (!staffSchedule.is_active) return { ok: false as const, error: "El profesional no trabaja este dia" };
          const cfg = {
            open: true,
            start: staffSchedule.start_time.slice(0, 5),
            end: staffSchedule.end_time.slice(0, 5),
            break_start: staffSchedule.break_start?.slice(0, 5) ?? null,
            break_end: staffSchedule.break_end?.slice(0, 5) ?? null,
          };
          const shopConfig = await resolveShopDayConfig(admin, input.shopId, dayIndex, businessHours);
          if (shopConfig.open) {
            cfg.start = minutesToHHmm(Math.max(hhmmToMinutes(cfg.start), hhmmToMinutes(shopConfig.start)));
            cfg.end = minutesToHHmm(Math.min(hhmmToMinutes(cfg.end), hhmmToMinutes(shopConfig.end)));
          }
          return { ok: true as const, cfg };
        } else if ((staffSchedules || []).length > 0) {
          return { ok: false as const, error: "El profesional no trabaja este dia" };
        } else {
          return { ok: true as const, cfg: await resolveShopDayConfig(admin, input.shopId, dayIndex, businessHours) };
        }
      }
      return { ok: true as const, cfg: await resolveShopDayConfig(admin, input.shopId, dayIndex, businessHours) };
    };

    if (resolvedStaffId) {
      const sched = await resolveBlockSchedule(resolvedStaffId);
      if (!sched.ok) return { success: false, error: sched.error };
      effectiveDayConfig = sched.cfg;
    } else {
      effectiveDayConfig = await resolveShopDayConfig(admin, input.shopId, dayIndex, businessHours);
    }

    // Apply date overrides
    const overrideResult = await fetchPublicShopDateOverrides(input.shopId, bookingDate, bookingDate);
    if (overrideResult.success && overrideResult.data) {
      const shopOverride = overrideResult.data.find((o) => o.staff_id === null);
      if (shopOverride) {
        if (shopOverride.is_closed) return { success: false, error: "El local esta cerrado este dia" };
        if (shopOverride.start_time && shopOverride.end_time) {
          effectiveDayConfig.start = minutesToHHmm(Math.max(hhmmToMinutes(effectiveDayConfig.start), hhmmToMinutes(shopOverride.start_time)));
          effectiveDayConfig.end = minutesToHHmm(Math.min(hhmmToMinutes(effectiveDayConfig.end), hhmmToMinutes(shopOverride.end_time)));
        }
        if (shopOverride.break_start && shopOverride.break_end) {
          const bs = hhmmToMinutes(shopOverride.break_start); const be = hhmmToMinutes(shopOverride.break_end);
          const st = hhmmToMinutes(effectiveDayConfig.start); const en = hhmmToMinutes(effectiveDayConfig.end);
          if (st < bs && bs < be && be < en) { effectiveDayConfig.break_start = shopOverride.break_start; effectiveDayConfig.break_end = shopOverride.break_end; }
        }
      }
      if (resolvedStaffId) {
        const staffOverride = overrideResult.data.find((o) => o.staff_id === resolvedStaffId);
        if (staffOverride) {
          if (staffOverride.is_closed) return { success: false, error: "El profesional no trabaja este dia" };
          if (staffOverride.start_time && staffOverride.end_time) {
            effectiveDayConfig.start = minutesToHHmm(Math.max(hhmmToMinutes(effectiveDayConfig.start), hhmmToMinutes(staffOverride.start_time)));
            effectiveDayConfig.end = minutesToHHmm(Math.min(hhmmToMinutes(effectiveDayConfig.end), hhmmToMinutes(staffOverride.end_time)));
          }
          if (staffOverride.break_start && staffOverride.break_end) {
            const bs = hhmmToMinutes(staffOverride.break_start); const be = hhmmToMinutes(staffOverride.break_end);
            const st = hhmmToMinutes(effectiveDayConfig.start); const en = hhmmToMinutes(effectiveDayConfig.end);
            if (st < bs && bs < be && be < en) { effectiveDayConfig.break_start = staffOverride.break_start; effectiveDayConfig.break_end = staffOverride.break_end; }
          }
        }
      }
    }

    if (!effectiveDayConfig.open) {
      return { success: false, error: resolvedStaffId ? "El profesional no trabaja en este horario" : "El local esta cerrado en ese horario" };
    }
    const openMinutes = hhmmToMinutes(effectiveDayConfig.start);
    const closeMinutes = hhmmToMinutes(effectiveDayConfig.end);
    if (openMinutes >= closeMinutes || startMinutes < openMinutes || endMinutes > closeMinutes) {
      return { success: false, error: "El horario seleccionado esta fuera del horario de atencion" };
    }
    if (effectiveDayConfig.break_start && effectiveDayConfig.break_end) {
      const breakStart = hhmmToMinutes(effectiveDayConfig.break_start);
      const breakEnd = hhmmToMinutes(effectiveDayConfig.break_end);
      if (startMinutes < breakEnd && endMinutes > breakStart) {
        return { success: false, error: "El horario seleccionado coincide con el descanso" };
      }
    }

    // Auto-assign staff if needed
    if (!resolvedStaffId) {
      const overrides = overrideResult.success ? (overrideResult.data || []) : [];
      const staffOverrideMap = new Map<string, (typeof overrides)[0]>();
      for (const o of overrides) if (o.staff_id) staffOverrideMap.set(o.staff_id, o);

      const { data: allStaff } = await admin
        .from("shop_memberships").select("user_id")
        .eq("shop_id", input.shopId).eq("is_active", true).in("role", ["owner", "staff"]);
      const staffIds = (allStaff || []).map((m) => m.user_id);
      const { data: allStaffServices } = await admin.from("staff_services").select("staff_id, service_id").in("staff_id", staffIds);
      const servicesByStaff = new Map<string, Set<string>>();
      for (const row of allStaffServices || []) {
        if (!servicesByStaff.has(row.staff_id)) servicesByStaff.set(row.staff_id, new Set());
        servicesByStaff.get(row.staff_id)!.add(row.service_id);
      }

      const [{ data: conflictingAppts }, { data: pendingConflicts }, { data: daySchedules }] = await Promise.all([
        admin.from("appointments").select("staff_id, status, created_at").eq("shop_id", input.shopId)
          .lt("start_time", overallEnd).gt("end_time", input.startTime).not("status", "eq", "cancelled").not("staff_id", "is", null),
        admin.from("pending_bookings").select("staff_id").eq("shop_id", input.shopId).eq("status", "pending")
          .gt("expires_at", new Date().toISOString()).lt("start_time", overallEnd).gt("end_time", input.startTime).not("staff_id", "is", null),
        admin.from("staff_schedules").select("staff_id, day_of_week, is_active, start_time, end_time, break_start, break_end").in("staff_id", staffIds).limit(1000),
      ]);
      const busyStaffIds = new Set<string>();
      for (const apt of conflictingAppts || []) if (apt.staff_id && shouldBlockSlot(apt.status, apt.created_at)) busyStaffIds.add(apt.staff_id);
      for (const pb of pendingConflicts || []) if (pb.staff_id) busyStaffIds.add(pb.staff_id);
      const scheduleMap = new Map((daySchedules || []).filter((s) => s.day_of_week === dayIndex).map((s) => [s.staff_id, s]));
      const staffConHorario = new Set((daySchedules || []).map((s) => s.staff_id));

      for (const sid of staffIds) {
        if (busyStaffIds.has(sid)) continue;
        const assignedServices = servicesByStaff.get(sid);
        if (assignedServices && assignedServices.size > 0) {
          if (!items.every((it) => assignedServices.has(it.serviceId))) continue;
        }
        const sched = scheduleMap.get(sid);
        if (!sched && staffConHorario.has(sid)) continue;
        if (sched) {
          if (!sched.is_active) continue;
          const so = hhmmToMinutes(sched.start_time.slice(0, 5)); const sc = hhmmToMinutes(sched.end_time.slice(0, 5));
          if (startMinutes < so || endMinutes > sc) continue;
          if (sched.break_start && sched.break_end) {
            const bs = hhmmToMinutes(sched.break_start.slice(0, 5)); const be = hhmmToMinutes(sched.break_end.slice(0, 5));
            if (startMinutes < be && endMinutes > bs) continue;
          }
        }
        const staffOv = staffOverrideMap.get(sid);
        if (staffOv && staffOv.break_start && staffOv.break_end) {
          const bs = hhmmToMinutes(staffOv.break_start); const be = hhmmToMinutes(staffOv.break_end);
          if (startMinutes < be && endMinutes > bs) continue;
        }
        resolvedStaffId = sid;
        break;
      }
      if (!resolvedStaffId) return { success: false, error: "No hay profesionales disponibles para este turno" };

      // re-resolve schedule for chosen staff + overrides
      const schedRes = await resolveBlockSchedule(resolvedStaffId);
      if (!schedRes.ok) return { success: false, error: "No hay profesionales disponibles para este turno" };
      effectiveDayConfig = schedRes.cfg;
      // re-apply staff override on resolved staff
      const staffOv = (overrideResult.success ? overrideResult.data || [] : []).find((o) => o.staff_id === resolvedStaffId);
      if (staffOv) {
        if (staffOv.is_closed) return { success: false, error: "No hay profesionales disponibles para este turno" };
        if (staffOv.start_time && staffOv.end_time) {
          effectiveDayConfig.start = minutesToHHmm(Math.max(hhmmToMinutes(effectiveDayConfig.start), hhmmToMinutes(staffOv.start_time)));
          effectiveDayConfig.end = minutesToHHmm(Math.min(hhmmToMinutes(effectiveDayConfig.end), hhmmToMinutes(staffOv.end_time)));
        }
      }
      const openM = hhmmToMinutes(effectiveDayConfig.start); const closeM = hhmmToMinutes(effectiveDayConfig.end);
      if (startMinutes < openM || endMinutes > closeM) return { success: false, error: "No hay profesionales disponibles para este turno" };
      if (effectiveDayConfig.break_start && effectiveDayConfig.break_end) {
        const bs = hhmmToMinutes(effectiveDayConfig.break_start); const be = hhmmToMinutes(effectiveDayConfig.break_end);
        if (startMinutes < be && endMinutes > bs) return { success: false, error: "No hay profesionales disponibles para este turno" };
      }
    }

    // Conflict checks (appointments + pending_bookings, including null-staff blocks)
    const [{ data: conflicts }, { data: pendingConflicts }] = await Promise.all([
      admin.from("appointments").select("id, staff_id, status, created_at").eq("shop_id", input.shopId)
        .or(`staff_id.eq.${resolvedStaffId},staff_id.is.null`)
        .lt("start_time", overallEnd).gt("end_time", input.startTime).not("status", "eq", "cancelled"),
      admin.from("pending_bookings").select("id, staff_id").eq("shop_id", input.shopId)
        .or(`staff_id.eq.${resolvedStaffId},staff_id.is.null`).eq("status", "pending")
        .gt("expires_at", new Date().toISOString()).lt("start_time", overallEnd).gt("end_time", input.startTime),
    ]);
    const blockingApts = (conflicts || []).filter((apt) => shouldBlockSlot(apt.status as string | null | undefined, apt.created_at as string | null | undefined));
    const hasOwnStaffConflict = blockingApts.some((apt: any) => apt.staff_id === resolvedStaffId);
    const hasNullStaffConflict = blockingApts.some((apt: any) => !apt.staff_id) || (pendingConflicts || []).some((pb: any) => !pb.staff_id);
    const hasOwnPendingConflict = (pendingConflicts || []).some((pb: any) => pb.staff_id === resolvedStaffId);
    if (hasOwnStaffConflict || hasOwnPendingConflict || hasNullStaffConflict) return { success: false, error: "slot_taken" };

    // Pricing (from DB)
    const serviceAmount = items.reduce((sum, it) => sum + it.price, 0);
    if (serviceAmount <= 0) return { success: false, error: "No hay nada para cobrar" };

    const { data: shopPolicy } = await admin.from("shops").select("booking_deposit_enabled, booking_deposit_amount").eq("id", input.shopId).maybeSingle();
    const depositEnabled = shopPolicy?.booking_deposit_enabled !== false;
    const configuredDeposit = Math.max(0, Number(shopPolicy?.booking_deposit_amount ?? 0));
    const chargeAmount = depositEnabled
      ? Math.max(1, Math.min(serviceAmount, configuredDeposit > 0 ? configuredDeposit : serviceAmount))
      : Math.max(1, serviceAmount);
    const isDeposit = depositEnabled && chargeAmount < serviceAmount;

    // Build timed items for payload (preserve provided times if valid, else sequence from start)
    let cursor = startDate.getTime();
    const timedItems = items.map((it, idx) => {
      const providedStart = input.services[idx]?.startTime;
      const providedEnd = input.services[idx]?.endTime;
      const stDate = providedStart ? new Date(providedStart) : new Date(cursor);
      const enDate = providedEnd ? new Date(providedEnd) : new Date(stDate.getTime() + it.durationMinutes * 60000);
      const st = !Number.isNaN(stDate.getTime()) ? stDate.toISOString() : new Date(cursor).toISOString();
      const en = !Number.isNaN(enDate.getTime()) && new Date(enDate.toISOString()).getTime() > new Date(st).getTime()
        ? enDate.toISOString()
        : new Date(new Date(st).getTime() + it.durationMinutes * 60000).toISOString();
      cursor = new Date(st).getTime() + it.durationMinutes * 60000;
      return { ...it, startTime: st, endTime: en };
    });
    // Ensure overallEnd covers all timed items
    const maxEndMs = Math.max(new Date(overallEnd).getTime(), ...timedItems.map((it) => new Date(it.endTime).getTime()));
    if (Number.isFinite(maxEndMs) && maxEndMs > new Date(input.startTime).getTime()) {
      overallEnd = new Date(maxEndMs).toISOString();
    }

    const { data: intent, error: intentError } = await admin
      .from("pending_bookings")
      .insert({
        shop_id: input.shopId,
        service_id: items[0].serviceId,
        staff_id: resolvedStaffId,
        customer_name: customerName,
        customer_email: input.customerEmail?.trim() || null,
        customer_phone: input.customerPhone,
        authenticated_user_id: input.authenticatedUserId || null,
        start_time: input.startTime,
        end_time: overallEnd,
        deposit_amount: chargeAmount,
        status: "pending",
        payment_method: "mp",
        payment_amount: chargeAmount,
        ip_address: ip,
        intent_type: items.length === 1 ? "single" : "cart",
        payload: {
          kind: items.length === 1 ? "single" : "cart",
          items: timedItems,
          service_amount: serviceAmount,
        },
        expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      })
      .select("id")
      .single();

    if (intentError || !intent) return { success: false, error: intentError?.message || "No se pudo crear la reserva pendiente" };

    const title = items.length === 1 ? items[0].name : `${items.length} servicios`;
    const pref = await createMpPreferenceForIntent({
      admin,
      shopId: input.shopId,
      shopSlug: input.shopSlug,
      intentId: intent.id,
      title,
      unitPrice: chargeAmount,
      isDeposit,
      customerEmail: input.customerEmail,
      metadata: {
        type: "booking_intent",
        intent_type: items.length === 1 ? "single" : "cart",
      },
    });
    if (!pref.success) {
      await admin.from("pending_bookings").delete().eq("id", intent.id);
      return { success: false, error: pref.error };
    }

    await admin.from("pending_bookings").update({ mp_preference_id: pref.data.preferenceId }).eq("id", intent.id);

    return {
      success: true,
      data: {
        intentId: intent.id,
        initPoint: pref.data.initPoint,
        preferenceId: pref.data.preferenceId,
        chargedAmount: chargeAmount,
        isDeposit,
      },
    };
  } catch (e) {
    console.error("[createMpServiceBookingIntent] error:", e);
    return { success: false, error: e instanceof Error ? e.message : "Error al iniciar el pago" };
  }
}

// (helper removed - inline checks used above)

export async function createMpComboBookingIntent(
  input: CreateMpComboIntentInput
): Promise<ActionResult<CreateMpIntentOutput>> {
  try {
    const headersList = await headers();
    const ip = headersList.get("x-forwarded-for")?.split(",")[0]?.trim() || headersList.get("x-real-ip") || "unknown";
    const ipKey = `completed-booking:${ip}:${input.shopId}`;
    if (completedBookingCache.has(ipKey) && !input.authenticatedUserId) {
      return { success: false, error: "login_required" };
    }

    const admin = await createAdminClient();
    const startDate = new Date(input.startTime);
    if (Number.isNaN(startDate.getTime())) return { success: false, error: "Horario invalido" };
    if (input.customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.customerEmail)) return { success: false, error: "Email invalido" };
    const cleanPhone = input.customerPhone.replace(/\D/g, "");
    if (cleanPhone.length < 7 || cleanPhone.length > 15) return { success: false, error: "Telefono invalido" };
    const customerName = input.customerName.trim();
    if (customerName.length < 2 || customerName.length > 100) return { success: false, error: "Nombre invalido" };

    const combo = await resolveComboFromDb(admin, input.shopId, input.comboId, input.services.map((s) => s.id));
    if (!combo) return { success: false, error: "El combo no esta disponible" };

    const totalDuration = combo.services.reduce((sum, s) => sum + (s.duration_minutes || 0), 0);
    if (totalDuration <= 0) return { success: false, error: "Duracion invalida" };
    const overallEnd = new Date(startDate.getTime() + totalDuration * 60000).toISOString();

    const bookingDate = getArgentinaDateKey(input.startTime);
    const todayAr = getArgentinaDateString();
    if (bookingDate < todayAr) return { success: false, error: "No se puede reservar en una fecha pasada" };
    if (bookingDate === todayAr) {
      const nowMinutes = getArgentinaMinutesSinceMidnight(new Date());
      const bookingMinutes = getArgentinaMinutesSinceMidnight(input.startTime);
      if (bookingMinutes < nowMinutes) return { success: false, error: "No se puede reservar en un horario pasado" };
    }

    const dayIndex = getWeekdayFromDateString(bookingDate);
    const startMinutes = getArgentinaMinutesSinceMidnight(input.startTime);
    const endMinutes = getArgentinaMinutesSinceMidnight(overallEnd);
    const { data: shopHoursRow } = await admin.from("shops").select("business_hours").eq("id", input.shopId).maybeSingle();
    const businessHours = shopHoursRow?.business_hours;

    let resolvedStaffId = input.staffId || null;
    if (resolvedStaffId) {
      const { data: staffServiceRows } = await admin.from("staff_services").select("service_id").eq("staff_id", resolvedStaffId);
      if (staffServiceRows && staffServiceRows.length > 0) {
        const assigned = combo.services.every((svc) => staffServiceRows.some((r) => r.service_id === svc.id));
        if (!assigned) return { success: false, error: "El profesional no realiza uno de los servicios del combo" };
      }
    }

    const resolveBlockSchedule = async (staffId: string | null) => {
      if (staffId) {
        const { data: staffSchedules } = await admin.from("staff_schedules").select("day_of_week, is_active, start_time, end_time, break_start, break_end").eq("staff_id", staffId);
        const staffSchedule = (staffSchedules || []).find((s) => s.day_of_week === dayIndex) ?? null;
        if (staffSchedule) {
          if (!staffSchedule.is_active) return { ok: false as const, error: "El profesional no trabaja este dia" };
          const cfg = { open: true, start: staffSchedule.start_time.slice(0, 5), end: staffSchedule.end_time.slice(0, 5), break_start: staffSchedule.break_start?.slice(0, 5) ?? null, break_end: staffSchedule.break_end?.slice(0, 5) ?? null };
          const shopConfig = await resolveShopDayConfig(admin, input.shopId, dayIndex, businessHours);
          if (shopConfig.open) {
            cfg.start = minutesToHHmm(Math.max(hhmmToMinutes(cfg.start), hhmmToMinutes(shopConfig.start)));
            cfg.end = minutesToHHmm(Math.min(hhmmToMinutes(cfg.end), hhmmToMinutes(shopConfig.end)));
          }
          return { ok: true as const, cfg };
        } else if ((staffSchedules || []).length > 0) {
          return { ok: false as const, error: "El profesional no trabaja este dia" };
        }
      }
      return { ok: true as const, cfg: await resolveShopDayConfig(admin, input.shopId, dayIndex, businessHours) };
    };

    let effectiveDayConfig: { open: boolean; start: string; end: string; break_start?: string | null; break_end?: string | null };
    if (resolvedStaffId) {
      const sched = await resolveBlockSchedule(resolvedStaffId);
      if (!sched.ok) return { success: false, error: sched.error };
      effectiveDayConfig = sched.cfg;
    } else {
      effectiveDayConfig = await resolveShopDayConfig(admin, input.shopId, dayIndex, businessHours);
    }

    const overrideResult = await fetchPublicShopDateOverrides(input.shopId, bookingDate, bookingDate);
    const applyOverrides = (cfg: typeof effectiveDayConfig, staffId: string | null) => {
      const out = { ...cfg };
      if (overrideResult.success && overrideResult.data) {
        const shopOverride = overrideResult.data.find((o) => o.staff_id === null);
        if (shopOverride) {
          if (shopOverride.is_closed) return { closed: true as const, error: "El local esta cerrado este dia" };
          if (shopOverride.start_time && shopOverride.end_time) {
            out.start = minutesToHHmm(Math.max(hhmmToMinutes(out.start), hhmmToMinutes(shopOverride.start_time)));
            out.end = minutesToHHmm(Math.min(hhmmToMinutes(out.end), hhmmToMinutes(shopOverride.end_time)));
          }
          if (shopOverride.break_start && shopOverride.break_end) {
            const bs = hhmmToMinutes(shopOverride.break_start), be = hhmmToMinutes(shopOverride.break_end);
            const st = hhmmToMinutes(out.start), en = hhmmToMinutes(out.end);
            if (st < bs && bs < be && be < en) { out.break_start = shopOverride.break_start; out.break_end = shopOverride.break_end; }
          }
        }
        if (staffId) {
          const staffOverride = overrideResult.data.find((o) => o.staff_id === staffId);
          if (staffOverride) {
            if (staffOverride.is_closed) return { closed: true as const, error: "El profesional no trabaja este dia" };
            if (staffOverride.start_time && staffOverride.end_time) {
              out.start = minutesToHHmm(Math.max(hhmmToMinutes(out.start), hhmmToMinutes(staffOverride.start_time)));
              out.end = minutesToHHmm(Math.min(hhmmToMinutes(out.end), hhmmToMinutes(staffOverride.end_time)));
            }
            if (staffOverride.break_start && staffOverride.break_end) {
              const bs = hhmmToMinutes(staffOverride.break_start), be = hhmmToMinutes(staffOverride.break_end);
              const st = hhmmToMinutes(out.start), en = hhmmToMinutes(out.end);
              if (st < bs && bs < be && be < en) { out.break_start = staffOverride.break_start; out.break_end = staffOverride.break_end; }
            }
          }
        }
      }
      return { closed: false as const, cfg: out };
    };

    const applied = applyOverrides(effectiveDayConfig, resolvedStaffId);
    if (applied.closed) return { success: false, error: applied.error };
    effectiveDayConfig = applied.cfg;

    const validateBlockAgainstConfig = (cfg: { open: boolean; start: string; end: string; break_start?: string | null; break_end?: string | null }) => {
      if (!cfg.open) return false;
      const o = hhmmToMinutes(cfg.start), c = hhmmToMinutes(cfg.end);
      if (o >= c || startMinutes < o || endMinutes > c) return false;
      if (cfg.break_start && cfg.break_end) {
        const bs = hhmmToMinutes(cfg.break_start), be = hhmmToMinutes(cfg.break_end);
        if (startMinutes < be && endMinutes > bs) return false;
      }
      return true;
    };

    if (!resolvedStaffId) {
      // Auto-assign staff for combo block
      const { data: allStaff } = await admin.from("shop_memberships").select("user_id").eq("shop_id", input.shopId).eq("is_active", true).in("role", ["owner", "staff"]);
      const staffIds = (allStaff || []).map((m) => m.user_id);
      const { data: allStaffServices } = await admin.from("staff_services").select("staff_id, service_id").in("staff_id", staffIds);
      const servicesByStaff = new Map<string, Set<string>>();
      for (const row of allStaffServices || []) {
        if (!servicesByStaff.has(row.staff_id)) servicesByStaff.set(row.staff_id, new Set());
        servicesByStaff.get(row.staff_id)!.add(row.service_id);
      }
      const [{ data: conflictingAppts }, { data: pendingConflicts }, { data: daySchedules }] = await Promise.all([
        admin.from("appointments").select("staff_id, status, created_at").eq("shop_id", input.shopId).lt("start_time", overallEnd).gt("end_time", input.startTime).not("status", "eq", "cancelled").not("staff_id", "is", null),
        admin.from("pending_bookings").select("staff_id").eq("shop_id", input.shopId).eq("status", "pending").gt("expires_at", new Date().toISOString()).lt("start_time", overallEnd).gt("end_time", input.startTime).not("staff_id", "is", null),
        admin.from("staff_schedules").select("staff_id, day_of_week, is_active, start_time, end_time, break_start, break_end").in("staff_id", staffIds).limit(1000),
      ]);
      const busyStaffIds = new Set<string>();
      for (const apt of conflictingAppts || []) if (apt.staff_id && shouldBlockSlot(apt.status, apt.created_at)) busyStaffIds.add(apt.staff_id);
      for (const pb of pendingConflicts || []) if (pb.staff_id) busyStaffIds.add(pb.staff_id);
      const scheduleMap = new Map((daySchedules || []).filter((s) => s.day_of_week === dayIndex).map((s) => [s.staff_id, s]));
      const staffConHorario = new Set((daySchedules || []).map((s) => s.staff_id));

      for (const sid of staffIds) {
        if (busyStaffIds.has(sid)) continue;
        const assignedServices = servicesByStaff.get(sid);
        if (assignedServices && assignedServices.size > 0) {
          if (!combo.services.every((svc) => assignedServices.has(svc.id))) continue;
        }
        const sched = scheduleMap.get(sid);
        if (!sched && staffConHorario.has(sid)) continue;
        const baseSched = await resolveBlockSchedule(sid);
        if (!baseSched.ok) continue;
        const ov = applyOverrides(baseSched.cfg, sid);
        if (ov.closed) continue;
        if (!validateBlockAgainstConfig(ov.cfg)) continue;
        resolvedStaffId = sid;
        effectiveDayConfig = ov.cfg;
        break;
      }
      if (!resolvedStaffId) return { success: false, error: "No hay profesionales disponibles para este turno" };
    } else {
      if (!validateBlockAgainstConfig(effectiveDayConfig)) {
        return { success: false, error: "El horario seleccionado esta fuera del horario de atencion" };
      }
    }

    // Final conflict checks (including null-staff blocks)
    const [{ data: conflicts }, { data: pendingConflicts }] = await Promise.all([
      admin.from("appointments").select("id, staff_id, status, created_at").eq("shop_id", input.shopId)
        .or(`staff_id.eq.${resolvedStaffId},staff_id.is.null`)
        .lt("start_time", overallEnd).gt("end_time", input.startTime).not("status", "eq", "cancelled"),
      admin.from("pending_bookings").select("id, staff_id").eq("shop_id", input.shopId)
        .or(`staff_id.eq.${resolvedStaffId},staff_id.is.null`).eq("status", "pending")
        .gt("expires_at", new Date().toISOString()).lt("start_time", overallEnd).gt("end_time", input.startTime),
    ]);
    const blockingApts = (conflicts || []).filter((apt) => shouldBlockSlot(apt.status as string | null | undefined, apt.created_at as string | null | undefined));
    const hasOwnStaffConflict = blockingApts.some((apt: any) => apt.staff_id === resolvedStaffId);
    const hasNullStaffConflict = blockingApts.some((apt: any) => !apt.staff_id) || (pendingConflicts || []).some((pb: any) => !pb.staff_id);
    const hasOwnPendingConflict = (pendingConflicts || []).some((pb: any) => pb.staff_id === resolvedStaffId);
    if (hasOwnStaffConflict || hasOwnPendingConflict || hasNullStaffConflict) return { success: false, error: "slot_taken" };

    // Pricing (combo price from DB)
    const serviceAmount = Math.max(0, Number(combo.price) || 0);
    if (serviceAmount <= 0) return { success: false, error: "No hay nada para cobrar" };
    const { data: shopPolicy } = await admin.from("shops").select("booking_deposit_enabled, booking_deposit_amount").eq("id", input.shopId).maybeSingle();
    const depositEnabled = shopPolicy?.booking_deposit_enabled !== false;
    const configuredDeposit = Math.max(0, Number(shopPolicy?.booking_deposit_amount ?? 0));
    const chargeAmount = depositEnabled ? Math.max(1, Math.min(serviceAmount, configuredDeposit > 0 ? configuredDeposit : serviceAmount)) : Math.max(1, serviceAmount);
    const isDeposit = depositEnabled && chargeAmount < serviceAmount;

    const { data: intent, error: intentError } = await admin.from("pending_bookings").insert({
      shop_id: input.shopId,
      service_id: combo.services[0].id,
      staff_id: resolvedStaffId,
      customer_name: customerName,
      customer_email: input.customerEmail?.trim() || null,
      customer_phone: input.customerPhone,
      authenticated_user_id: input.authenticatedUserId || null,
      start_time: input.startTime,
      end_time: overallEnd,
      deposit_amount: chargeAmount,
      status: "pending",
      payment_method: "mp",
      payment_amount: chargeAmount,
      ip_address: ip,
      intent_type: "combo",
      payload: {
        kind: "combo",
        comboId: combo.name ? input.comboId : input.comboId, // keep id
        combo_id: input.comboId,
        comboIdResolved: input.comboId,
        serviceIds: combo.services.map((s) => s.id),
        service_amount: serviceAmount,
        service_deposit: chargeAmount,
      },
      expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    }).select("id").single();
    if (intentError || !intent) return { success: false, error: intentError?.message || "No se pudo crear la reserva pendiente" };

    // Normalize payload comboId key for webhook (it expects comboId)
    await admin.from("pending_bookings").update({ payload: { kind: "combo", comboId: input.comboId, serviceIds: combo.services.map((s) => s.id), service_amount: serviceAmount, service_deposit: chargeAmount } }).eq("id", intent.id);

    const pref = await createMpPreferenceForIntent({
      admin,
      shopId: input.shopId,
      shopSlug: input.shopSlug,
      intentId: intent.id,
      title: combo.name || "Combo",
      unitPrice: chargeAmount,
      isDeposit,
      customerEmail: input.customerEmail,
      metadata: { type: "booking_intent", intent_type: "combo" },
    });
    if (!pref.success) {
      await admin.from("pending_bookings").delete().eq("id", intent.id);
      return { success: false, error: pref.error };
    }
    await admin.from("pending_bookings").update({ mp_preference_id: pref.data.preferenceId }).eq("id", intent.id);

    return { success: true, data: { intentId: intent.id, initPoint: pref.data.initPoint, preferenceId: pref.data.preferenceId, chargedAmount: chargeAmount, isDeposit } };
  } catch (e) {
    console.error("[createMpComboBookingIntent] error:", e);
    return { success: false, error: e instanceof Error ? e.message : "Error al iniciar el pago" };
  }
}
export async function createMpCombinedBookingIntent(
  input: CreateMpCombinedIntentInput
): Promise<ActionResult<CreateMpCombinedIntentOutput>> {
  try {
    const headersList = await headers();
    const ip = headersList.get("x-forwarded-for")?.split(",")[0]?.trim() || headersList.get("x-real-ip") || "unknown";
    const ipKey = `completed-booking:${ip}:${input.shopId}`;
    if (completedBookingCache.has(ipKey) && !input.authenticatedUserId) {
      return { success: false, error: "login_required" };
    }

    const admin = await createAdminClient();
    const startDate = new Date(input.startTime);
    if (Number.isNaN(startDate.getTime())) return { success: false, error: "Horario invalido" };
    if (input.customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.customerEmail)) return { success: false, error: "Email invalido" };
    const cleanPhone = input.customerPhone.replace(/\D/g, "");
    if (cleanPhone.length < 7 || cleanPhone.length > 15) return { success: false, error: "Telefono invalido" };
    const customerName = input.customerName.trim();
    if (customerName.length < 2 || customerName.length > 100) return { success: false, error: "Nombre invalido" };

    const storeItems = (input.storeItems || []).filter((i) => i.productId && Number.isInteger(i.quantity) && i.quantity > 0);
    if (storeItems.length === 0) return { success: false, error: "No seleccionaste productos" };

    // Validate store stock and compute product totals (no decrement)
    const productIds = [...new Set(storeItems.map((i) => i.productId))];
    const { data: products, error: productsError } = await admin
      .from("stock")
      .select("id, nombre_producto, price, quantity")
      .eq("shop_id", input.shopId)
      .eq("for_sale", true)
      .eq("visible", true)
      .in("id", productIds);
    if (productsError) return { success: false, error: productsError.message };
    const productById = new Map((products || []).map((p) => [p.id, p]));
    const lineItems: Array<{ id: string; title: string; description: string; quantity: number; unit_price: number; currency_id: "ARS"; productId: string; name: string }> = [];
    for (const item of storeItems) {
      const product = productById.get(item.productId);
      if (!product) return { success: false, error: "Producto no disponible" };
      const stockQuantity = Number(product.quantity ?? 0);
      if (stockQuantity < item.quantity) return { success: false, error: `No hay suficiente stock de "${product.nombre_producto}"` };
      const unitPrice = Number(product.price) || 0;
      lineItems.push({ id: product.id, title: product.nombre_producto, description: product.nombre_producto, quantity: item.quantity, unit_price: unitPrice, currency_id: "ARS", productId: product.id, name: product.nombre_producto });
    }
    const productsAmount = lineItems.reduce((sum, li) => sum + li.unit_price * li.quantity, 0);
    if (productsAmount <= 0) return { success: false, error: "El total del pedido es invalido" };

    // Resolve service part and compute service amount (from DB)
    let resolvedStaffId = input.staffId || null;
    let serviceTitle = "Servicio";
    let serviceAmount = 0;
    let servicePayload: any = null;
    let overallEnd = "";
    const bookingStart = input.startTime;

    const bookingDate = getArgentinaDateKey(input.startTime);
    const todayAr = getArgentinaDateString();
    if (bookingDate < todayAr) return { success: false, error: "No se puede reservar en una fecha pasada" };
    if (bookingDate === todayAr) {
      const nowMinutes = getArgentinaMinutesSinceMidnight(new Date());
      const bookingMinutes = getArgentinaMinutesSinceMidnight(input.startTime);
      if (bookingMinutes < nowMinutes) return { success: false, error: "No se puede reservar en un horario pasado" };
    }

    const dayIndex = getWeekdayFromDateString(bookingDate);
    const { data: shopHoursRow } = await admin.from("shops").select("business_hours, booking_deposit_enabled, booking_deposit_amount").eq("id", input.shopId).maybeSingle();
    const businessHours = shopHoursRow?.business_hours;
    const depositEnabled = shopHoursRow?.booking_deposit_enabled !== false;
    const configuredDeposit = Math.max(0, Number(shopHoursRow?.booking_deposit_amount ?? 0));

    const resolveBlockSchedule = async (staffId: string | null) => {
      if (staffId) {
        const { data: staffSchedules } = await admin.from("staff_schedules").select("day_of_week, is_active, start_time, end_time, break_start, break_end").eq("staff_id", staffId);
        const staffSchedule = (staffSchedules || []).find((s) => s.day_of_week === dayIndex) ?? null;
        if (staffSchedule) {
          if (!staffSchedule.is_active) return { ok: false as const, error: "El profesional no trabaja este dia" };
          const cfg = { open: true, start: staffSchedule.start_time.slice(0, 5), end: staffSchedule.end_time.slice(0, 5), break_start: staffSchedule.break_start?.slice(0, 5) ?? null, break_end: staffSchedule.break_end?.slice(0, 5) ?? null };
          const shopConfig = await resolveShopDayConfig(admin, input.shopId, dayIndex, businessHours);
          if (shopConfig.open) {
            cfg.start = minutesToHHmm(Math.max(hhmmToMinutes(cfg.start), hhmmToMinutes(shopConfig.start)));
            cfg.end = minutesToHHmm(Math.min(hhmmToMinutes(cfg.end), hhmmToMinutes(shopConfig.end)));
          }
          return { ok: true as const, cfg };
        } else if ((staffSchedules || []).length > 0) {
          return { ok: false as const, error: "El profesional no trabaja este dia" };
        }
      }
      return { ok: true as const, cfg: await resolveShopDayConfig(admin, input.shopId, dayIndex, businessHours) };
    };

    if (input.combo) {
      const combo = await resolveComboFromDb(admin, input.shopId, input.combo.comboId, input.combo.services.map((s) => s.id));
      if (!combo) return { success: false, error: "El combo no esta disponible" };
      const totalDuration = combo.services.reduce((sum, s) => sum + (s.duration_minutes || 0), 0);
      if (totalDuration <= 0) return { success: false, error: "Duracion invalida" };
      overallEnd = new Date(startDate.getTime() + totalDuration * 60000).toISOString();
      serviceTitle = combo.name || "Combo";
      serviceAmount = Math.max(0, Number(combo.price) || 0);
      if (serviceAmount <= 0) return { success: false, error: "No hay nada para cobrar" };
      servicePayload = { kind: "combo", comboId: input.combo.comboId, serviceIds: combo.services.map((s) => s.id) };
    } else if (input.cartServices && input.cartServices.length > 0) {
      const serviceIds = input.cartServices.map((s) => s.id);
      const { data: dbServices } = await admin.from("services").select("id, name, duration_minutes, price, hide_price, shop_id").in("id", serviceIds);
      const byId = new Map((dbServices || []).map((s) => [s.id, s]));
      const items: Array<{ serviceId: string; name: string; durationMinutes: number; price: number; startTime: string; endTime: string }> = [];
      let cursor = startDate.getTime();
      for (const s of input.cartServices) {
        const db = byId.get(s.id);
        if (!db || db.shop_id !== input.shopId) return { success: false, error: "Servicio no disponible" };
        const dur = Number(db.duration_minutes) || 0;
        if (dur <= 0) return { success: false, error: "Duracion invalida" };
        const st = new Date(cursor).toISOString();
        cursor += dur * 60000;
        const en = new Date(cursor).toISOString();
        items.push({ serviceId: db.id, name: db.name, durationMinutes: dur, price: Number(db.price) || 0, startTime: st, endTime: en });
      }
      // Combined checkout in current flow excludes hide_price services from paid amount; if hide_price appears, this path is not used by client (client handles separately)
      overallEnd = new Date(cursor).toISOString();
      serviceAmount = items.reduce((sum, it) => sum + it.price, 0);
      if (serviceAmount <= 0) return { success: false, error: "No hay nada para cobrar" };
      serviceTitle = items.length === 1 ? items[0].name : `${items.length} servicios`;
      servicePayload = { kind: "cart", items };
    } else {
      return { success: false, error: "No seleccionaste servicios ni combo" };
    }

    const startMinutes = getArgentinaMinutesSinceMidnight(bookingStart);
    const endMinutes = getArgentinaMinutesSinceMidnight(overallEnd);

    const overrideResult = await fetchPublicShopDateOverrides(input.shopId, bookingDate, bookingDate);
    const applyOverrides = (cfg: { open: boolean; start: string; end: string; break_start?: string | null; break_end?: string | null }, staffId: string | null) => {
      const out = { ...cfg };
      if (overrideResult.success && overrideResult.data) {
        const shopOverride = overrideResult.data.find((o) => o.staff_id === null);
        if (shopOverride) {
          if (shopOverride.is_closed) return { closed: true as const, error: "El local esta cerrado este dia" };
          if (shopOverride.start_time && shopOverride.end_time) {
            out.start = minutesToHHmm(Math.max(hhmmToMinutes(out.start), hhmmToMinutes(shopOverride.start_time)));
            out.end = minutesToHHmm(Math.min(hhmmToMinutes(out.end), hhmmToMinutes(shopOverride.end_time)));
          }
          if (shopOverride.break_start && shopOverride.break_end) {
            const bs = hhmmToMinutes(shopOverride.break_start), be = hhmmToMinutes(shopOverride.break_end);
            const st = hhmmToMinutes(out.start), en = hhmmToMinutes(out.end);
            if (st < bs && bs < be && be < en) { out.break_start = shopOverride.break_start; out.break_end = shopOverride.break_end; }
          }
        }
        if (staffId) {
          const staffOverride = overrideResult.data.find((o) => o.staff_id === staffId);
          if (staffOverride) {
            if (staffOverride.is_closed) return { closed: true as const, error: "El profesional no trabaja este dia" };
            if (staffOverride.start_time && staffOverride.end_time) {
              out.start = minutesToHHmm(Math.max(hhmmToMinutes(out.start), hhmmToMinutes(staffOverride.start_time)));
              out.end = minutesToHHmm(Math.min(hhmmToMinutes(out.end), hhmmToMinutes(staffOverride.end_time)));
            }
            if (staffOverride.break_start && staffOverride.break_end) {
              const bs = hhmmToMinutes(staffOverride.break_start), be = hhmmToMinutes(staffOverride.break_end);
              const st = hhmmToMinutes(out.start), en = hhmmToMinutes(out.end);
              if (st < bs && bs < be && be < en) { out.break_start = staffOverride.break_start; out.break_end = staffOverride.break_end; }
            }
          }
        }
      }
      return { closed: false as const, cfg: out };
    };

    const validateBlockAgainstConfig = (cfg: { open: boolean; start: string; end: string; break_start?: string | null; break_end?: string | null }) => {
      if (!cfg.open) return false;
      const o = hhmmToMinutes(cfg.start), c = hhmmToMinutes(cfg.end);
      if (o >= c || startMinutes < o || endMinutes > c) return false;
      if (cfg.break_start && cfg.break_end) {
        const bs = hhmmToMinutes(cfg.break_start), be = hhmmToMinutes(cfg.break_end);
        if (startMinutes < be && endMinutes > bs) return false;
      }
      return true;
    };

    let effectiveDayConfig: { open: boolean; start: string; end: string; break_start?: string | null; break_end?: string | null };
    if (resolvedStaffId) {
      const sched = await resolveBlockSchedule(resolvedStaffId);
      if (!sched.ok) return { success: false, error: sched.error };
      const ov = applyOverrides(sched.cfg, resolvedStaffId);
      if (ov.closed) return { success: false, error: ov.error };
      effectiveDayConfig = ov.cfg;
      if (!validateBlockAgainstConfig(effectiveDayConfig)) return { success: false, error: "El horario seleccionado esta fuera del horario de atencion" };
    } else {
      effectiveDayConfig = await resolveShopDayConfig(admin, input.shopId, dayIndex, businessHours);
      const ov = applyOverrides(effectiveDayConfig, null);
      if (ov.closed) return { success: false, error: ov.error };
      effectiveDayConfig = ov.cfg;
      // Auto-assign staff
      const { data: allStaff } = await admin.from("shop_memberships").select("user_id").eq("shop_id", input.shopId).eq("is_active", true).in("role", ["owner", "staff"]);
      const staffIds = (allStaff || []).map((m) => m.user_id);
      const { data: allStaffServices } = await admin.from("staff_services").select("staff_id, service_id").in("staff_id", staffIds);
      const servicesByStaff = new Map<string, Set<string>>();
      for (const row of allStaffServices || []) {
        if (!servicesByStaff.has(row.staff_id)) servicesByStaff.set(row.staff_id, new Set());
        servicesByStaff.get(row.staff_id)!.add(row.service_id);
      }
      const neededServiceIds = servicePayload.kind === "combo" ? servicePayload.serviceIds : (servicePayload.items || []).map((it: any) => it.serviceId);
      const [{ data: conflictingAppts }, { data: pendingConflicts }, { data: daySchedules }] = await Promise.all([
        admin.from("appointments").select("staff_id, status, created_at").eq("shop_id", input.shopId).lt("start_time", overallEnd).gt("end_time", bookingStart).not("status", "eq", "cancelled").not("staff_id", "is", null),
        admin.from("pending_bookings").select("staff_id").eq("shop_id", input.shopId).eq("status", "pending").gt("expires_at", new Date().toISOString()).lt("start_time", overallEnd).gt("end_time", bookingStart).not("staff_id", "is", null),
        admin.from("staff_schedules").select("staff_id, day_of_week, is_active, start_time, end_time, break_start, break_end").in("staff_id", staffIds).limit(1000),
      ]);
      const busyStaffIds = new Set<string>();
      for (const apt of conflictingAppts || []) if (apt.staff_id && shouldBlockSlot(apt.status, apt.created_at)) busyStaffIds.add(apt.staff_id);
      for (const pb of pendingConflicts || []) if (pb.staff_id) busyStaffIds.add(pb.staff_id);
      const scheduleMap = new Map((daySchedules || []).filter((s) => s.day_of_week === dayIndex).map((s) => [s.staff_id, s]));
      const staffConHorario = new Set((daySchedules || []).map((s) => s.staff_id));

      for (const sid of staffIds) {
        if (busyStaffIds.has(sid)) continue;
        const assignedServices = servicesByStaff.get(sid);
        if (assignedServices && assignedServices.size > 0) {
          if (!neededServiceIds.every((id: string) => assignedServices.has(id))) continue;
        }
        const sched = scheduleMap.get(sid);
        if (!sched && staffConHorario.has(sid)) continue;
        const baseSched = await resolveBlockSchedule(sid);
        if (!baseSched.ok) continue;
        const ov2 = applyOverrides(baseSched.cfg, sid);
        if (ov2.closed) continue;
        if (!validateBlockAgainstConfig(ov2.cfg)) continue;
        resolvedStaffId = sid;
        effectiveDayConfig = ov2.cfg;
        break;
      }
      if (!resolvedStaffId) return { success: false, error: "No hay profesionales disponibles para este turno" };
    }

    // Conflict checks (including null-staff blocks)
    const [{ data: conflicts }, { data: pendingConflicts }] = await Promise.all([
      admin.from("appointments").select("id, staff_id, status, created_at").eq("shop_id", input.shopId)
        .or(`staff_id.eq.${resolvedStaffId},staff_id.is.null`)
        .lt("start_time", overallEnd).gt("end_time", bookingStart).not("status", "eq", "cancelled"),
      admin.from("pending_bookings").select("id, staff_id").eq("shop_id", input.shopId)
        .or(`staff_id.eq.${resolvedStaffId},staff_id.is.null`).eq("status", "pending")
        .gt("expires_at", new Date().toISOString()).lt("start_time", overallEnd).gt("end_time", bookingStart),
    ]);
    const blockingApts = (conflicts || []).filter((apt) => shouldBlockSlot(apt.status as string | null | undefined, apt.created_at as string | null | undefined));
    const hasOwnStaffConflict = blockingApts.some((apt: any) => apt.staff_id === resolvedStaffId);
    const hasNullStaffConflict = blockingApts.some((apt: any) => !apt.staff_id) || (pendingConflicts || []).some((pb: any) => !pb.staff_id);
    const hasOwnPendingConflict = (pendingConflicts || []).some((pb: any) => pb.staff_id === resolvedStaffId);
    if (hasOwnStaffConflict || hasOwnPendingConflict || hasNullStaffConflict) return { success: false, error: "slot_taken" };

    const depositCharge = depositEnabled
      ? Math.max(1, Math.min(serviceAmount, configuredDeposit > 0 ? configuredDeposit : serviceAmount))
      : Math.max(1, serviceAmount);
    const isDeposit = depositEnabled && depositCharge < serviceAmount;
    const chargedAmount = depositCharge + productsAmount;
    const totalAmount = serviceAmount + productsAmount;

    const primaryServiceId = servicePayload.kind === "combo" ? servicePayload.serviceIds[0] : servicePayload.items[0].serviceId;

    const { data: intent, error: intentError } = await admin.from("pending_bookings").insert({
      shop_id: input.shopId,
      service_id: primaryServiceId,
      staff_id: resolvedStaffId,
      customer_name: customerName,
      customer_email: input.customerEmail?.trim() || null,
      customer_phone: input.customerPhone,
      authenticated_user_id: input.authenticatedUserId || null,
      start_time: bookingStart,
      end_time: overallEnd,
      deposit_amount: chargedAmount, // total charged now (service deposit portion + products)
      status: "pending",
      payment_method: "mp",
      payment_amount: chargedAmount,
      ip_address: ip,
      intent_type: "combined",
      payload: {
        kind: "combined",
        service: servicePayload,
        store_items: storeItems.map((i) => ({ productId: i.productId, quantity: i.quantity })),
        service_amount: serviceAmount,
        products_amount: productsAmount,
        total_amount: totalAmount,
        service_deposit: depositCharge,
        is_deposit: isDeposit,
      },
      expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    }).select("id").single();
    if (intentError || !intent) return { success: false, error: intentError?.message || "No se pudo crear la reserva pendiente" };

    const prefItems = [
      {
        id: intent.id,
        title: isDeposit ? `Seï¿½a - ${serviceTitle}` : serviceTitle,
        description: `${isDeposit ? "Seï¿½a" : "Turno"} - ${serviceTitle}`,
        quantity: 1,
        unit_price: depositCharge,
        currency_id: "ARS" as const,
      },
      ...lineItems.map((li) => ({ id: li.productId, title: li.name, description: li.name, quantity: li.quantity, unit_price: li.unit_price, currency_id: "ARS" as const })),
    ];

    const pref = await createMpPreferenceForIntent({
      admin,
      shopId: input.shopId,
      shopSlug: input.shopSlug,
      intentId: intent.id,
      title: serviceTitle,
      unitPrice: chargedAmount,
      isDeposit,
      customerEmail: input.customerEmail,
      items: prefItems,
      metadata: { type: "booking_intent", intent_type: "combined" },
    });
    if (!pref.success) {
      await admin.from("pending_bookings").delete().eq("id", intent.id);
      return { success: false, error: pref.error };
    }
    await admin.from("pending_bookings").update({ mp_preference_id: pref.data.preferenceId }).eq("id", intent.id);

    return {
      success: true,
      data: {
        intentId: intent.id,
        serviceAmount,
        productsAmount,
        totalAmount,
        chargedAmount,
        isDeposit,
        initPoint: pref.data.initPoint,
        preferenceId: pref.data.preferenceId,
      },
    };
  } catch (e) {
    console.error("[createMpCombinedBookingIntent] error:", e);
    return { success: false, error: e instanceof Error ? e.message : "Error al iniciar el pago" };
  }
}
