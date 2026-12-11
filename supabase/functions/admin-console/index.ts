import { HttpError, cleanString } from "../_shared/core.ts";
import {
  assertAllowedOrigin,
  jsonResponse,
  optionsResponse,
  publicErrorResponse,
  readJson,
  safeLog,
} from "../_shared/http.ts";
import { paymentKeyEnvironmentOrNull, shippablePaymentEnvironments } from "../_shared/payments.ts";
import { enforceRateLimit } from "../_shared/security.ts";
import { rpc, serviceSelect, sessionUser } from "../_shared/supabase.ts";

type Role = "customer" | "cs_manager" | "inventory_manager" | "payments_manager" | "store_manager" | "owner_admin";
type AnyRow = Record<string, unknown>;

const ADMIN_ROLES = new Set<Role>(["cs_manager", "inventory_manager", "payments_manager", "store_manager", "owner_admin"]);
const ORDER_ROLES = new Set<Role>(["cs_manager", "payments_manager", "store_manager", "owner_admin"]);
const ORDER_PII_ROLES = new Set<Role>(["cs_manager", "store_manager", "owner_admin"]);
const SHIPPING_ROLES = new Set<Role>(["cs_manager", "store_manager", "owner_admin"]);
const PRODUCT_ROLES = new Set<Role>(["inventory_manager", "store_manager", "owner_admin"]);
const PAYMENT_ROLES = new Set<Role>(["payments_manager", "owner_admin"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function rolesFor(userId: string): Promise<Role[]> {
  const params = new URLSearchParams({ select: "role", user_id: `eq.${userId}`, limit: "20" });
  const rows = await serviceSelect<Array<{ role?: Role }>>(`/rest/v1/user_roles?${params}`);
  return rows.map((row) => row.role).filter((role): role is Role => Boolean(role));
}

function hasAny(roles: Role[], allowed: Set<Role>): boolean {
  return roles.some((role) => allowed.has(role));
}

function requireAny(roles: Role[], allowed: Set<Role>, message = "관리자 권한이 필요합니다."): void {
  if (!hasAny(roles, allowed)) throw new HttpError(403, "ADMIN_ACCESS_DENIED", message);
}

function requireOwner(roles: Role[]): void {
  if (!roles.includes("owner_admin")) throw new HttpError(403, "OWNER_ACCESS_DENIED", "대표 관리자 권한이 필요합니다.");
}

function kstDayStartIso(now = new Date()): string {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const utcMs = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()) - 9 * 60 * 60 * 1000;
  return new Date(utcMs).toISOString();
}

async function dashboardView(roles: Role[]): Promise<AnyRow> {
  requireAny(roles, ADMIN_ROLES);
  const canOrders = hasAny(roles, ORDER_ROLES);
  const canShipping = hasAny(roles, SHIPPING_ROLES);
  const canProducts = hasAny(roles, PRODUCT_ROLES);
  const canPayments = hasAny(roles, PAYMENT_ROLES);

  const [orders, payments, refunds, variants] = await Promise.all([
    canOrders
      ? serviceSelect<AnyRow[]>(`/rest/v1/orders?select=id,order_no,status,payment_status,payment_environment,total_krw,created_at,updated_at&order=created_at.desc&limit=500`)
      : Promise.resolve([]),
    canPayments
      ? serviceSelect<AnyRow[]>(`/rest/v1/payments?select=order_id,status,approved_amount,canceled_amount,approved_at,canceled_at,last_reconcile_error,reconcile_attempts,orders(payment_environment)&order=created_at.desc&limit=500`)
      : Promise.resolve([]),
    canPayments
      ? serviceSelect<AnyRow[]>(`/rest/v1/payment_refunds?select=cancel_amount,refund_status,requested_at,completed_at,payments(orders(payment_environment))&order=requested_at.desc&limit=1000`)
      : Promise.resolve([]),
    canProducts
      ? serviceSelect<AnyRow[]>(`/rest/v1/product_variants?select=id,sku,stock_qty,low_stock_threshold,active,product_id&active=eq.true&limit=1200`)
      : Promise.resolve([]),
  ]);

  const metrics: AnyRow = {};
  // Real revenue/settlement is LIVE only. TEST and UNKNOWN (unclassified) rows never count.
  const embeddedEnvironment = (row: unknown): string =>
    String(((row || {}) as AnyRow).payment_environment || "UNKNOWN");
  if (canOrders) {
    metrics.testOrders = orders.filter((o) => o.payment_environment === "TEST").length;
    metrics.unclassifiedOrders = orders.filter((o) => embeddedEnvironment(o) === "UNKNOWN").length;
  }
  if (canPayments) {
    const start = new Date(kstDayStartIso()).getTime();
    const approvedToday = payments.filter((p) =>
      embeddedEnvironment(p.orders) === "LIVE"
      && Number(p.approved_amount || 0) > 0
      && new Date(String(p.approved_at || 0)).getTime() >= start
    );
    const completedRefundsToday = refunds.filter((r) =>
      embeddedEnvironment(((r.payments || {}) as AnyRow).orders) === "LIVE"
      && String(r.refund_status) === "completed"
      && new Date(String(r.completed_at || 0)).getTime() >= start
    );
    const grossTodayKrw = approvedToday.reduce((sum, p) => sum + Number(p.approved_amount || 0), 0);
    const refundsTodayKrw = completedRefundsToday.reduce((sum, r) => sum + Number(r.cancel_amount || 0), 0);
    metrics.paidTodayCount = approvedToday.length;
    metrics.grossTodayKrw = grossTodayKrw;
    metrics.refundsTodayKrw = refundsTodayKrw;
    metrics.netTodayKrw = grossTodayKrw - refundsTodayKrw;
    metrics.paymentAlerts = payments.filter((p) => cleanString(p.last_reconcile_error, 500) || Number(p.reconcile_attempts || 0) >= 5).length;
  }
  if (canShipping) {
    const shippable = new Set<string>(shippablePaymentEnvironments());
    metrics.pendingShipping = orders.filter((o) => ["paid", "shipping_ready", "shipped"].includes(String(o.status))
      && shippable.has(embeddedEnvironment(o))).length;
  }
  if (canProducts) {
    metrics.lowStock = variants.filter((v) => {
      const stock = Number(v.stock_qty || 0);
      const threshold = Number.isFinite(Number(v.low_stock_threshold)) ? Number(v.low_stock_threshold) : 5;
      return stock <= threshold;
    }).length;
    metrics.outOfStock = variants.filter((v) => Number(v.stock_qty || 0) <= 0).length;
  }
  return { metrics, recentOrders: canOrders ? orders.slice(0, 12) : [] };
}

async function ordersView(roles: Role[]): Promise<AnyRow> {
  requireAny(roles, ORDER_ROLES, "주문 정보를 조회할 권한이 없습니다.");
  const canPayments = hasAny(roles, PAYMENT_ROLES);
  const canOrderPii = hasAny(roles, ORDER_PII_ROLES);
  const safeOrderSelect = "id,order_no,status,payment_status,payment_method,payment_provider,payment_environment,subtotal_krw,shipping_krw,discount_krw,refund_amount,total_krw,created_at,updated_at";
  const fullOrderSelect = `${safeOrderSelect},profile_id,address_snapshot,shipping_carrier,tracking_number,shipped_at,delivered_at,order_items(product_name,variant_name,unit_price_krw,qty,line_total_krw)`;
  const orderParams = new URLSearchParams({
    select: canOrderPii ? fullOrderSelect : safeOrderSelect,
    order: "created_at.desc",
    limit: "250",
  });
  const orders = await serviceSelect<AnyRow[]>(`/rest/v1/orders?${orderParams}`);
  const orderIds = orders.map((order) => String(order.id || "")).filter((id) => UUID_PATTERN.test(id));
  // Use the same scoped RPCs as the paged view. A global time window can hide
  // a payment or let an older attempt replace the latest refund method.
  const [payments, noteEvents] = await Promise.all([
    orderIds.length
      ? rpc<AnyRow[]>("admin_order_latest_payments_v1", { p_order_ids: orderIds })
      : Promise.resolve([]),
    canOrderPii && orderIds.length
      ? rpc<AnyRow[]>("admin_order_notes_page_v1", { p_order_ids: orderIds, p_limit_per_order: 5 })
      : Promise.resolve([]),
  ]);
  const paymentMap = new Map(payments.map((payment) => {
    const safePayment = canPayments ? payment : {
      order_id: payment.order_id,
      method: payment.method,
      status: payment.status,
      requested_amount: payment.requested_amount,
      approved_amount: payment.approved_amount,
      canceled_amount: payment.canceled_amount,
      approved_at: payment.approved_at,
      canceled_at: payment.canceled_at,
    };
    return [String(payment.order_id), safePayment];
  }));
  const notes = new Map<string, AnyRow[]>();
  for (const event of noteEvents) {
    const id = String(event.order_id || "");
    if (!notes.has(id)) notes.set(id, []);
    if ((notes.get(id)?.length || 0) < 5) notes.get(id)?.push(event);
  }
  const cancelableStatuses = new Set(["payment_auth_started", "waiting_for_deposit", "paid", "partially_canceled"]);
  const keyEnvironment = paymentKeyEnvironmentOrNull();
  return {
    canPayments,
    canOrderPii,
    orders: orders.map((order) => ({
      ...order,
      piiRedacted: !canOrderPii,
      payment: paymentMap.get(String(order.id)) || null,
      notes: canOrderPii ? notes.get(String(order.id)) || [] : [],
      paymentEnvironment: String(order.payment_environment || "UNKNOWN"),
      canCancel: canPayments && cancelableStatuses.has(String(order.status))
        && Boolean(keyEnvironment) && order.payment_environment === keyEnvironment,
    })),
  };
}

async function auditView(roles: Role[]): Promise<AnyRow> {
  requireOwner(roles);
  const [audit, events, profiles] = await Promise.all([
    serviceSelect<AnyRow[]>(`/rest/v1/admin_audit_logs?select=id,actor_user_id,action,table_name,row_pk,old_data,new_data,created_at&order=created_at.desc&limit=200`),
    serviceSelect<AnyRow[]>(`/rest/v1/order_events?select=id,order_id,actor_user_id,event_type,from_status,to_status,payload_json,created_at&order=created_at.desc&limit=200`),
    serviceSelect<AnyRow[]>(`/rest/v1/profiles?select=id,email,auth_email,name,login_id&limit=500`),
  ]);
  const people = Object.fromEntries(profiles.map((p) => [String(p.id), {
    name: cleanString(p.name, 120),
    email: cleanString(p.email || p.auth_email, 254),
    loginId: cleanString(p.login_id, 80),
  }]));
  return { audit, orderEvents: events, people };
}

async function settingsView(roles: Role[]): Promise<AnyRow> {
  requireOwner(roles);
  const [store, commerce, policies] = await Promise.all([
    serviceSelect<AnyRow[]>(`/rest/v1/store_profile?select=*&order=updated_at.desc&limit=1`),
    serviceSelect<AnyRow[]>(`/rest/v1/commerce_settings?select=*&singleton=eq.true&limit=1`),
    serviceSelect<AnyRow[]>(`/rest/v1/policy_versions?select=id,slug,title,body_md,effective_at,active,created_at&order=created_at.desc&limit=80`),
  ]);
  return { store: store[0] || null, commerce: commerce[0] || null, policies };
}

async function staffView(roles: Role[]): Promise<AnyRow> {
  requireOwner(roles);
  const [profiles, roleRows] = await Promise.all([
    serviceSelect<AnyRow[]>(`/rest/v1/profiles?select=id,login_id,email,auth_email,name,phone,created_at&order=created_at.desc&limit=500`),
    serviceSelect<AnyRow[]>(`/rest/v1/user_roles?select=user_id,role&limit=2000`),
  ]);
  const byUser = new Map<string, string[]>();
  for (const row of roleRows) {
    const id = String(row.user_id || "");
    if (!byUser.has(id)) byUser.set(id, []);
    byUser.get(id)?.push(String(row.role || ""));
  }
  return {
    staff: profiles.map((profile) => ({ ...profile, roles: byUser.get(String(profile.id)) || [] })),
  };
}

async function handleGet(req: Request, roles: Role[]): Promise<Response> {
  const url = new URL(req.url);
  const view = cleanString(url.searchParams.get("view") || "dashboard", 40).toLowerCase();
  let payload: AnyRow;
  if (view === "dashboard") payload = await dashboardView(roles);
  else if (view === "orders") payload = await ordersView(roles);
  else if (view === "audit") payload = await auditView(roles);
  else if (view === "settings") payload = await settingsView(roles);
  else if (view === "staff") payload = await staffView(roles);
  else throw new HttpError(404, "VIEW_NOT_FOUND", "관리자 화면을 찾을 수 없습니다.");
  return jsonResponse(req, { ...payload, roles });
}

async function handlePost(req: Request, userId: string, roles: Role[]): Promise<Response> {
  const body = await readJson(req, 256 * 1024);
  const action = cleanString(body.action, 60);
  if (!action) throw new HttpError(400, "INVALID_ACTION", "관리자 작업을 확인해 주세요.");

  if (action === "catalogUpdate") {
    requireAny(roles, PRODUCT_ROLES, "상품을 변경할 권한이 없습니다.");
    const productId = cleanString(body.productId, 36).toLowerCase();
    if (!UUID_PATTERN.test(productId)) throw new HttpError(400, "INVALID_PRODUCT", "상품을 확인해 주세요.");
    const result = await rpc("admin_catalog_update_v2", {
      p_actor_user_id: userId,
      p_product_id: productId,
      p_product_patch: body.productPatch && typeof body.productPatch === "object" && !Array.isArray(body.productPatch) ? body.productPatch : {},
      p_variants: Array.isArray(body.variants) ? body.variants : [],
    });
    return jsonResponse(req, { result });
  }

  if (action === "settingsUpdate") {
    requireOwner(roles);
    const result = await rpc("admin_update_store_settings_v2", {
      p_actor_user_id: userId,
      p_store: body.store && typeof body.store === "object" && !Array.isArray(body.store) ? body.store : {},
      p_commerce: body.commerce && typeof body.commerce === "object" && !Array.isArray(body.commerce) ? body.commerce : {},
    });
    return jsonResponse(req, { result });
  }

  if (action === "policySave") {
    requireOwner(roles);
    const result = await rpc("admin_save_policy_v2", {
      p_actor_user_id: userId,
      p_slug: cleanString(body.slug, 64),
      p_title: cleanString(body.title, 160),
      p_body_md: String(body.bodyMd || "").slice(0, 100000),
      p_effective_at: cleanString(body.effectiveAt, 80) || new Date().toISOString(),
    });
    return jsonResponse(req, { result });
  }

  if (action === "roleSet") {
    requireOwner(roles);
    const targetUserId = cleanString(body.userId, 36).toLowerCase();
    if (!UUID_PATTERN.test(targetUserId)) throw new HttpError(400, "INVALID_USER", "사용자를 확인해 주세요.");
    const result = await rpc("admin_set_user_role_v2", {
      p_actor_user_id: userId,
      p_target_user_id: targetUserId,
      p_role: cleanString(body.role, 40),
      p_enabled: body.enabled === true,
    });
    return jsonResponse(req, { result });
  }

  if (action === "orderNote") {
    requireAny(roles, ORDER_PII_ROLES, "주문 메모를 남길 권한이 없습니다.");
    const orderId = cleanString(body.orderId, 36).toLowerCase();
    if (!UUID_PATTERN.test(orderId)) throw new HttpError(400, "INVALID_ORDER", "주문을 확인해 주세요.");
    const result = await rpc("admin_add_order_note_v1", {
      p_actor_user_id: userId,
      p_order_id: orderId,
      p_note: cleanString(body.note, 1000),
    });
    return jsonResponse(req, { result });
  }

  throw new HttpError(404, "ACTION_NOT_FOUND", "지원하지 않는 관리자 작업입니다.");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    try { return optionsResponse(req); } catch (error) { return publicErrorResponse(req, error); }
  }
  try {
    assertAllowedOrigin(req);
    if (!new Set(["GET", "POST"]).has(req.method)) throw new HttpError(405, "METHOD_NOT_ALLOWED", "지원하지 않는 요청입니다.");
    const user = await sessionUser(req);
    if (!user) throw new HttpError(401, "AUTH_REQUIRED", "관리자 로그인이 필요합니다.");
    const roles = await rolesFor(user.id);
    requireAny(roles, ADMIN_ROLES);
    await enforceRateLimit(req, "admin_console", user.id, req.method === "GET" ? 120 : 50, 300, 300);
    return req.method === "GET" ? await handleGet(req, roles) : await handlePost(req, user.id, roles);
  } catch (error) {
    if (!(error instanceof HttpError)) safeLog("admin-console", req, "UNEXPECTED_ERROR");
    return publicErrorResponse(req, error, "관리자 요청을 처리하지 못했습니다.");
  }
});
