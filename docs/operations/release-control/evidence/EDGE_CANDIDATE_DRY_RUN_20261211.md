# Edge candidate dry-run evidence — 2026-12-11 KST

Source snapshot: `c5df6d4a25eedb4d7821dfb00a49369ce9f5eb4b` (isolated audit branch). PR #37 head `256b45b8106d8ee0dcbfce5a2c9821a317f72e1c`; CI 48710942236 and 48710942133 SUCCESS apply to PR #37 only. REVIEW e058d43 READY, PR #41 draft. No deployed parity claim.

## Source inventory

Read all 17 config-declared entrypoint files and five shared modules at the exact source ref. Every entrypoint contains Deno.serve; all 17 config entries use verify_jwt=false, so authorization must be enforced by each handler. The observed direct entrypoint imports resolve to the five shared files below. No repository-wide directory listing or bundler/typechecking was executed. Git blob identifiers (not deployed bundle digests), paths relative to supabase/functions:

```text
signup-with-login-id/index.ts 43a06d0a39df9dea7727f5afa253230f031c6a38
login-with-identifier/index.ts 19bcceb42970a15916226f7e76a2b81cbd0e1ae7
auth-assist/index.ts 178703d914cbec04955b30f492202077fa4e05c6
check-login-id/index.ts 2426f842a1a54ee291c89b4b688bcfcc89dce881
admin-members/index.ts 202d8a38157280098fe151709c385a449c98c871
create-order/index.ts 5d46235d31079754e674fa7b88b31dec4ea81953
get-order/index.ts b889586a8b8087a01c6166b41ba53c691b703d33
guest-order-lookup/index.ts 29306ada3904de3585e7ccad2d87e03ddc02bbf2
prepare-payment/index.ts e279e97f1dd5acf185c5719799d5aebb652e1131
payment-confirm/index.ts 1d79467cc7f2c23c9bce85dc3e4c0411bfd7bb7c
payment-webhook/index.ts d76dcee2ed409384616e2933e3656419abca34cc
payment-cancel/index.ts 1706e87cbd7d9c9e0a78608b3329c74515a2b454
reconcile-payments/index.ts a3adfac43a38a3e39f1936c17e93fc869ba21f32
admin-shipping/index.ts 0b500d1964ce8797d5cc9b3a5b69ac26f2a6da07
admin-console/index.ts 78d24dfb0b104042eef4bd17e258d4c4d7ba88dc
admin-orders-page/index.ts 0a66621ad0cf393229dff83ac67a443afe949870
admin-ops-extra/index.ts b2cf502e8b757d75ec2c3256e2b33548d3b9eea7
_shared/core.ts a3b21fefcd6a0f653b6b27438e724040168c7f32
_shared/http.ts de399da90c688b74a718bb9e2397f3592d367879
_shared/payments.ts f219510cb1817556ac6846c8d6748dec6482fa7b
_shared/security.ts 1deb38658cb97a0d4d0e67c4d3dd33edd7fa02fc
_shared/supabase.ts 2a31e10835a48c332e2e7d4297f37072d4c127d0
```

## Executed lexical contract checks

Read seven calling handlers plus the candidate environment migration. Extracted six public wrapper definitions and checked their REVOKE PUBLIC/anon/authenticated and GRANT service_role source patterns (6/6). Eight literal object-argument calls matched the wrapper parameter names (8/8):

| Caller | Wrapper | Count |
|---|---|---|
| create-order | stamp_order_payment_environment_v1 | 1 |
| prepare-payment / payment-confirm / payment-webhook | assert_order_payment_environment_v1 | 4 |
| payment-cancel | claim_payment_cancellation_env_v1 | 1 |
| admin-shipping | admin_update_shipping_env_v1 | 1 |
| reconcile-payments | claim_payment_reconciliation_env_v1 | 1 |

admin_classify_order_payment_environment_v1 is defined with restricted ACL; not invoked by the seven inspected handlers. Three synthetic negative mutations (wrong named argument, omitted service_role grant, missing public definition) were detected (3/3). This is a lexical check, not full TypeScript/SQL parsing, DB signature resolution, effective ACL verification, or runtime test.

## P0: UNKNOWN provenance gap — STOP before candidate cutover

The stamp RPC accepts UNKNOWN orders created within the preceding 15 minutes. Age alone is not proof of creation under the current key environment. An old REVIEW order created just before migration or a fresh order whose separate stamp RPC failed could be classified on a retry after a key/environment switch. In create-order, create_order_v1 commits independently from stamp_order_payment_environment_v1; recovery calls stamp again. No actual order was queried or asserted affected.

Required remedy: atomic create + environment stamp in a new restricted RPC transaction, or durable server-only provenance written in the same creation transaction. Legacy UNKNOWN must remain UNKNOWN regardless of age; reject key/environment changes on replay. Keep previous secure RPC bodies; no legacy auto-classification or order mutation. Synthetic/rollback regression matrix: UNKNOWN created 0/14/15/16 minutes ago, lost response after creation, same-environment retry, cross-environment retry, unauthorized caller, stock and audit atomic rollback. Before deployment freeze old writers and prove old service_role RPC callers cannot bypass environment wrappers. This finding is static, not an observed production incident.

## Dry-run order (no deployment commands)

1. Clean isolated checkout; confirm exact approved SHA and diff; use installed dependencies and run npm run check:edge, npm run check:sql, npm run test:contracts, npm run test:backend:deno, npm run test:backend, npm run test:frontend. Existing check:edge counts available directories but does not require exactly 17; compare with inventory. Full QA and Data API grants must pass at final integrated SHA; no manual CI dispatched in this run.
2. Execute node docs/operations/release-control/tools/check_hosted_test_replay.mjs --self-test then normal scan; exit 2 or 3 is still BLOCKED (no hosted replay approval). Do not run SQL or schedule cron based on a static scan.
3. Isolated approved TEST: verify all 17 bundles/shared sources and JWT settings, actual RPC ACL/rollback, browser contracts, Seoul response region/provider response, queue recovery, no cross-environment side effects. Prior CI and historical hosted evidence cannot certify this exact ref. Preserve site/site-header-test until caller audit.
4. Fresh backup/restore coverage, order classification against Toss, PG approval and LIVE key/user-approved payment/refund still gate launch. Do not automatically switch back to TEST after LIVE. Keep REVIEW and SL unchanged.

Historical parity evidence: evidence/EDGE_FRONTEND_PARITY_20261210.md. Prior independent source work: PR #37 comment 7614100511. No direct Supabase operation (skill not listed), real mail, payment, deployment, external communication or billing change.
