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
select 'scheduler_submission',
  case
    when count(distinct j.jobid) <> 1 then 'ALERT'
    when coalesce(bool_and(j.active),false) = false then 'ALERT'
    when count(r.runid) filter (where r.status = 'succeeded') < 12 then 'ALERT'
    when count(r.runid) filter (where r.status = 'failed') > 0 then 'ALERT'
    else 'SUBMISSION_OBSERVED'
  end,
  jsonb_build_object('jobs',count(distinct j.jobid),
    'active',coalesce(bool_and(j.active),false),
    'submitted_last_30min',count(r.runid) filter (where r.status = 'succeeded'),
    'failed_last_30min',count(r.runid) filter (where r.status = 'failed'),
    'last_at',max(r.end_time))
from cron.job j
left join cron.job_run_details r on r.jobid=j.jobid and r.start_time > now() - interval '30 minutes'
where j.jobname='reball-payment-reconciliation'
union all
select 'scheduler_http', 'VERIFY_RUNTIME',
  jsonb_build_object('reason','No job-specific request-ID ledger; global pg_net responses cannot prove reconciliation health');
-- SUBMISSION_OBSERVED is NOT successful provider reconciliation.
-- Correlate the job's request ID with its pg_net response, status, timeout,
-- x-sb-edge-region and failed count during an approved isolated TEST run.
-- Never infer success from an empty queue or an unrelated HTTP 200.
