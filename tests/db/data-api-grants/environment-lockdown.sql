-- Fresh loopback database only, inside the grants harness transaction.
-- The owner creates synthetic historical rows. All application calls switch role.
do $$
declare
  v_name text;
  v_count integer;
  v_allowed boolean;
begin
  foreach v_name in array array[
    'create_order_v1','claim_payment_cancellation_v1','admin_update_shipping_v1',
    'claim_payment_reconciliation_v1','release_order_reservation_v1',
    'admin_classify_order_payment_environment_v1','claim_payment_confirmation_v1',
    'finalize_payment_confirmation_v1','fail_payment_confirmation_v1',
    'finalize_payment_cancellation_v1','fail_payment_cancellation_v1',
    'mark_payment_cancellation_review_v1','claim_payment_webhook_v1',
    'apply_payment_webhook_v1','mark_payment_webhook_failed_v1','complete_payment_reconciliation_v1',
    'create_order_env_v1','claim_payment_cancellation_env_v1','admin_update_shipping_env_v1',
    'claim_payment_reconciliation_env_v1','claim_payment_confirmation_env_v1',
    'finalize_payment_confirmation_env_v1','fail_payment_confirmation_env_v1',
    'finalize_payment_cancellation_env_v1','fail_payment_cancellation_env_v1',
    'mark_payment_cancellation_review_env_v1','claim_payment_webhook_env_v1',
    'apply_payment_webhook_env_v1','mark_payment_webhook_failed_env_v1',
    'complete_payment_reconciliation_env_v1','verify_reconciliation_retry_env_v1','expire_order_reservations_v1'
  ] loop
    v_allowed := v_name ~ '_env_v1$' or v_name = 'expire_order_reservations_v1';
    select count(*) into v_count from pg_proc
    where pronamespace = 'public'::regnamespace and proname = v_name;
    if v_count <> 1 or exists (
      select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = v_name
      and (has_function_privilege('service_role',oid,'EXECUTE') <> v_allowed
        or has_function_privilege('anon',oid,'EXECUTE')
        or has_function_privilege('authenticated',oid,'EXECUTE') or not prosecdef)
    ) then raise exception 'function or ACL mismatch: %', v_name; end if;
  end loop;
  if exists (
    select 1 from unnest(array['orders','order_items','order_item_snapshots','shipping_snapshots',
      'payment_snapshots','order_events','payments','payment_attempts','payment_events',
      'payment_refunds','inventory_reservations']) t
    cross join unnest(array['anon','authenticated','service_role']) r
    where has_table_privilege(r,'public.'||t,'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER')
       or has_any_column_privilege(r,'public.'||t,'INSERT, UPDATE')
  ) then raise exception 'direct mutation privilege still available'; end if;
end;
$$;

insert into auth.users(id,email) values
  ('81000000-0000-4000-8000-000000000001','operator@example.invalid'),
  ('81000000-0000-4000-8000-000000000002','buyer@example.invalid');
insert into public.user_roles(user_id,role) values
  ('81000000-0000-4000-8000-000000000001','owner_admin');
insert into public.orders(profile_id,order_no,subtotal_krw,total_krw,payment_provider,payment_method,status,payment_status)
select '81000000-0000-4000-8000-000000000002','LOCK-'||env||'-'||kind,10000,10000,
  'toss_payments','card',case when kind = 'QUEUE' then 'payment_auth_started' else 'paid' end::public.order_status,
  case when kind = 'QUEUE' then 'in_progress' else 'done' end::public.payment_status
from unnest(array['TEST','LIVE','UNKNOWN']) env cross join unnest(array['SHIP','REFUND','QUEUE']) kind;
insert into public.payments(order_id,provider,status,toss_payment_key,requested_amount,approved_amount,next_reconcile_at)
select id,'toss_payments',payment_status,'synthetic-'||order_no,10000,10000,
  case when order_no like '%-QUEUE' then now() - interval '1 minute' end
from public.orders where order_no like 'LOCK-%';
do $$
declare
  r record;
begin
  for r in select order_no from public.orders where order_no ~ '^LOCK-(TEST|LIVE)-' loop
    perform public.admin_classify_order_payment_environment_v1(
      '81000000-0000-4000-8000-000000000001', r.order_no, split_part(r.order_no,'-',2),'synthetic fixture');
  end loop;
end;
$$;

set local role service_role;
do $$
declare
  v_owner constant uuid := '81000000-0000-4000-8000-000000000001';
  v_buyer constant uuid := '81000000-0000-4000-8000-000000000002';
  v_env text;
  v_order_id uuid;
  v_allow_test boolean;
  v_jobs jsonb;
  v_job jsonb;
  v_event uuid;
  v_claim jsonb;
  v_order text;
begin
  begin
    update public.orders set status='shipped' where order_no='LOCK-TEST-SHIP';
    raise exception 'service role was able to mutate orders';
  exception when insufficient_privilege then null; end;
  begin
    perform public.admin_classify_order_payment_environment_v1(v_owner,'LOCK-UNKNOWN-SHIP','LIVE','forged service classification');
    raise exception 'service role was able to classify';
  exception when insufficient_privilege then null; end;
  begin
    perform public.admin_update_shipping_v1(v_owner,null,'shipped','Synthetic','FIXT-0001');
    raise exception 'legacy shipping RPC executable';
  exception when insufficient_privilege then null; end;
  perform public.expire_order_reservations_v1(1);

  foreach v_env in array array['TEST','LIVE','UNKNOWN'] loop
    select id into strict v_order_id from public.orders where order_no='LOCK-'||v_env||'-SHIP';
    foreach v_allow_test in array array[null::boolean,true,false] loop
      if (v_env = 'LIVE' and v_allow_test is false) or (v_env = 'TEST' and v_allow_test is true) then continue; end if;
      begin
        perform public.admin_update_shipping_env_v1(v_owner,v_order_id,'shipped','Synthetic','FIXT-0001',v_allow_test);
        raise exception 'shipment escaped environment check';
      exception when sqlstate 'RBENV' then null; end;
      if exists (select 1 from public.orders where id=v_order_id and
            (status <> 'paid' or shipping_carrier is not null or tracking_number is not null or shipped_at is not null))
          or exists (select 1 from public.order_events where order_id=v_order_id and event_type='shipping_status_updated')
      then raise exception 'shipment rollback incomplete'; end if;
    end loop;
    begin
      perform public.admin_update_shipping_env_v1(v_buyer,v_order_id,'shipped','Synthetic','FIXT-0001',v_env='TEST');
      raise exception 'unauthorized buyer shipped an order';
    exception when insufficient_privilege then null; end;
    if v_env <> 'UNKNOWN' then
      perform public.admin_update_shipping_env_v1(v_owner,v_order_id,'shipped','Synthetic','FIXT-0001',v_env='TEST');
      if not exists (select 1 from public.orders where id=v_order_id and status='shipped' and tracking_number='FIXT-0001')
          or (select count(*) from public.order_events where order_id=v_order_id and event_type='shipping_status_updated') <> 1
      then raise exception 'matching shipping failed'; end if;
    end if;

    v_order := 'LOCK-'||v_env||'-REFUND';
    begin
      perform public.claim_payment_cancellation_env_v1(v_order, v_buyer,null,'synthetic-cancel-'||v_env,
        repeat('a',64),'synthetic cancellation',null,case when v_env='LIVE' then 'TEST' else 'LIVE' end);
      raise exception 'cross-environment refund escaped';
    exception when sqlstate 'RBENV' then null; end;
    if exists (select 1 from public.payment_attempts where idempotency_key='synthetic-cancel-'||v_env)
       or exists (select 1 from public.orders where order_no=v_order and status <> 'paid')
       or exists (select 1 from public.payments p join public.orders o on o.id=p.order_id
         where o.order_no=v_order and p.next_reconcile_at is not null)
    then raise exception 'refund rollback incomplete'; end if;
  end loop;

  v_claim := public.claim_payment_cancellation_env_v1('LOCK-TEST-REFUND',v_buyer,null,
    'synthetic-cancel-TEST',repeat('a',64),'synthetic cancellation',null,'TEST');
  if v_claim->>'paymentEnvironment' is distinct from 'TEST' then raise exception 'valid refund claim failed'; end if;
  begin
    perform public.finalize_payment_cancellation_env_v1('LOCK-TEST-REFUND','synthetic-cancel-TEST',
      10000,10000,'synthetic cancellation','{}','LIVE');
    raise exception 'cross-environment refund finalization escaped';
  exception when sqlstate 'RBENV' then null; end;
  perform public.fail_payment_cancellation_env_v1('LOCK-TEST-REFUND','synthetic-cancel-TEST','FIXTURE','synthetic',true,'TEST');

  begin
    perform public.claim_payment_confirmation_env_v1('LOCK-UNKNOWN-QUEUE',v_buyer,null,
      'synthetic-confirm',10000,'synthetic-confirm-key',repeat('f',64),'LIVE');
    raise exception 'UNKNOWN payment confirmation escaped';
  exception when sqlstate 'RBENV' then null; end;
  begin
    perform public.claim_payment_webhook_env_v1('LOCK-TEST-QUEUE','PAYMENT_STATUS_CHANGED','synthetic-hook','{}','LIVE');
    raise exception 'cross-environment webhook claim escaped';
  exception when sqlstate 'RBENV' then null; end;
  v_event := (public.claim_payment_webhook_env_v1('LOCK-TEST-QUEUE','PAYMENT_STATUS_CHANGED',
    'synthetic-hook','{}','TEST')->>'eventId')::uuid;
  begin
    perform public.apply_payment_webhook_env_v1(v_event,'LOCK-TEST-QUEUE','synthetic-LOCK-TEST-QUEUE',
      10000,0,'DONE',null,null,now(),null,null,'{}','LIVE');
    raise exception 'cross-environment webhook application escaped';
  exception when sqlstate 'RBENV' then null; end;
  begin
    perform public.apply_payment_webhook_env_v1(v_event,'LOCK-TEST-QUEUE','synthetic-LOCK-TEST-QUEUE',
      10000,500,'CANCELED',null,null,now(),null,null,'{}','TEST');
    raise exception 'incomplete cancellation accepted as full refund';
  exception when sqlstate '22023' then null; end;
  perform public.mark_payment_webhook_failed_env_v1(v_event,'SYNTHETIC','TEST');

  perform public.claim_payment_cancellation_env_v1('LOCK-LIVE-REFUND',v_buyer,null,
    'synthetic-cancel-LIVE',repeat('a',64),'synthetic cancellation',null,'LIVE');
  perform public.mark_payment_cancellation_review_env_v1('LOCK-LIVE-REFUND','synthetic-cancel-LIVE','SYNTHETIC','LIVE');
  begin
    perform public.claim_payment_cancellation_env_v1('LOCK-LIVE-REFUND',v_buyer,null,
      'synthetic-cancel-NEWKEY',repeat('a',64),'synthetic cancellation',null,'LIVE');
    raise exception 'fresh key bypassed manual review';
  exception when sqlstate 'RBREV' then null; end;
  if exists (select 1 from public.payment_attempts where idempotency_key='synthetic-cancel-NEWKEY') then
    raise exception 'blocked claim persisted'; end if;

  v_jobs := public.claim_payment_reconciliation_env_v1(25,300,'LIVE');
  v_job := v_jobs->0;
  if jsonb_array_length(v_jobs) <> 1 or v_job->>'orderNo' is distinct from 'LOCK-LIVE-QUEUE'
     or v_job->>'paymentEnvironment' is distinct from 'LIVE'
  then raise exception 'mixed reconciliation jobs'; end if;
  if (select count(*) from public.payments where last_reconcile_error in
      ('PAYMENT_ENVIRONMENT_UNKNOWN','PAYMENT_ENVIRONMENT_MISMATCH')
      and next_reconcile_at>now() and reconcile_lease_token is null) <> 2
  then raise exception 'mismatched jobs not deferred'; end if;
  if public.claim_payment_reconciliation_env_v1(25,300,'LIVE') <> '[]'::jsonb then
    raise exception 'active lease claimed twice'; end if;
  begin
    perform public.complete_payment_reconciliation_env_v1((v_job->>'paymentId')::uuid,
      (v_job->>'leaseToken')::uuid,0,null,'TEST');
    raise exception 'cross-environment lease completion escaped';
  exception when sqlstate 'RBENV' then null; end;
  perform public.complete_payment_reconciliation_env_v1((v_job->>'paymentId')::uuid,
    (v_job->>'leaseToken')::uuid,60,'SYNTHETIC_RETRY','LIVE');
  begin
    perform public.complete_payment_reconciliation_env_v1((v_job->>'paymentId')::uuid,
      (v_job->>'leaseToken')::uuid,0,null,'LIVE');
    raise exception 'stale lease accepted';
  exception when sqlstate '40001' then null; end;
end;
$$;
reset role;

-- Synthetic guest and member round trips through the service ACL, including an
-- identical replay after each provider outcome. No external requests are made.
insert into public.brands(id,slug,name)
values ('81000000-0000-4000-8000-000000000003','lock-fixture','Synthetic brand');
insert into public.products(id,brand_id,slug,name,base_price_krw)
values ('81000000-0000-4000-8000-000000000004','81000000-0000-4000-8000-000000000003','lock-fixture','Synthetic product',10000);
insert into public.product_variants(id,product_id,sku,grade,pack_size,price_krw,stock_qty)
values ('81000000-0000-4000-8000-000000000005','81000000-0000-4000-8000-000000000004','LOCK-FIXTURE-SKU','A',10,10000,10);
set local role service_role;
do $$
declare
  v_env text;
  v_actor uuid;
  v_hash text;
  v_order text;
  v_total integer;
  v_result jsonb;
  v_iteration integer;
begin
  foreach v_env in array array['TEST','LIVE'] loop
    v_actor := case when v_env='LIVE' then '81000000-0000-4000-8000-000000000002'::uuid end;
    v_hash := case when v_env='TEST' then repeat('c',64) end;
    v_result := public.create_order_env_v1(v_actor,'lockdown-checkout-'||v_env,repeat('b',64),
      '[{"variantId":"81000000-0000-4000-8000-000000000005","quantity":1}]',
      '{"receiverName":"Synthetic","receiverPhone":"01000000000","zipCode":"12345","roadAddress":"Synthetic address"}',
      'card','toss_payments',v_hash,v_env);
    v_order := v_result->>'orderNo';
    v_total := (v_result->>'totalKrw')::integer;
    if v_order is null or v_total is null or v_total < 10000 then raise exception 'missing checkout'; end if;
    for v_iteration in 1..2 loop
      perform public.claim_payment_confirmation_env_v1(v_order,v_actor,v_hash,'synthetic-key-'||v_env,
        v_total,'lockdown-confirm-'||v_env,repeat('d',64),v_env);
      v_result := public.finalize_payment_confirmation_env_v1(v_order,'lockdown-confirm-'||v_env,
        'synthetic-key-'||v_env,v_total,'DONE','card',null,null,now(),null,null,'{}',v_env);
      if v_result->>'status' is distinct from 'paid'
        or (select stock_qty from public.product_variants where sku='LOCK-FIXTURE-SKU') is distinct from 9
      then raise exception 'confirmation or replay failed'; end if;
    end loop;
    for v_iteration in 1..2 loop
      perform public.claim_payment_cancellation_env_v1(v_order,v_actor,v_hash,
        'lockdown-cancel-'||v_env,repeat('e',64),'synthetic refund',null,v_env);
      v_result := public.finalize_payment_cancellation_env_v1(v_order,'lockdown-cancel-'||v_env,
        v_total,v_total,'synthetic refund','{}',v_env);
      if v_result->>'status' is distinct from 'canceled'
        or (select stock_qty from public.product_variants where sku='LOCK-FIXTURE-SKU') is distinct from 10
        or (select count(*) from public.payment_refunds r join public.payments p on p.id=r.payment_id
          join public.orders o on o.id=p.order_id where o.order_no=v_order and r.cancel_amount=v_total) <> 1
      then raise exception 'cancellation or replay failed'; end if;
    end loop;
  end loop;
end;
$$;
reset role;

-- Reuse this transaction's synthetic attempts to exercise DB-clock fencing.
update public.payment_attempts set status='unknown', reconcile_attempts=3
  where idempotency_key='synthetic-cancel-LIVE';
update public.payments p set reconcile_lease_token='81000000-0000-4000-8000-000000000009',
  reconcile_lease_until=clock_timestamp()+interval '5 minutes'
  from public.orders o where o.id=p.order_id and o.order_no='LOCK-LIVE-REFUND';
set local role service_role;
do $$
declare
  v_id uuid := (select p.id from public.payments p join public.orders o on o.id=p.order_id where o.order_no='LOCK-LIVE-REFUND');
  v_lease uuid := '81000000-0000-4000-8000-000000000009';
begin
  if not public.verify_reconciliation_retry_env_v1(v_id,v_lease,'synthetic-cancel-LIVE','LIVE')
    or public.verify_reconciliation_retry_env_v1(v_id,v_lease,'synthetic-cancel-LIVE','TEST')
    or public.verify_reconciliation_retry_env_v1(v_id,gen_random_uuid(),'synthetic-cancel-LIVE','LIVE')
    or public.verify_reconciliation_retry_env_v1(v_id,v_lease,'other-key','LIVE')
  then raise exception 'retry lease binding failed'; end if;
end;
$$;
reset role;
update public.payments set reconcile_lease_until=clock_timestamp()+interval '10 seconds'
where reconcile_lease_token='81000000-0000-4000-8000-000000000009';
do $$ begin
  if exists (select from public.payments where
      public.verify_reconciliation_retry_env_v1(id,reconcile_lease_token,'synthetic-cancel-LIVE','LIVE')) then
    raise exception 'nearly expired lease accepted'; end if;
end $$;
