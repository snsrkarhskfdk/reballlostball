# STEP 1 — TEST/LIVE order isolation (2026-12-11)

Status: candidate code, uncommitted, for review on branch `repair/mr-dr01-harness-declare-scope`
(base HEAD at hand-off: 50f7cec). The migration was **not applied** to any database. No hosted
database, Supabase project or payment provider was contacted. All tests use synthetic fixtures.

## Design

- `orders.payment_environment text not null default 'UNKNOWN'`, check `TEST|LIVE|UNKNOWN`.
  Every existing row (the 9 prod orders included) becomes `UNKNOWN`. `payments` has no column;
  environment is read through the order.
- Server key environment (`paymentKeyEnvironment()` in `_shared/payments.ts`): `mock` provider →
  TEST (non-production runtime only); `live_sk_`/`live_gsk_` → LIVE; `test_sk_`/`test_gsk_` →
  TEST only in an explicit non-production runtime; anything else → 503 `PAYMENT_CONFIG_MISSING`.
  It never reads a request field.
- Column writes: a `BEFORE INSERT OR UPDATE OF payment_environment` trigger refuses any change
  unless a transaction-local flag is set by `private.write_order_payment_environment`, which is
  only called by the two audited RPCs below. A direct service-role PATCH is refused (42501).
- New orders: `create-order` calls `stamp_order_payment_environment_v1(orderNo, keyEnv)` after
  `create_order_v1` (and on idempotent recovery). It only moves UNKNOWN → env for orders younger
  than 15 minutes, is a no-op when equal, and raises `RBENV` otherwise, so a retry can never
  relabel a legacy order. If the key environment is unknown, create-order fails before reserving
  stock.
- Classification of legacy rows: `admin_classify_order_payment_environment_v1(actor, orderNo,
  env, reason, allow_reclassify=false)`; owner_admin or payments_manager; reason ≥ 5 chars;
  idempotent (same value → `changed:false`); refuses TEST/LIVE → other unless
  `p_allow_reclassify`; writes `order_events` (`payment_environment_set`) and
  `admin_audit_logs` (`order_payment_environment_classify`). **Not called anywhere; not called on
  any real order.** It is not wired into the admin UI.
- Fail closed rule, applied everywhere:
  - provider-touching paths (prepare, confirm, cancel, reconcile): order env must equal the server
    key env; UNKNOWN never matches.
  - shipping: LIVE only; TEST also allowed only when the Edge runtime is explicitly
    non-production (`DENO_ENV` test/dev/local), so staging QA still works. UNKNOWN never.
  - revenue/settlement/member totals: LIVE only, in every runtime.
- Guards are NEW service-role wrappers; existing RPC bodies are unchanged. Each wrapper calls the
  unchanged function first (authorization, idempotent replay, locking stay identical), then checks
  the environment and raises `RBENV`, which rolls back the whole call.
  - `claim_payment_cancellation_env_v1(…7 original args…, p_key_environment)` → adds
    `paymentEnvironment` to the claim. payment-cancel also re-checks it before the provider call.
    Local-only cancellation of an UNKNOWN order is refused too (fail closed).
  - `admin_update_shipping_env_v1(…5 original args…, p_allow_test)`.
  - `claim_payment_reconciliation_env_v1(p_limit, p_lease_seconds, p_key_environment)`: first
    pushes due jobs of other/UNKNOWN orders out 1 hour with `payments.last_reconcile_error =
    PAYMENT_ENVIRONMENT_UNKNOWN | PAYMENT_ENVIRONMENT_MISMATCH` (visible in the admin dashboard
    `paymentAlerts` and order payment rows; the preflight `reconcile_queue` check stays BLOCKED
    while such rows exist), then calls the unchanged claim and annotates each job with
    `paymentEnvironment`. reconcile-payments re-checks each job and defers a mismatch before
    `provider.get`.
  - `assert_order_payment_environment_v1(orderNo, keyEnv)` used by prepare-payment and
    payment-confirm (before the confirmation claim, so no attempt row is created).
- `rpc()` maps SQLSTATE `RBENV` to HTTP 409.
- Admin payloads: admin-orders-page and admin-console `orders` rows carry `payment_environment`
  and `paymentEnvironment`; `canCancel` additionally requires order env == key env. Shipping
  scope lists only shippable environments. Dashboard: `grossTodayKrw`/`refundsTodayKrw`/
  `netTodayKrw`/`paidTodayCount` count LIVE only (environment embedded via
  `orders(payment_environment)` / `payments(orders(payment_environment))`), `pendingShipping`
  counts shippable environments only, new `testOrders` and `unclassifiedOrders` counts.
  admin-members purchase totals count LIVE only. Stock reservations are unchanged.
- Admin UI (`store-manager.mjs`): one badge per order in the dashboard recent list, order list and
  shipping list: `LIVE`, `TEST 결제` (warn), `결제환경 미확인` (bad). No other UI change.

## Files changed

New
- `supabase/migrations/20261211010000_order_payment_environment.sql`
  (sha256 5a433db35d7a24d915e076702e4c09c58a68009e7b9656cab9ac208dec2d7d4d, LF)
- `tests/contracts/payment-environment.contract.test.mjs` (6 tests)
- `tests/backend/edge-handlers/{payment-cancel,reconcile-payments,admin-shipping,admin-orders-page,admin-console}.ts` (capture shims)
- this report

Modified
- `supabase/functions/_shared/payments.ts` (`paymentKeyEnvironment`, `paymentKeyEnvironmentOrNull`, `shippablePaymentEnvironments`)
- `supabase/functions/_shared/supabase.ts` (`RBENV` → 409)
- `supabase/functions/create-order/index.ts`, `prepare-payment/index.ts`, `payment-confirm/index.ts`,
  `payment-cancel/index.ts`, `reconcile-payments/index.ts`, `admin-shipping/index.ts`,
  `admin-orders-page/index.ts`, `admin-console/index.ts`, `admin-members/index.ts`
- `store-manager.mjs` (badge)
- `tests/backend/payment-provider.deno.test.ts` (3 confirm responders answer the new assert RPC;
  5 new tests)
- `tests/contracts/store-manager.contract.test.mjs`, `tests/contracts/store-manager-v3.contract.test.mjs`
  (now assert the guarded RPC names and the extended safe order select)

`dist/` was not rebuilt.

## Preflight md5 notes

No function listed in `REBALL_LIVE_PREFLIGHT_20261211.sql` is redefined
(`admin_order_notes_page_v1`, `admin_order_latest_payments_v1`, `consume_edge_rate_limit_v1`,
`rotate_guest_lookup_token_after_payment_v2`, `finalize_payment_confirmation_v1`,
`claim_payment_cancellation_v1`): their md5(prosrc) and grants are unaffected; a contract test
enforces this against the preflight file. The forensic `_DO_NOT_APPLY` file was not touched.
The preflight file was not edited. If the reviewer wants to pin the new functions, the md5 of each
body as written in this file (LF) is below; confirm with `md5(prosrc)` after a local apply.

| function | md5(body) |
|---|---|
| public.stamp_order_payment_environment_v1 | d137b848aa45ef7e7348ceb93ee378bc |
| public.assert_order_payment_environment_v1 | 90eb2cb22518bd3d0a3a430c14fed6cb |
| public.admin_classify_order_payment_environment_v1 | 71a2a2a86080181ff1276d1eee8c2ced |
| public.claim_payment_cancellation_env_v1 | 4c5f5f57045119fb8a5cb7a255b62616 |
| public.admin_update_shipping_env_v1 | ed7281da62696b27b8698e2d96f6d9af |
| public.claim_payment_reconciliation_env_v1 | 7d812f80b97e3262728c222470dbba65 |
| private.write_order_payment_environment | 23fb6421c148a60537ff57d54304eeed |
| private.orders_payment_environment_guard | cec52f659c0529f6433c6763f9db243e |

The Edge functions now call the `_env_` wrappers; the unchanged `claim_payment_cancellation_v1`,
`claim_payment_reconciliation_v1` and `admin_update_shipping_v1` stay service-role executable
(the preflight grant check needs that) but no Edge function calls them directly any more.

## Commands run (2026-12-11, this worktree)

Baseline before any change: lint PASS; check:sql PASS (317 statements / 26 migrations);
test:backend 55/55; test:frontend 265/265; test:contracts 57/57. (Deno suite not run as baseline;
after the change and before updating the tests it was 14 passed / 3 failed — the 3 payment-confirm
tests whose fake DB did not know the new assert RPC.)

Final:

| command | result |
|---|---|
| `npm run lint` | PASS (Lint checks passed) |
| `npm run check:sql` | PASS (343 statements / 27 migrations parsed) |
| `npm run check:edge` | PASS (`deno check` of 17 Edge functions via `npx --yes deno`) |
| `npm run test:backend` | PASS 55/55 |
| `npm run test:frontend` | PASS 265/265 |
| `npm run test:contracts` | PASS 63/63 (57 + 6 new) |
| `npm run test:backend:deno` | PASS 22/22 (17 + 5 new) |

New regression coverage: environment from key prefix incl. production rejecting `test_sk_` and
mock; UNKNOWN/TEST cancel refused under LIVE key with no provider request and no
finalize/fail booking (DB refusal and claim-payload defence); matching TEST cancel still works;
reconcile defers UNKNOWN (reason PAYMENT_ENVIRONMENT_UNKNOWN, 3600 s) and LIVE-under-TEST
(PAYMENT_ENVIRONMENT_MISMATCH) and only the matching job reaches the provider; admin-shipping
`p_allow_test` false in production; admin payloads label every order, cancel only same-env,
shipping list `in.(LIVE)` in production, dashboard revenue/refunds/net/pendingShipping LIVE only;
migration explicit revoke/grant for all six RPCs, no anon/authenticated grant, no secrets, no
classification call or top-level row update, pinned preflight functions not redefined.

## Not run

- `npm run test:db:grants` / `scripts/test-data-api-grants.mjs` and `tests/db/*.sql`: they need a
  loopback PostgreSQL; none is installed and Docker Desktop's engine is not running. **The new SQL
  has only been parsed (pgsql-parser), never executed.** First local apply should check: trigger
  syntax, the CTE `FOR UPDATE … SKIP LOCKED` + `UPDATE … FROM`, and the `RBENV` custom SQLSTATE
  surfacing through PostgREST as HTTP 400 with `code: RBENV`.
- `npm run test:e2e`, `test:a11y` (per instruction), `build`, `build:check`, `test:release`,
  `check:legacy` (not requested; `dist/` not rebuilt).

## Residual risks / reviewer decisions

1. Prod's 9 orders become UNKNOWN on apply: not revenue, not shippable, not cancelable or
   reconcilable until an owner/payments manager classifies each (manual, audited). Any UNKNOWN
   order with a pending reconcile is deferred hourly and keeps the preflight `reconcile_queue`
   BLOCKED until classified. Classifying a TEST-key order as LIVE would let the LIVE key touch it:
   classify from provider evidence only.
2. An UNKNOWN order still in `payment_ready` cannot be prepared/confirmed (409); the customer
   must place a new order.
3. If the stamp RPC fails right after `create_order_v1` commits, the order stays UNKNOWN; a retry
   with the same idempotency key re-stamps it within 15 minutes, after that it is unusable
   (fail closed) and its reservation expires normally.
4. Staging: TEST orders remain shippable only when `DENO_ENV` is test/dev/local. If staging runs
   with another value, TEST orders there cannot ship.
5. prepare-payment and create-order now require a valid server secret key (or mock) to be set;
   an environment with only a client key will get 503.
6. Dashboard revenue is computed over the latest 500 payments/1000 refunds as before; only the
   environment filter changed.
7. `payment-webhook` was not changed: it re-reads the payment with the current key, so a
   cross-environment paymentKey is rejected by the provider; it does not consult the order env.
8. Unguarded inner RPCs remain service-role executable; a future caller must use the `_env_`
   wrappers.
