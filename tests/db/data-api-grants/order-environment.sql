-- Synthetic only. Run via scripts/test-data-api-grants.mjs, which requires a
-- fresh loopback reball_grants_* database, wraps this file in BEGIN/ROLLBACK,
-- and uses inert cron/net/Vault doubles. No hosted or provider access.
insert into public.brands(id,slug,name)
values ('71000000-0000-4000-8000-000000000001','env-fixture-brand','Synthetic brand');
insert into public.products(id,brand_id,slug,name,base_price_krw)
values ('71000000-0000-4000-8000-000000000002','71000000-0000-4000-8000-000000000001','env-fixture-product','Synthetic product',10000);
insert into public.product_variants(id,product_id,sku,grade,pack_size,price_krw,stock_qty)
values ('71000000-0000-4000-8000-000000000003','71000000-0000-4000-8000-000000000002','ENV-FIXTURE-SKU','A',10,10000,10);

do $$
declare
  v_items constant jsonb := '[{"variantId":"71000000-0000-4000-8000-000000000003","quantity":1}]';
  v_address constant jsonb := '{"receiverName":"Synthetic","receiverPhone":"01000000000","zipCode":"12345","roadAddress":"Synthetic address"}';
  v_fingerprint constant text := repeat('a',64);
  v_hash constant text := repeat('b',64);
  v_test jsonb;
  v_live jsonb;
  v_legacy jsonb;
  v_retry jsonb;
  v_age integer;
  v_env text;
begin
  v_test := public.create_order_env_v1(null,'env-fixture-test-001',v_fingerprint,v_items,v_address,'card','toss_payments',v_hash,'TEST');
  v_live := public.create_order_env_v1(null,'env-fixture-live-001',v_fingerprint,v_items,v_address,'card','toss_payments',repeat('c',64),'LIVE');
  if v_test->'duplicate' is distinct from 'false'::jsonb or v_test->>'paymentEnvironment' is distinct from 'TEST'
     or v_live->'duplicate' is distinct from 'false'::jsonb or v_live->>'paymentEnvironment' is distinct from 'LIVE' then
    raise exception 'fresh classification failed';
  end if;
  if (select payment_environment from public.orders where order_no=v_test->>'orderNo') is distinct from 'TEST'
     or (select payment_environment from public.orders where order_no=v_live->>'orderNo') is distinct from 'LIVE' then
    raise exception 'persisted environment mismatch';
  end if;
  -- Lost response simulated by repeating the exact call, with no second reservation.
  v_retry := public.create_order_env_v1(null,'env-fixture-test-001',v_fingerprint,v_items,v_address,'card','toss_payments',v_hash,'TEST');
  if v_retry->'duplicate' is distinct from 'true'::jsonb or v_retry->>'orderNo' is distinct from v_test->>'orderNo' then
    raise exception 'same-environment idempotency failed';
  end if;
  if public.assert_order_payment_environment_v1(v_test->>'orderNo','TEST') is distinct from 'TEST' then
    raise exception 'same-environment recovery assertion failed';
  end if;
  begin
    perform public.create_order_env_v1(null,'env-fixture-test-001',v_fingerprint,v_items,v_address,'card','toss_payments',v_hash,'LIVE');
    raise exception 'cross-environment replay accepted';
  exception when sqlstate 'RBENV' then null;
  end;
  begin
    perform public.assert_order_payment_environment_v1(v_test->>'orderNo','LIVE');
    raise exception 'cross-environment read-side recovery accepted';
  exception when sqlstate 'RBENV' then null;
  end;
  begin
    perform public.create_order_env_v1(null,'env-fixture-bad-0001',v_fingerprint,v_items,v_address,'card','mock',v_hash,'LIVE');
    raise exception 'LIVE mock accepted';
  exception when sqlstate '22023' then null;
  end;
  -- Legacy writer remains callable during REVIEW compatibility. Its UNKNOWN row
  -- must NOT be relabeled by the old stamp or the new wrapper, even at age zero.
  v_legacy := public.create_order_v1(null,'env-fixture-legacy-1',v_fingerprint,v_items,v_address,'card','toss_payments',repeat('d',64));
  foreach v_age in array array[0,14,15,16] loop
    update public.orders set created_at=now()-make_interval(mins=>v_age)
      where order_no=v_legacy->>'orderNo';
    foreach v_env in array array['TEST','LIVE'] loop
      begin
        perform public.create_order_env_v1(null,'env-fixture-legacy-1',v_fingerprint,v_items,v_address,'card','toss_payments',repeat('d',64),v_env);
        raise exception 'legacy UNKNOWN wrapper replay accepted at age %',v_age;
      exception when sqlstate 'RBENV' then null;
      end;
      begin
        perform public.stamp_order_payment_environment_v1(v_legacy->>'orderNo',v_env);
        raise exception 'legacy UNKNOWN stamp accepted at age %',v_age;
      exception when sqlstate 'RBENV' then null;
      end;
    end loop;
  end loop;
  if (select payment_environment from public.orders where order_no=v_legacy->>'orderNo') is distinct from 'UNKNOWN' then
    raise exception 'legacy classification changed';
  end if;
  if (select stock_qty from public.product_variants where sku='ENV-FIXTURE-SKU') is distinct from 7 then
    raise exception 'retry consumed inventory twice';
  end if;
  if (select count(*) from public.inventory_reservations where variant_id='71000000-0000-4000-8000-000000000003') <> 3
     or (select count(*) from public.order_events where event_type='payment_environment_set' and order_id in
        (select id from public.orders where idempotency_key like 'env-fixture-%')) <> 2 then
    raise exception 'reservation/audit duplication or omission';
  end if;
end;
$$;

-- Force an error AFTER stock, order, payment and reservation inserts, exactly at
-- the final audit write. The enclosing PL/pgSQL exception block must roll back
-- every effect of create_order_env_v1, including the environment UPDATE.
create function private.test_fail_environment_audit()
returns trigger language plpgsql set search_path='' as $$
begin
  if new.event_type='payment_environment_set' then
    raise exception using errcode='RBFIX',message='synthetic audit failure';
  end if;
  return new;
end;
$$;
create trigger test_fail_environment_audit before insert on public.order_events
  for each row execute function private.test_fail_environment_audit();

do $$
declare
  v_before bigint[];
  v_after bigint[];
begin
  select array[(select count(*) from public.orders),
    (select count(*) from public.payments),(select count(*) from public.inventory_reservations),
    (select count(*) from public.order_items),(select count(*) from public.order_item_snapshots),
    (select count(*) from public.shipping_snapshots),(select count(*) from public.payment_snapshots),
    (select count(*) from public.order_events)] into v_before;
  begin
    perform public.create_order_env_v1(null,'env-fixture-audit-01',repeat('a',64),
      '[{"variantId":"71000000-0000-4000-8000-000000000003","quantity":1}]',
      '{"receiverName":"Synthetic","receiverPhone":"01000000000","zipCode":"12345","roadAddress":"Synthetic address"}',
      'card','toss_payments',repeat('e',64),'TEST');
    raise exception 'forced audit failure did not abort';
  exception when sqlstate 'RBFIX' then null;
  end;
  select array[(select count(*) from public.orders),
    (select count(*) from public.payments),(select count(*) from public.inventory_reservations),
    (select count(*) from public.order_items),(select count(*) from public.order_item_snapshots),
    (select count(*) from public.shipping_snapshots),(select count(*) from public.payment_snapshots),
    (select count(*) from public.order_events)] into v_after;
  if v_before is distinct from v_after
     or (select stock_qty from public.product_variants where sku='ENV-FIXTURE-SKU') is distinct from 7
     or exists (select 1 from public.orders where idempotency_key='env-fixture-audit-01') then
    raise exception 'atomic rollback failed';
  end if;
end;
$$;
-- The runner rolls back this entire transaction, including the trigger/function.
