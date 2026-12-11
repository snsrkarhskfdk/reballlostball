-- The fresh, loopback-only grants harness wraps both scheduler fixtures in a
-- single rollback. Abort before any dispatch if real network extensions exist.
do $$ begin
  if current_database() !~ '^reball_grants_[a-z0-9_]+$' or
     exists(select from pg_extension where extname in ('pg_net','pg_cron','supabase_vault'))
     or to_regnamespace('net') is not null then
    raise exception 'Inert infrastructure required';
  end if;
  if exists (select from cron.job where jobname='reball-payment-reconciliation') or
     not exists (select from cron.job where jobname='reball-expire-order-reservations') then
    raise exception 'Migration must disarm only the historical HTTP schedule';
  end if;
end $$;
create schema net;
-- Treat queue readers as untrusted. The inert double records only the public ID.
create table net.http_request_queue(dispatch_id uuid);
grant usage on schema net to anon, authenticated, service_role;
grant select,update on net.http_request_queue to anon, authenticated, service_role;
create table net._http_response(
  id bigint, status_code integer default 200, timed_out boolean, error_msg text,
  headers jsonb default '{"X-SB-Edge-Region":"ap-northeast-2"}',
  content text default '{"claimed":0,"reconciled":0,"deferred":0,"failed":0}',
  created timestamptz default now()
);
create table cron.job_run_details (
  jobid bigint, runid bigint, status text, start_time timestamptz, end_time timestamptz
);
create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds integer)
returns bigint language plpgsql as $$
begin
  if url is distinct from 'https://aohziyemqxfhpbbqpicx.supabase.co/functions/v1/reconcile-payments'
    or headers is distinct from '{"Content-Type":"application/json","x-region":"ap-northeast-2"}'::jsonb
    or (body - 'dispatchId') is distinct from '{"schedulerProjectRef":"aohziyemqxfhpbbqpicx","schedulerEnvironment":"TEST","limit":3}'::jsonb
    or coalesce(body->>'dispatchId','') !~ '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$'
    or timeout_milliseconds is distinct from 75000 then
    raise exception 'Unbound synthetic request';
  end if;
  insert into net.http_request_queue(dispatch_id) values ((body->>'dispatchId')::uuid);
  if current_setting('fixture.enqueue_error',true) = 'on' then
    raise exception using errcode='RBERR',message='Inert enqueue failure';
  end if;
  return 101;
end $$;
do $$
declare
  v_cluster bigint := (select system_identifier from pg_catalog.pg_control_system());
  v_ref text := 'aohziyemqxfhpbbqpicx';
  v_bad record;
  v_command text;
  v_request bigint;
begin
  if exists (select from unnest(array['anon','authenticated','service_role']) r
    where has_function_privilege(r,'private.activate_reconciliation_v1(text,text,bigint)','EXECUTE')
       or has_function_privilege(r,'private.dispatch_reconciliation_v1(text,text,bigint,text)','EXECUTE')
       or has_function_privilege(r,'private.check_reconcile_target_v1(text,text,bigint)','EXECUTE')
       or has_function_privilege(r,'public.payment_reconcile_scheduler_secret_hash_v1()','EXECUTE')
       or has_function_privilege(r,'public.consume_reconcile_dispatch_v1(uuid,text,text)','EXECUTE') <> (r='service_role')
       or has_table_privilege(r,'private.reconcile_requests','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')) then
    raise exception 'Scheduler access leaked to API roles';
  end if;
  for v_bad in select * from (values
     (v_ref,'LIVE',v_cluster),('qbftalhhyfcndanrcwpy','TEST',v_cluster),
     ('unknown','TEST',v_cluster),(null,'TEST',v_cluster),
     (v_ref,null,v_cluster),(v_ref,'UNKNOWN',v_cluster),
     (v_ref,'TEST',null),(v_ref,'TEST',v_cluster-1)
  ) as t(ref,env,cluster_id) loop
    begin
      perform private.activate_reconciliation_v1(v_bad.ref,v_bad.env,v_bad.cluster_id);
      raise exception 'Unverified target activated';
    exception when sqlstate 'RBENV' then null;
    end;
  end loop;
  delete from vault.decrypted_secrets;
  perform private.activate_reconciliation_v1(v_ref,'TEST',v_cluster);
  select command into strict v_command from cron.job where jobname='reball-payment-reconciliation';
  if v_command like '%http%' or v_command like '%secret%' or exists(select from private.reconcile_requests) then
    raise exception 'Activation leaked data or dispatched immediately';
  end if;
  begin
    perform private.dispatch_reconciliation_v1(v_ref,'TEST',v_cluster-1,'ap-northeast-2');
    raise exception 'Logical restore dispatched';
  exception when sqlstate 'RBENV' then null;
  end;
  begin
    perform set_config('fixture.enqueue_error','on',true);
    execute v_command;
    raise exception 'Failed enqueue did not roll back';
  exception when sqlstate 'RBERR' then null;
  end;
  if exists(select from private.reconcile_requests) or exists(select from net.http_request_queue) then
    raise exception 'Failed enqueue left work behind';
  end if;
  execute v_command into v_request;
  if v_request is distinct from 101 or (select count(*) from private.reconcile_requests where request_id=101)<>1 then
    raise exception 'Ledger did not match synthetic request';
  end if;
  begin
    execute v_command;
    raise exception 'Duplicate request ID accepted';
  exception when unique_violation then null;
  end;
  if (select count(*) from net.http_request_queue)<>1 then raise exception 'Orphan queue work'; end if;
end $$;

-- A queue observer can submit the ID, never mint additional or cross-scope work.
set local role service_role;
do $$
declare
  v_ref text := 'aohziyemqxfhpbbqpicx';
  v_id uuid := (select dispatch_id from net.http_request_queue);
begin
  if public.consume_reconcile_dispatch_v1(v_id,v_ref,'LIVE')
    or public.consume_reconcile_dispatch_v1(v_id,'qbftalhhyfcndanrcwpy','LIVE')
    or public.consume_reconcile_dispatch_v1(v_id,null,'TEST')
    or public.consume_reconcile_dispatch_v1(null,v_ref,'TEST')
    or public.consume_reconcile_dispatch_v1(gen_random_uuid(),v_ref,'TEST') then
    raise exception 'Unknown or crossed intent accepted';
  end if;
  if public.consume_reconcile_dispatch_v1(v_id,v_ref,'TEST') is distinct from true then
    raise exception 'Valid intent rejected';
  end if;
  if public.consume_reconcile_dispatch_v1(v_id,v_ref,'TEST') is distinct from false then
    raise exception 'Consumed intent replayed';
  end if;
end $$;
reset role;
do $$
declare
  v_id uuid := (select dispatch_id from net.http_request_queue);
  v_ref text := 'aohziyemqxfhpbbqpicx';
  v_cluster bigint := (select system_identifier from pg_catalog.pg_control_system());
begin
  if not exists(select from private.reconcile_requests where dispatch_id=v_id and consumed_at is not null and batch_limit=3) then
    raise exception 'One-shot consumption not recorded';
  end if;
  begin
    update private.reconcile_requests set batch_limit=4;
    raise exception 'Batch limit changed';
  exception when check_violation then null;
  end;
  update private.reconcile_requests set consumed_at=null,submitted_at=clock_timestamp()-interval '90 seconds';
  if public.consume_reconcile_dispatch_v1(v_id,v_ref,'TEST') then raise exception 'Expired intent accepted'; end if;
  update private.reconcile_requests set submitted_at=clock_timestamp()+interval '90 seconds';
  if public.consume_reconcile_dispatch_v1(v_id,v_ref,'TEST') then raise exception 'Future intent accepted'; end if;
  update private.reconcile_requests set submitted_at=clock_timestamp(),cluster_id=v_cluster-1;
  if public.consume_reconcile_dispatch_v1(v_id,v_ref,'TEST') then raise exception 'Cloned intent accepted'; end if;
  update private.reconcile_requests set cluster_id=v_cluster;
end $$;
