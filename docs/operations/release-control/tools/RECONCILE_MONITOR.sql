-- REBALL payment reconciliation monitor: READ-ONLY, no customer data, no secrets.
-- Cron "succeeded" only means the HTTP request was submitted. Judge health by ALL rows below.
-- Run as often as needed (e.g. daily after LIVE opens, hourly during the first day).
select 'queue' as check_name,
  case when count(*) filter (where next_reconcile_at < now() - interval '10 minutes') > 0 then 'ALERT' else 'OK' end as status,
  jsonb_build_object('queued', count(*) filter (where next_reconcile_at is not null),
    'overdue_10min', count(*) filter (where next_reconcile_at < now() - interval '10 minutes'),
    'oldest_due', min(next_reconcile_at), 'max_attempts', coalesce(max(reconcile_attempts),0)) as details
from public.payments
union all
select 'last_errors', case when count(*) > 0 then 'ALERT' else 'OK' end,
  jsonb_build_object('payments_with_error', count(*), 'error_codes', coalesce(jsonb_agg(distinct left(last_reconcile_error,60)) filter (where last_reconcile_error is not null),'[]'::jsonb))
from public.payments where last_reconcile_error is not null
union all
select 'stuck_leases', case when count(*) > 0 then 'ALERT' else 'OK' end,
  jsonb_build_object('count', count(*))
from public.payments where reconcile_lease_until is not null and reconcile_lease_until < now() - interval '10 minutes'
union all
select 'scheduler_http', case when count(*) = 0 then 'ALERT' when count(*) filter (where status_code is distinct from 200) > 0 then 'ALERT' else 'OK' end,
  jsonb_build_object('calls_last_30min', count(*), 'non_200', count(*) filter (where status_code is distinct from 200),
    'last_status', (array_agg(status_code order by created desc))[1], 'last_at', max(created),
    'expected_calls', 15)
from net._http_response where created > now() - interval '30 minutes';
-- Region proof is NOT in this query. Observe the response header x-sb-edge-region of reconcile-payments
-- on an approved TEST run (or Edge logs) and record it in the cutover receipt.
