-- STEP 1 TEST/LIVE order isolation. Candidate only: NOT applied to any database by its author.
-- Additive and replay-safe. No existing RPC body is changed, so every md5(prosrc) checked by
-- REBALL_LIVE_PREFLIGHT_20261211.sql stays identical. Guarded behaviour lives in NEW
-- service-role-only wrappers that call the unchanged functions and then refuse (rolling the
-- whole call back) when the order's payment environment does not match.
--
-- payment_environment: TEST | LIVE | UNKNOWN. Every existing row becomes UNKNOWN (fail closed:
-- not revenue, not shippable, never sent to a payment provider). New orders are stamped by the
-- atomic create-order RPC from the validated server payment environment, never from a request.
-- Legacy rows change only through admin_classify_order_payment_environment_v1 (audited).

alter table public.orders
  add column if not exists payment_environment text not null default 'UNKNOWN';

do $$ begin
  alter table public.orders add constraint orders_payment_environment_check
    check (payment_environment in ('TEST', 'LIVE', 'UNKNOWN'));
exception when duplicate_object then null; end $$;

-- Only the audited functions below may write the column (they set a transaction-local flag).
create or replace function private.orders_payment_environment_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if ((tg_op = 'INSERT' and new.payment_environment <> 'UNKNOWN')
      or (tg_op = 'UPDATE' and new.payment_environment is distinct from old.payment_environment))
     and coalesce(current_setting('reball.payment_environment_write', true), '') <> 'on' then
    raise exception using errcode = '42501', message = 'payment environment is written only by audited server functions';
  end if;
  return new;
end;
$$;
revoke all on function private.orders_payment_environment_guard() from public;

drop trigger if exists orders_payment_environment_guard on public.orders;
create trigger orders_payment_environment_guard
  before insert or update of payment_environment on public.orders
  for each row execute function private.orders_payment_environment_guard();

-- Shared writer. Callers own validation and authorization.
create or replace function private.write_order_payment_environment(
  p_order_id uuid, p_from text, p_to text, p_actor_user_id uuid, p_event jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.order_status;
begin
  perform set_config('reball.payment_environment_write', 'on', true);
  update public.orders set payment_environment = p_to, updated_at = now()
  where id = p_order_id returning status into v_status;
  perform set_config('reball.payment_environment_write', 'off', true);
  insert into public.order_events (order_id, actor_user_id, event_type, from_status, to_status, payload_json)
  values (p_order_id, p_actor_user_id, 'payment_environment_set', v_status, v_status,
    p_event || jsonb_build_object('from', p_from, 'to', p_to));
end;
$$;
revoke all on function private.write_order_payment_environment(uuid, text, text, uuid, jsonb) from public;

-- Compatibility entry point is assertion-only. No age-based classification, even for a
-- legacy writer that created an UNKNOWN row moments ago.
create or replace function public.stamp_order_payment_environment_v1(
  p_order_no text,
  p_key_environment text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
begin
  if p_key_environment is null or p_key_environment not in ('TEST', 'LIVE') then
    raise exception using errcode = '22023', message = 'invalid payment environment';
  end if;
  select * into strict v_order from public.orders where order_no = btrim(p_order_no) for update;
  if v_order.payment_environment = p_key_environment then
    return v_order.payment_environment;
  end if;
  raise exception using errcode = 'RBENV', message = 'order payment environment mismatch';
end;
$$;

-- Atomic provenance: the inner RPC takes the idempotency advisory lock and row lock.
-- Its exact boolean duplicate=false is evidence of insertion in THIS transaction,
-- not age or an Edge pre-read. Any mismatch or audit failure rolls back reservations too.
create or replace function public.create_order_env_v1(
  p_profile_id uuid,
  p_idempotency_key text,
  p_request_fingerprint text,
  p_items jsonb,
  p_address jsonb,
  p_payment_method public.payment_method,
  p_payment_provider public.payment_provider,
  p_guest_token_hash text,
  p_key_environment text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
  v_order public.orders%rowtype;
begin
  if p_key_environment is null or p_key_environment not in ('TEST', 'LIVE')
     or p_payment_provider is null or p_payment_provider not in ('mock','toss_payments')
     or (p_payment_provider = 'mock' and p_key_environment <> 'TEST') then
    raise exception using errcode = '22023', message = 'invalid payment environment';
  end if;
  v_result := public.create_order_v1(p_profile_id, p_idempotency_key, p_request_fingerprint,
    p_items, p_address, p_payment_method, p_payment_provider, p_guest_token_hash);
  select * into strict v_order from public.orders
    where idempotency_key = p_idempotency_key and order_no = v_result ->> 'orderNo' for update;
  if v_result -> 'duplicate' = 'false'::jsonb then
    if v_order.payment_environment is distinct from 'UNKNOWN' then
      raise exception using errcode = 'RBENV', message = 'unexpected new order environment';
    end if;
    perform private.write_order_payment_environment(v_order.id, 'UNKNOWN', p_key_environment,
      p_profile_id, jsonb_build_object('source', 'atomic_server_create'));
  elsif v_result -> 'duplicate' is distinct from 'true'::jsonb
     or v_order.payment_environment is distinct from p_key_environment then
    raise exception using errcode = 'RBENV', message = 'order payment environment mismatch';
  end if;
  return v_result || jsonb_build_object('paymentEnvironment', p_key_environment);
end;
$$;

-- The legacy service_role create RPC remains callable for existing REVIEW compatibility.
-- Freeze old writers and prove effective RPC ACLs before LIVE; never use it in the new Edge.
revoke all on function public.create_order_env_v1(uuid, text, text, jsonb, jsonb, public.payment_method, public.payment_provider, text, text) from public, anon, authenticated;
grant execute on function public.create_order_env_v1(uuid, text, text, jsonb, jsonb, public.payment_method, public.payment_provider, text, text) to service_role;

-- Read-side guard for prepare-payment and payment-confirm: UNKNOWN or another environment fails.
create or replace function public.assert_order_payment_environment_v1(
  p_order_no text,
  p_key_environment text
)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_environment text;
begin
  if p_key_environment is null or p_key_environment not in ('TEST', 'LIVE') then
    raise exception using errcode = '22023', message = 'invalid payment environment';
  end if;
  select payment_environment into v_environment from public.orders where order_no = btrim(p_order_no);
  if v_environment is distinct from p_key_environment then
    raise exception using errcode = 'RBENV', message = 'order payment environment mismatch';
  end if;
  return v_environment;
end;
$$;

-- Owner/payments-manager classification of a legacy order. Idempotent; refuses to move an
-- already TEST/LIVE order unless p_allow_reclassify is explicitly true. Never run by migration.
create or replace function public.admin_classify_order_payment_environment_v1(
  p_actor_user_id uuid,
  p_order_no text,
  p_environment text,
  p_reason text,
  p_allow_reclassify boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
begin
  if p_actor_user_id is null or not (
    private.user_has_role(p_actor_user_id, 'owner_admin')
    or private.user_has_role(p_actor_user_id, 'payments_manager')
  ) then
    raise exception using errcode = '42501', message = 'admin role required';
  end if;
  if p_environment is null or p_environment not in ('TEST', 'LIVE', 'UNKNOWN')
     or length(btrim(coalesce(p_reason, ''))) < 5 or length(p_reason) > 500 then
    raise exception using errcode = '22023', message = 'invalid classification request';
  end if;
  select * into strict v_order from public.orders where order_no = btrim(p_order_no) for update;
  if p_environment = 'LIVE' and v_order.payment_provider is distinct from 'toss_payments' then
    raise exception using errcode = 'RBENV', message = 'order not eligible for LIVE classification';
  end if;
  if v_order.payment_environment = p_environment then
    return jsonb_build_object('orderNo', v_order.order_no, 'paymentEnvironment', p_environment, 'changed', false);
  end if;
  if v_order.payment_environment <> 'UNKNOWN' and not coalesce(p_allow_reclassify, false) then
    raise exception using errcode = 'RBENV', message = 'order already classified; explicit reclassification required';
  end if;
  perform private.write_order_payment_environment(v_order.id, v_order.payment_environment, p_environment,
    p_actor_user_id, jsonb_build_object('source', 'admin_classification', 'reason', left(btrim(p_reason), 500),
      'reclassify', v_order.payment_environment <> 'UNKNOWN'));
  insert into public.admin_audit_logs (actor_user_id, action, table_name, row_pk, old_data, new_data)
  values (p_actor_user_id, 'order_payment_environment_classify', 'orders', v_order.id::text,
    jsonb_build_object('payment_environment', v_order.payment_environment),
    jsonb_build_object('payment_environment', p_environment, 'reason', left(btrim(p_reason), 500)));
  return jsonb_build_object('orderNo', v_order.order_no, 'paymentEnvironment', p_environment, 'changed', true);
end;
$$;

-- Cancellation: the unchanged claim runs first (authorization, idempotent replay), then the
-- order environment must equal the configured server key environment or everything rolls back.
create or replace function public.claim_payment_cancellation_env_v1(
  p_order_no text,
  p_actor_user_id uuid,
  p_guest_token_hash text,
  p_idempotency_key text,
  p_request_hash text,
  p_reason text,
  p_sensitive_request_ciphertext text,
  p_key_environment text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_claim jsonb;
  v_environment text;
begin
  if p_key_environment is null or p_key_environment not in ('TEST', 'LIVE') then
    raise exception using errcode = '22023', message = 'invalid payment environment';
  end if;
  v_claim := public.claim_payment_cancellation_v1(p_order_no, p_actor_user_id, p_guest_token_hash,
    p_idempotency_key, p_request_hash, p_reason, p_sensitive_request_ciphertext);
  select payment_environment into v_environment from public.orders where order_no = btrim(p_order_no);
  if v_environment is distinct from p_key_environment then
    raise exception using errcode = 'RBENV', message = 'order payment environment mismatch';
  end if;
  -- An exhausted attempt awaiting merchant review cannot be bypassed by a
  -- fresh browser idempotency key. The inner claim already holds the row lock.
  if exists (
    select 1 from public.payment_attempts a join public.orders o on o.id=a.order_id
    where o.order_no = btrim(p_order_no) and a.operation='cancel' and a.status='manual_review'
  ) then
    raise exception using errcode = 'RBREV', message = 'cancellation awaiting review';
  end if;
  return v_claim || jsonb_build_object('paymentEnvironment', v_environment);
end;
$$;

-- Shipping: exact runtime match only; p_allow_test=true means TEST exclusively.
-- Preserve the existing RPC signature and delegate authorization/locking to the inner RPC.
create or replace function public.admin_update_shipping_env_v1(
  p_actor_user_id uuid,
  p_order_id uuid,
  p_target_status public.order_status,
  p_shipping_carrier text,
  p_tracking_number text,
  p_allow_test boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
  v_environment text;
begin
  v_result := public.admin_update_shipping_v1(p_actor_user_id, p_order_id, p_target_status,
    p_shipping_carrier, p_tracking_number);
  select payment_environment into v_environment from public.orders where id = p_order_id;
  if p_allow_test is null or v_environment is distinct from (case when p_allow_test then 'TEST' else 'LIVE' end) then
    raise exception using errcode = 'RBENV', message = 'order payment environment is not shippable';
  end if;
  return v_result || jsonb_build_object('paymentEnvironment', v_environment);
end;
$$;

-- Reconciliation: due jobs whose order environment differs from the key (UNKNOWN included) are
-- pushed out one hour with an operator-visible last_reconcile_error, then the unchanged claim
-- runs. Every returned job carries paymentEnvironment for a second check in the Edge function.
create or replace function public.claim_payment_reconciliation_env_v1(
  p_limit integer,
  p_lease_seconds integer,
  p_key_environment text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_jobs jsonb;
begin
  if p_key_environment is null or p_key_environment not in ('TEST', 'LIVE') then
    raise exception using errcode = '22023', message = 'invalid payment environment';
  end if;
  with due as (
    select p.id, o.payment_environment
    from public.payments p
    join public.orders o on o.id = p.order_id
    where p.toss_payment_key is not null
      and p.next_reconcile_at is not null
      and p.next_reconcile_at <= now()
      and (p.reconcile_lease_until is null or p.reconcile_lease_until <= now())
      and o.payment_environment <> p_key_environment
      and (
        o.status in ('payment_auth_started', 'waiting_for_deposit')
        or exists (
          select 1 from public.payment_attempts a
          where a.order_id = o.id and a.operation = 'cancel'
            and a.status in ('started', 'in_progress', 'unknown')
        )
      )
    for update of p skip locked
  )
  update public.payments p
  set next_reconcile_at = now() + interval '1 hour',
      last_reconcile_error = case when due.payment_environment = 'UNKNOWN'
        then 'PAYMENT_ENVIRONMENT_UNKNOWN' else 'PAYMENT_ENVIRONMENT_MISMATCH' end,
      updated_at = now()
  from due
  where p.id = due.id;

  v_jobs := public.claim_payment_reconciliation_v1(p_limit, p_lease_seconds);
  select coalesce(jsonb_agg(e.job || jsonb_build_object('paymentEnvironment', o.payment_environment) order by e.ord), '[]'::jsonb)
  into v_jobs
  from jsonb_array_elements(v_jobs) with ordinality as e(job, ord)
  left join public.orders o on o.order_no = e.job ->> 'orderNo';
  -- READ COMMITTED can admit newly-due rows between the two statements.
  -- Never hand another environment's payment keys or encrypted details to Edge.
  if exists (
    select 1 from jsonb_array_elements(v_jobs) as x(job)
    where x.job ->> 'paymentEnvironment' is distinct from p_key_environment
  ) then
    raise exception using errcode = 'RBENV', message = 'mixed reconciliation claim';
  end if;
  return v_jobs;
end;
$$;

revoke all on function public.stamp_order_payment_environment_v1(text, text) from public, anon, authenticated;
revoke all on function public.assert_order_payment_environment_v1(text, text) from public, anon, authenticated;
revoke all on function public.admin_classify_order_payment_environment_v1(uuid, text, text, text, boolean) from public, anon, authenticated;
revoke all on function public.claim_payment_cancellation_env_v1(text, uuid, text, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.admin_update_shipping_env_v1(uuid, uuid, public.order_status, text, text, boolean) from public, anon, authenticated;
revoke all on function public.claim_payment_reconciliation_env_v1(integer, integer, text) from public, anon, authenticated;
grant execute on function public.stamp_order_payment_environment_v1(text, text) to service_role;
grant execute on function public.assert_order_payment_environment_v1(text, text) to service_role;
grant execute on function public.admin_classify_order_payment_environment_v1(uuid, text, text, text, boolean) to service_role;
grant execute on function public.claim_payment_cancellation_env_v1(text, uuid, text, text, text, text, text, text) to service_role;
grant execute on function public.admin_update_shipping_env_v1(uuid, uuid, public.order_status, text, text, boolean) to service_role;
grant execute on function public.claim_payment_reconciliation_env_v1(integer, integer, text) to service_role;
