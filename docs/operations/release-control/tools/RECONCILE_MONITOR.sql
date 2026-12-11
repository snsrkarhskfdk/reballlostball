-- Owner-only, READ ONLY, PostgreSQL 17. Requires 20261211000000 and pg_cron/pg_net.
-- Before installation use the original preflight; a missing ledger is NOT a pass.
-- Shared pg_net responses and region headers are telemetry only. An authenticated
-- consumption records intent acceptance and does not certify provider execution.
-- Returns counts only. Do not copy HTTP headers, request queue, raw payloads or logs.
-- ALERT: pause cutover, review failed/deferred jobs and Toss state; never replay a
-- cancellation manually from this summary. Check owner-only logs with redaction.
with requests as (
  select q.request_id, q.submitted_at, q.consumed_at, r.status_code, r.timed_out,
    r.error_msg is not null as network_error, r.id is not null as answered,
    count(r.id) over (partition by q.request_id) as matches,
    (select case when count(*)=1 then min(value) end
     from jsonb_each_text(case when jsonb_typeof(r.headers)='object' then r.headers else '{}'::jsonb end)
     where lower(key)='x-sb-edge-region') as region,
    case when length(r.content)<=4096 and r.content is json object with unique keys
      and pg_input_is_valid(r.content, 'jsonb') then r.content::jsonb end as payload
  from private.reconcile_requests q
  left join net._http_response r on r.id=q.request_id and r.created>=q.submitted_at - interval '5 seconds'
  where q.submitted_at > now() - interval '30 minutes'
), counters as (
  select request_id, submitted_at, consumed_at, status_code, timed_out, network_error, answered, matches, region,
    case when jsonb_typeof(payload->'claimed')='number' and payload->>'claimed' ~ '^[0-9]{1,2}$' then (payload->>'claimed')::int end as claimed,
    case when jsonb_typeof(payload->'reconciled')='number' and payload->>'reconciled' ~ '^[0-9]{1,2}$' then (payload->>'reconciled')::int end as reconciled,
    case when jsonb_typeof(payload->'deferred')='number' and payload->>'deferred' ~ '^[0-9]{1,2}$' then (payload->>'deferred')::int end as deferred,
    case when jsonb_typeof(payload->'failed')='number' and payload->>'failed' ~ '^[0-9]{1,2}$' then (payload->>'failed')::int end as failed
  from requests
), outcomes as (
  select distinct on (request_id) request_id, submitted_at, consumed_at,
    case when matches=1 and region in ('ap-northeast-1','ap-northeast-2') then region end as known_region,
    case
      when matches>1 then 'DUPLICATE_RESPONSE'
      when not answered and submitted_at > now() - interval '90 seconds' then 'PENDING'
      when not answered then 'MISSING_RESPONSE'
      when timed_out then 'TIMEOUT'
      when network_error then 'NETWORK_ERROR'
      when status_code is distinct from 200 then 'HTTP_ERROR'
      when region is null then 'MISSING_REGION'
      when region<>'ap-northeast-2' then 'WRONG_REGION'
      when claimed is null or claimed>3 or claimed is distinct from reconciled+deferred+failed then 'INVALID_PAYLOAD'
      when consumed_at is null then 'UNCONSUMED'
      when failed>0 then 'EDGE_FAILURE'
      when deferred>0 then 'DEFERRED'
      when claimed=0 then 'EMPTY_QUEUE'
      else 'EDGE_COMPLETE'
    end as outcome
  from counters
), runs as (
  select count(distinct j.jobid) jobs,
    coalesce(bool_and(j.active and j.schedule='*/2 * * * *'
      and j.command like 'select private.dispatch_reconciliation_v1(%' and j.command like '%ap-northeast-2%'),false) configured,
    count(r.runid) filter (where r.status='succeeded') submissions,
    count(r.runid) filter (where r.status='failed') failures,
    max(r.end_time) filter (where r.status='succeeded') last_at
  from cron.job j left join cron.job_run_details r
    on r.jobid=j.jobid and r.start_time>now()-interval '30 minutes'
  where j.jobname='reball-payment-reconciliation'
), latest as (
  select distinct on (order_id) order_id, status, requested_amount from public.payments
  order by order_id, created_at desc, id desc
)
select 'queue' as check_name,
  case when count(*) filter (where next_reconcile_at<now()-interval '10 minutes')>0 then 'ALERT' else 'OK' end as status,
  jsonb_build_object('queued',count(*) filter (where next_reconcile_at is not null),
    'overdue_10min',count(*) filter (where next_reconcile_at<now()-interval '10 minutes'),
    'oldest_due',min(next_reconcile_at),'max_attempts',coalesce(max(reconcile_attempts),0)) as details
from public.payments
union all
select 'last_errors',case when count(*)>0 then 'ALERT' else 'OK' end,
  jsonb_build_object('payments_with_error',count(*),
    'provider_mismatch',count(*) filter (where last_reconcile_error in ('RECONCILE_PROVIDER_MISMATCH','CANCEL_RETRY_PROVIDER_MISMATCH','CANCEL_RETRY_AMOUNT_MISMATCH')),
    'environment_block',count(*) filter (where last_reconcile_error in ('PAYMENT_ENVIRONMENT_MISMATCH','PAYMENT_ENVIRONMENT_UNKNOWN')))
from public.payments where last_reconcile_error is not null
union all
select 'payment_state',case when count(*)>0 then 'ALERT' else 'OK' end,
  jsonb_build_object('local_order_payment_mismatch',count(*))
from public.orders o left join latest l on l.order_id=o.id
where o.status<>'draft' and (l.status is distinct from o.payment_status or l.requested_amount is distinct from o.total_krw)
union all
select 'stuck_leases',case when count(*)>0 then 'ALERT' else 'OK' end,
  jsonb_build_object('count',count(*))
from public.payments where reconcile_lease_until<now()-interval '10 minutes'
union all
select 'scheduler_submission',
  case when jobs<>1 or not configured or submissions<12 or failures>0
    or last_at<now()-interval '5 minutes' or last_at is null then 'ALERT' else 'SUBMISSION_OBSERVED' end,
  to_jsonb(runs)
from runs
union all
select 'scheduler_http',
  case
    when count(*)=0 then 'NO_TRAFFIC'
    when bool_or(outcome not in ('EMPTY_QUEUE','EDGE_COMPLETE','PENDING','DEFERRED')) then 'ALERT'
    when count(*)<12 or max(submitted_at)<now()-interval '5 minutes' then 'LOW_TRAFFIC'
    when bool_or(outcome='PENDING') then 'PENDING'
    when bool_or(outcome='DEFERRED') then 'REVIEW_DEFERRED'
    when bool_and(outcome='EMPTY_QUEUE') then 'TRANSPORT_ONLY'
    else 'VERIFY_PROVIDER'
  end,
  jsonb_build_object('last_at',max(submitted_at),'requests',count(*),
    'consumed',count(consumed_at),
    'unconsumed_expired',count(*) filter (where consumed_at is null and submitted_at<=now()-interval '90 seconds'),
    'ap-northeast-2',count(*) filter (where known_region='ap-northeast-2'),
    'ap-northeast-1',count(*) filter (where known_region='ap-northeast-1'),
    'counts',coalesce((select jsonb_object_agg(outcome,n) from
      (select outcome,count(*) n from outcomes group by outcome) totals),'{}'::jsonb))
from outcomes;
