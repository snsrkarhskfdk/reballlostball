-- CUTOVER ONLY. This migration stops the legacy HTTP job and installs the owner-only
-- replacement. It neither activates the replacement nor cancels requests already queued.
-- Isolate cron AND outbound traffic BEFORE replaying any history or restoring a clone.
-- See CUTOVER_AND_ROLLBACK_PLAN_20261211_KO.md. Never infer a project from a DB name.
-- Before activation, verify the project ref in Dashboard and use its separate trusted
-- SQL session to obtain the cluster ID via SELECT system_identifier FROM pg_control_system().
-- Check has_function_privilege(current_user, 'pg_catalog.pg_control_system()', 'EXECUTE')
-- as the future job owner. Failure or ambiguous identity = STOP, do not add privileges.
-- Retire the legacy scheduler credential and verify the matching Edge before activation.
-- The shared pg_net queue may be readable or mutable. Never place secrets in it.
-- After approval only, call private.activate_reconciliation_v1(ref, environment, verified_id).
-- To stop new submissions use cron.unschedule('reball-payment-reconciliation') as owner.
-- Check outstanding leases/requests separately. Never roll LIVE credentials back to TEST.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'reball-payment-reconciliation') then
    perform cron.unschedule('reball-payment-reconciliation');
    if exists (select 1 from cron.job where jobname = 'reball-payment-reconciliation') then
      raise exception 'Legacy reconciliation schedule still present';
    end if;
  end if;
end $$;

revoke all on function public.payment_reconcile_scheduler_secret_hash_v1()
  from public, anon, authenticated, service_role;

-- The UUID is an observable reference to work pre-authorized by the owner. A queue
-- reader could race the delivery or disrupt it but cannot mint additional work,
-- choose an order, raise the fixed limit, change the target or reuse a dispatch.
create table private.reconcile_requests (
  request_id bigint primary key check (request_id > 0),
  dispatch_id uuid not null unique,
  project_ref text not null,
  environment text not null check (environment in ('TEST','LIVE')),
  cluster_id bigint not null,
  batch_limit smallint not null default 3 check (batch_limit = 3),
  submitted_at timestamptz not null default clock_timestamp(),
  consumed_at timestamptz,
  check (consumed_at is null or
    (consumed_at >= submitted_at and consumed_at < submitted_at + interval '90 seconds'))
);
alter table private.reconcile_requests enable row level security;
revoke all on private.reconcile_requests from public, anon, authenticated, service_role;

-- The ID must come from the independently authenticated project inventory, never a
-- subquery on the candidate DB. Recheck every tick to reject logical restores elsewhere.
-- Physical clones can share this ID: an egress fence is still mandatory for clones.
create or replace function private.check_reconcile_target_v1(
  p_ref text, p_environment text, p_cluster_id bigint
) returns void language plpgsql security invoker set search_path = '' as $$
begin
  if (case p_environment
        when 'TEST' then p_ref = 'aohziyemqxfhpbbqpicx'
        when 'LIVE' then p_ref = 'qbftalhhyfcndanrcwpy'
        else false
      end) is not true or p_cluster_id is null or
      p_cluster_id is distinct from (select system_identifier from pg_catalog.pg_control_system()) then
    raise exception using errcode = 'RBENV', message = 'Reconciliation destination not verified';
  end if;
end $$;
revoke all on function private.check_reconcile_target_v1(text,text,bigint) from public, anon, authenticated, service_role;

create or replace function private.dispatch_reconciliation_v1(
  p_ref text, p_environment text, p_cluster_id bigint, p_region text
) returns bigint language plpgsql security invoker set search_path = '' as $$
declare
  v_request_id bigint;
  v_dispatch_id uuid := gen_random_uuid();
begin
  perform private.check_reconcile_target_v1(p_ref, p_environment, p_cluster_id);
  if p_region is distinct from 'ap-northeast-2' then
    raise exception using errcode = 'RBENV', message = 'Invalid reconciliation region';
  end if;
  delete from private.reconcile_requests where submitted_at < now() - interval '24 hours';
  -- pg_net dispatches after commit. A ledger insert error also rolls back the enqueue.
  v_request_id := net.http_post(
    url := 'https://' || p_ref || '.supabase.co/functions/v1/reconcile-payments',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-region', 'ap-northeast-2'
    ),
    body := jsonb_build_object('limit', 3, 'dispatchId', v_dispatch_id,
      'schedulerProjectRef', p_ref, 'schedulerEnvironment', p_environment),
    timeout_milliseconds := 75000
  );
  insert into private.reconcile_requests(request_id, dispatch_id, project_ref, environment, cluster_id)
    values (v_request_id, v_dispatch_id, p_ref, p_environment, p_cluster_id);
  return v_request_id;
end $$;
revoke all on function private.dispatch_reconciliation_v1(text,text,bigint,text) from public, anon, authenticated, service_role;

-- Invoke manually only after the owner verifies destination, credentials and Edge runtime.
-- This is intentionally not a public RPC and is never called by the migration.
create or replace function private.activate_reconciliation_v1(
  p_ref text, p_environment text, p_cluster_id bigint
) returns bigint language plpgsql security invoker set search_path = '' as $$
begin
  perform private.check_reconcile_target_v1(p_ref, p_environment, p_cluster_id);
  if exists (select 1 from cron.job where jobname = 'reball-payment-reconciliation') then
    raise exception 'Reconciliation already scheduled; review and stop first';
  end if;
  return cron.schedule(
    'reball-payment-reconciliation', '*/2 * * * *',
    format('select private.dispatch_reconciliation_v1(%L, %L, %L::bigint, %L)',
      p_ref, p_environment, p_cluster_id, 'ap-northeast-2')
  );
end $$;
revoke all on function private.activate_reconciliation_v1(text,text,bigint) from public, anon, authenticated, service_role;


-- A single conditional UPDATE makes concurrent replays mutually exclusive. A failed
-- Edge claim after consumption waits for the next scheduled tick, never a retry of
-- this dispatch. No caller-controlled amounts, orders or batch size are accepted.
create or replace function public.consume_reconcile_dispatch_v1(
  p_dispatch_id uuid, p_project_ref text, p_environment text
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_cluster_id bigint := (select system_identifier from pg_catalog.pg_control_system());
begin
  perform private.check_reconcile_target_v1(p_project_ref, p_environment, v_cluster_id);
  update private.reconcile_requests
    set consumed_at = clock_timestamp()
    where dispatch_id = p_dispatch_id and project_ref = p_project_ref
      and environment = p_environment and cluster_id = v_cluster_id and batch_limit = 3
      and consumed_at is null and submitted_at <= clock_timestamp()
      and submitted_at > clock_timestamp() - interval '90 seconds';
  return found;
exception when sqlstate 'RBENV' or check_violation then
  return false;
end $$;
revoke all on function public.consume_reconcile_dispatch_v1(uuid,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.consume_reconcile_dispatch_v1(uuid,text,text) to service_role;
