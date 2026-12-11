-- REBALL LIVE CUTOVER: read-only, no customer details or credentials.
-- Run on PROD qbftalhhyfcndanrcwpy immediately BEFORE live cutover.
-- Reference: candidate 71389f3 and 2026-12-10 migration receipt.
-- MANUAL_GATE and VERIFY_RUNTIME are not PASS. If candidate RPC changes,
-- update expected hashes only from the independently reviewed migration.
WITH expected(name,hash) AS (
 VALUES ('admin_order_notes_page_v1','7b9155f701271ea6f7c93812d769379c'),
 ('admin_order_latest_payments_v1','a0f6a2f35a86bd90bd05fa7a37faf328'),
 ('consume_edge_rate_limit_v1','9b5a5a3e035de42a15f06ce519283983'),
 ('rotate_guest_lookup_token_after_payment_v2','29d8ad2e608634cdbcda49c239fc8ee5'),
 ('finalize_payment_confirmation_v1','11469c664a7147d8a6c73ca19491932d'),
 ('claim_payment_cancellation_v1','871618c53b598fa495f4a6fb4c8aee9f')
), funcs AS (
 SELECT e.name, count(p.oid) AS matches,
 bool_and(md5(p.prosrc)=e.hash) AS body_ok,
 bool_and(NOT has_function_privilege('anon',p.oid,'EXECUTE')
 AND NOT has_function_privilege('authenticated',p.oid,'EXECUTE')
 AND has_function_privilege('service_role',p.oid,'EXECUTE')) AS grants_ok
 FROM expected e LEFT JOIN (pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace AND n.nspname='public')
 ON p.proname=e.name GROUP BY e.name
), checks AS (
 SELECT 'candidate_rpc_parity' AS check_name,
 CASE WHEN bool_and(matches=1 AND coalesce(body_ok,false) AND coalesce(grants_ok,false)) THEN 'PASS' ELSE 'FAIL' END AS status,
 jsonb_agg(to_jsonb(funcs) ORDER BY name) AS details FROM funcs
 UNION ALL SELECT 'exposed_tables_rls',
 CASE WHEN count(*)=0 THEN 'PASS' ELSE 'FAIL' END,
 jsonb_build_object('rls_off_count',count(*))
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relkind IN ('r','p') AND NOT c.relrowsecurity
 AND (has_table_privilege('anon',c.oid,'SELECT') OR has_table_privilege('authenticated',c.oid,'SELECT'))
 UNION ALL SELECT 'active_reservations',
 CASE WHEN count(*)=0 THEN 'PASS' ELSE 'BLOCKED' END,jsonb_build_object('count',count(*))
 FROM public.inventory_reservations WHERE status::text NOT IN ('consumed','released','expired')
 UNION ALL SELECT 'reconcile_queue',
 CASE WHEN count(*)=0 THEN 'PASS' ELSE 'BLOCKED' END,jsonb_build_object('count',count(*))
 FROM public.payments WHERE next_reconcile_at IS NOT NULL OR reconcile_lease_until>now()
 UNION ALL SELECT 'legacy_order_review','MANUAL_GATE',
 jsonb_build_object('orders',count(*),'paid',count(*) FILTER(WHERE status::text='paid'),
 'paid_total_krw',coalesce(sum(total_krw) FILTER(WHERE status::text='paid'),0),
 'in_flight',count(*) FILTER(WHERE status::text IN ('payment_ready','payment_auth_started','waiting_for_deposit','cancel_requested')))
 FROM public.orders
 UNION ALL SELECT 'payment_reconcile_cron_region',
 CASE WHEN count(*)=1 AND coalesce(bool_and(active AND command ILIKE '%ap-northeast-2%'),false) THEN 'VERIFY_RUNTIME' ELSE 'BLOCKED' END,
 jsonb_build_object('jobs',count(*),'active',coalesce(bool_and(active),false),'seoul_hint',coalesce(bool_and(command ILIKE '%ap-northeast-2%'),false))
 FROM cron.job WHERE jobname='reball-payment-reconciliation'
 UNION ALL SELECT 'storage_inventory','MANUAL_GATE',jsonb_build_object('objects',count(*)) FROM storage.objects
)
SELECT check_name,status,details FROM checks ORDER BY check_name;
