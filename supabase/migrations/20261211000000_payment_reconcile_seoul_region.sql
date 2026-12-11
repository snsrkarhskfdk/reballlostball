-- Payment reconciliation: pin the scheduler's Edge invocation to Seoul (ap-northeast-2).
--
-- Why: the existing job runs from the Tokyo project with no explicit region, so Edge executes in
-- Tokyo. TEST observations (R07, 2026-11-28) showed the PG provider rejecting the Tokyo egress
-- (API_KEY_ACCESS_DENIED) while Seoul succeeded. A region header is a hint, not proof of provider
-- reachability: verify with the response header `x-sb-edge-region` on an approved TEST run.
--
-- Trade-off (Supabase regional invocation): forcing a region disables automatic fail-over to other
-- regions. That is acceptable for a retrying 2-minute job; failures stay visible in the queue
-- (claimed/deferred/failed counters in the response and payments.next_reconcile_at).
--
-- NOT APPLIED TO PRODUCTION. Apply only after the cutover gate in
-- docs/operations/release-control/CUTOVER_AND_ROLLBACK_PLAN_20261211_KO.md.
-- cron.schedule replaces the existing job with the same name, so replay is idempotent. The target
-- URL, Vault secret name and body are unchanged from 20260828060000_payment_reconcile_scheduler.sql.
select cron.schedule(
  'reball-payment-reconciliation',
  '*/2 * * * *',
  $cron$
    select net.http_post(
      url := 'https://qbftalhhyfcndanrcwpy.supabase.co/functions/v1/reconcile-payments',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-region', 'ap-northeast-2',
        'x-reball-reconcile-secret', (
          select decrypted_secret
          from vault.decrypted_secrets
          where name = 'reball_payment_reconcile_scheduler'
          order by updated_at desc
          limit 1
        )
      ),
      body := jsonb_build_object('limit', 25),
      timeout_milliseconds := 30000
    ) as request_id;
  $cron$
);
