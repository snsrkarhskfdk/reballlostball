import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const migration = read("supabase/migrations/20261211010000_order_payment_environment.sql");
const preflight = read("docs/operations/release-control/evidence/REBALL_LIVE_PREFLIGHT_20261211.sql");
const edge = (name) => read(`supabase/functions/${name}/index.ts`);
const NEW_FUNCTIONS = [
  "stamp_order_payment_environment_v1(text, text)",
  "create_order_env_v1(uuid, text, text, jsonb, jsonb, public.payment_method, public.payment_provider, text, text)",
  "assert_order_payment_environment_v1(text, text)",
  "admin_classify_order_payment_environment_v1(uuid, text, text, text, boolean)",
  "claim_payment_cancellation_env_v1(text, uuid, text, text, text, text, text, text)",
  "admin_update_shipping_env_v1(uuid, uuid, public.order_status, text, text, boolean)",
  "claim_payment_reconciliation_env_v1(integer, integer, text)",
];

test("existing and new orders default to UNKNOWN with a closed value set", () => {
  assert.match(migration, /add column if not exists payment_environment text not null default 'UNKNOWN'/);
  assert.match(migration, /check \(payment_environment in \('TEST', 'LIVE', 'UNKNOWN'\)\)/);
  assert.match(migration, /before insert or update of payment_environment on public\.orders/);
});

test("every new RPC is service-role only with explicit revoke and grant", () => {
  for (const signature of NEW_FUNCTIONS) {
    const escaped = signature.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(migration, new RegExp(`revoke all on function public\\.${escaped} from public, anon, authenticated;`), signature);
    assert.match(migration, new RegExp(`grant execute on function public\\.${escaped} to service_role;`), signature);
  }
  assert.doesNotMatch(migration, /grant [^;]* to [^;]*\b(anon|authenticated|public)\b/i);
  assert.doesNotMatch(migration, /alter default privileges|disable row level security|security invoker/i);
  for (const helper of ["orders_payment_environment_guard()", "write_order_payment_environment(uuid, text, text, uuid, jsonb)"]) {
    assert.ok(migration.includes(`revoke all on function private.${helper} from public;`), helper);
  }
});

test("migration carries no secrets and classifies no real order", () => {
  assert.doesNotMatch(migration, /(live|test)_g?[sc]k_[A-Za-z0-9]|sb_secret_|eyJ[A-Za-z0-9_-]{10,}|password|qbftalhhyfcndanrcwpy/i);
  assert.doesNotMatch(migration, /(select|perform)\s+public\.admin_classify_order_payment_environment_v1/i);
  assert.doesNotMatch(migration, /^update public\.orders/im, "no top-level backfill/classification of rows");
});

test("preflight-pinned RPC bodies are untouched; wrappers call them and then check the environment", () => {
  const pinned = [...preflight.matchAll(/\('([a-z0-9_]+)','[0-9a-f]{32}'\)/g)].map((match) => match[1]);
  assert.ok(pinned.includes("claim_payment_cancellation_v1"));
  for (const name of pinned) {
    assert.doesNotMatch(migration, new RegExp(`create or replace function public\\.${name}\\(`), name);
  }
  for (const [wrapper, inner] of [
    ["claim_payment_cancellation_env_v1", "claim_payment_cancellation_v1"],
    ["admin_update_shipping_env_v1", "admin_update_shipping_v1"],
    ["claim_payment_reconciliation_env_v1", "claim_payment_reconciliation_v1"],
  ]) {
    const body = migration.match(new RegExp(`function public\\.${wrapper}\\([\\s\\S]+?\\n\\$\\$;`))?.[0] || "";
    assert.ok(body.includes(`public.${inner}(`), `${wrapper} delegates to ${inner}`);
  }
  assert.match(migration, /'PAYMENT_ENVIRONMENT_UNKNOWN' else 'PAYMENT_ENVIRONMENT_MISMATCH'/);
  assert.match(migration, /p_allow_reclassify boolean default false/);
  assert.match(migration, /already classified; explicit reclassification required/);
  const stamp = migration.match(/function public\.stamp_order_payment_environment_v1\([\s\S]+?\n\$\$;/)?.[0] || "";
  assert.match(stamp, /raise exception using errcode = 'RBENV'/);
  assert.doesNotMatch(stamp, /created_at|write_order_payment_environment/);
  const atomic = migration.match(/function public\.create_order_env_v1\([\s\S]+?\n\$\$;/)?.[0] || "";
  assert.match(atomic, /v_result := public\.create_order_v1\(/);
  assert.match(atomic, /where idempotency_key = p_idempotency_key and order_no = v_result ->> 'orderNo' for update/);
  assert.match(atomic, /if v_result -> 'duplicate' = 'false'::jsonb then/);
  assert.match(atomic, /v_order\.payment_environment is distinct from 'UNKNOWN'/);
  assert.match(atomic, /elsif v_result -> 'duplicate' is distinct from 'true'::jsonb\s+or v_order\.payment_environment is distinct from p_key_environment/);
  assert.ok(atomic.indexOf("public.create_order_v1(") < atomic.indexOf("private.write_order_payment_environment("));
  assert.doesNotMatch(atomic, /exception\s+when|created_at|commit;/i);
});

test("Edge functions take the environment from the server key and use only guarded RPCs", () => {
  const createOrder = edge("create-order");
  assert.match(createOrder, /"create_order_env_v1"/);
  assert.match(createOrder, /"assert_order_payment_environment_v1"/);
  assert.doesNotMatch(createOrder, /"create_order_v1"|"stamp_order_payment_environment_v1"/);
  assert.match(createOrder, /p_key_environment: keyEnvironment/);
  assert.equal(createOrder.match(/paymentKeyEnvironment\(\)/g)?.length, 1);
  for (const name of ["create-order", "payment-cancel", "reconcile-payments", "prepare-payment", "payment-confirm", "admin-shipping"]) {
    assert.doesNotMatch(edge(name), /body\.(paymentEnvironment|payment_environment|keyEnvironment)/, name);
  }
  const cancel = edge("payment-cancel");
  assert.match(cancel, /"claim_payment_cancellation_env_v1"/);
  assert.doesNotMatch(cancel, /"claim_payment_cancellation_v1"/);
  assert.match(cancel, /claim\.paymentEnvironment !== keyEnvironment[\s\S]+?await provider\.cancel\(/);
  const reconcile = edge("reconcile-payments");
  assert.match(reconcile, /"claim_payment_reconciliation_env_v1"/);
  assert.doesNotMatch(reconcile, /"claim_payment_reconciliation_v1"/);
  assert.ok(reconcile.indexOf("job.paymentEnvironment !== keyEnvironment") < reconcile.indexOf("provider.get(paymentKey)"));
  assert.match(edge("admin-shipping"), /"admin_update_shipping_env_v1"[\s\S]+p_allow_test: isExplicitNonProductionRuntime\(\)/);
  for (const name of ["prepare-payment", "payment-confirm"]) {
    assert.match(edge(name), /assert_order_payment_environment_v1/, name);
  }
  assert.ok(edge("payment-confirm").indexOf("assert_order_payment_environment_v1") < edge("payment-confirm").indexOf("provider.confirm("));
});

test("revenue and member totals count LIVE only; admin UI badges every order", () => {
  const adminConsole = edge("admin-console");
  assert.match(adminConsole, /embeddedEnvironment\(p\.orders\) === "LIVE"/);
  assert.match(adminConsole, /embeddedEnvironment\(\(\(r\.payments \|\| \{\}\) as AnyRow\)\.orders\) === "LIVE"/);
  assert.match(edge("admin-members"), /order\.payment_environment !== "LIVE"/);
  assert.match(edge("admin-orders-page"), /params\.set\("payment_environment", `in\.\(\$\{shippablePaymentEnvironments\(\)\.join\(","\)\}\)`\)/);
  const manager = read("store-manager.mjs");
  assert.equal(manager.match(/\$\{paymentEnvironmentBadge\(order\)\}/g)?.length, 3);
  assert.match(manager, /data-payment-environment=/);
});


test("shipping environments are exclusive and SQL denies null/mismatched classification", () => {
  const body = migration.match(/create or replace function public\.admin_update_shipping_env_v1\([\s\S]+?\n\$\$;/)?.[0] || "";
  assert.ok(body.includes("if p_allow_test is null or v_environment is distinct from (case when p_allow_test then 'TEST' else 'LIVE' end) then"));
  assert.ok(body.indexOf("public.admin_update_shipping_v1(") < body.indexOf("if p_allow_test is null"), "preserve inner authorization before environment decision");
  assert.match(body, /raise exception using errcode = 'RBENV'/);
  assert.doesNotMatch(body, /v_environment = 'LIVE' or/);
  const shared = read("supabase/functions/_shared/payments.ts");
  assert.match(shared, /function shippablePaymentEnvironments\(\): PaymentEnvironment\[\] \{\s*assertPaymentProject\(\);\s*return isExplicitNonProductionRuntime\(\) \? \["TEST"\] : \["LIVE"\];/);
});
