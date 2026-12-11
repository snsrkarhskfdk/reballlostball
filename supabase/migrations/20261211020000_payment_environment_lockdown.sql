-- CUTOVER ONLY. This intentionally rejects old writers. Do not install under REVIEW.
-- First freeze checkout/admin mutations and schedulers; drain active requests, leases and
-- reservations. Deploy together with the matching Edge bundles in an approved window.
-- The base functions stay unchanged. Only their SECURITY DEFINER callers and the owner
-- can execute them. Service-key calls must now bind each mutation to a known environment.
-- No existing order is classified or changed here.
--
-- Never expose classification via a service-key API. The database owner can still call
-- the audited classifier in a separately approved offline maintenance transaction.
revoke all on function public.admin_classify_order_payment_environment_v1(uuid, text, text, text, boolean) from public, anon, authenticated, service_role;
revoke all on function private.write_order_payment_environment(uuid, text, text, uuid, jsonb) from public, anon, authenticated, service_role;
revoke all on function private.orders_payment_environment_guard() from public, anon, authenticated, service_role;

-- Data API callers in this release read these tables, but all writes use definer RPCs.
-- Includes TRUNCATE and TRIGGER on legacy installations with broader default grants.
revoke insert, update, delete, truncate, trigger on
  public.orders, public.order_items, public.order_item_snapshots,
  public.shipping_snapshots, public.payment_snapshots, public.order_events,
  public.payments, public.payment_attempts, public.payment_events,
  public.payment_refunds, public.inventory_reservations
  from public, anon, authenticated, service_role;

-- Already wrapped in 20261211010000. Keep the bounded expiry sweep callable; its
-- unbounded release helper must not be exposed to the API directly.
revoke all on function public.create_order_v1(uuid, text, text, jsonb, jsonb, public.payment_method, public.payment_provider, text) from public, anon, authenticated, service_role;
revoke all on function public.claim_payment_cancellation_v1(text, uuid, text, text, text, text, text) from public, anon, authenticated, service_role;
revoke all on function public.admin_update_shipping_v1(uuid, uuid, public.order_status, text, text) from public, anon, authenticated, service_role;
revoke all on function public.claim_payment_reconciliation_v1(integer, integer) from public, anon, authenticated, service_role;
revoke all on function public.release_order_reservation_v1(uuid, text, public.order_status, public.payment_status, boolean) from public, anon, authenticated, service_role;

-- stamp_order_payment_environment_v1 is assertion-only and locks the matching
-- order FOR UPDATE until the inner operation completes. Reject NULL and UNKNOWN.

create or replace function public.claim_payment_confirmation_env_v1(
  p_order_no text,
  p_actor_user_id uuid,
  p_guest_token_hash text,
  p_payment_key text,
  p_amount integer,
  p_idempotency_key text,
  p_request_hash text,
  p_key_environment text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.stamp_order_payment_environment_v1(p_order_no, p_key_environment);
  return public.claim_payment_confirmation_v1(
    p_order_no, p_actor_user_id, p_guest_token_hash, p_payment_key,
    p_amount, p_idempotency_key, p_request_hash);
end;
$$;
revoke all on function public.claim_payment_confirmation_v1(text, uuid, text, text, integer, text, text) from public, anon, authenticated, service_role;
revoke all on function public.claim_payment_confirmation_env_v1(text, uuid, text, text, integer, text, text, text) from public, anon, authenticated;
grant execute on function public.claim_payment_confirmation_env_v1(text, uuid, text, text, integer, text, text, text) to service_role;

create or replace function public.finalize_payment_confirmation_env_v1(
  p_order_no text,
  p_idempotency_key text,
  p_payment_key text,
  p_amount integer,
  p_provider_status text,
  p_method public.payment_method,
  p_transaction_id text,
  p_approval_no text,
  p_approved_at timestamptz,
  p_webhook_secret_hash text,
  p_virtual_due_at timestamptz,
  p_safe_payload jsonb,
  p_key_environment text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.stamp_order_payment_environment_v1(p_order_no, p_key_environment);
  return public.finalize_payment_confirmation_v1(
    p_order_no, p_idempotency_key, p_payment_key, p_amount,
    p_provider_status, p_method, p_transaction_id, p_approval_no,
    p_approved_at, p_webhook_secret_hash, p_virtual_due_at, p_safe_payload);
end;
$$;
revoke all on function public.finalize_payment_confirmation_v1(text, text, text, integer, text, public.payment_method, text, text, timestamptz, text, timestamptz, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.finalize_payment_confirmation_env_v1(text, text, text, integer, text, public.payment_method, text, text, timestamptz, text, timestamptz, jsonb, text) from public, anon, authenticated;
grant execute on function public.finalize_payment_confirmation_env_v1(text, text, text, integer, text, public.payment_method, text, text, timestamptz, text, timestamptz, jsonb, text) to service_role;

create or replace function public.fail_payment_confirmation_env_v1(
  p_order_no text,
  p_idempotency_key text,
  p_error_code text,
  p_safe_error text,
  p_definitive boolean,
  p_expired boolean,
  p_key_environment text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.stamp_order_payment_environment_v1(p_order_no, p_key_environment);
  return public.fail_payment_confirmation_v1(
    p_order_no, p_idempotency_key, p_error_code, p_safe_error,
    p_definitive, p_expired);
end;
$$;
revoke all on function public.fail_payment_confirmation_v1(text, text, text, text, boolean, boolean) from public, anon, authenticated, service_role;
revoke all on function public.fail_payment_confirmation_env_v1(text, text, text, text, boolean, boolean, text) from public, anon, authenticated;
grant execute on function public.fail_payment_confirmation_env_v1(text, text, text, text, boolean, boolean, text) to service_role;

create or replace function public.finalize_payment_cancellation_env_v1(
  p_order_no text,
  p_idempotency_key text,
  p_cancel_amount integer,
  p_expected_canceled_total integer,
  p_reason text,
  p_safe_payload jsonb,
  p_key_environment text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.stamp_order_payment_environment_v1(p_order_no, p_key_environment);
  return public.finalize_payment_cancellation_v1(
    p_order_no, p_idempotency_key, p_cancel_amount, p_expected_canceled_total,
    p_reason, p_safe_payload);
end;
$$;
revoke all on function public.finalize_payment_cancellation_v1(text, text, integer, integer, text, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.finalize_payment_cancellation_env_v1(text, text, integer, integer, text, jsonb, text) from public, anon, authenticated;
grant execute on function public.finalize_payment_cancellation_env_v1(text, text, integer, integer, text, jsonb, text) to service_role;

create or replace function public.fail_payment_cancellation_env_v1(
  p_order_no text,
  p_idempotency_key text,
  p_error_code text,
  p_safe_error text,
  p_definitive boolean,
  p_key_environment text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.stamp_order_payment_environment_v1(p_order_no, p_key_environment);
  return public.fail_payment_cancellation_v1(
    p_order_no, p_idempotency_key, p_error_code, p_safe_error,
    p_definitive);
end;
$$;
revoke all on function public.fail_payment_cancellation_v1(text, text, text, text, boolean) from public, anon, authenticated, service_role;
revoke all on function public.fail_payment_cancellation_env_v1(text, text, text, text, boolean, text) from public, anon, authenticated;
grant execute on function public.fail_payment_cancellation_env_v1(text, text, text, text, boolean, text) to service_role;

create or replace function public.mark_payment_cancellation_review_env_v1(
  p_order_no text,
  p_idempotency_key text,
  p_error_code text,
  p_key_environment text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.stamp_order_payment_environment_v1(p_order_no, p_key_environment);
  return public.mark_payment_cancellation_review_v1(
    p_order_no, p_idempotency_key, p_error_code);
end;
$$;
revoke all on function public.mark_payment_cancellation_review_v1(text, text, text) from public, anon, authenticated, service_role;
revoke all on function public.mark_payment_cancellation_review_env_v1(text, text, text, text) from public, anon, authenticated;
grant execute on function public.mark_payment_cancellation_review_env_v1(text, text, text, text) to service_role;

create or replace function public.claim_payment_webhook_env_v1(
  p_order_no text,
  p_event_type text,
  p_dedupe_key text,
  p_safe_payload jsonb,
  p_key_environment text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.stamp_order_payment_environment_v1(p_order_no, p_key_environment);
  return public.claim_payment_webhook_v1(
    p_order_no, p_event_type, p_dedupe_key, p_safe_payload);
end;
$$;
revoke all on function public.claim_payment_webhook_v1(text, text, text, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.claim_payment_webhook_env_v1(text, text, text, jsonb, text) from public, anon, authenticated;
grant execute on function public.claim_payment_webhook_env_v1(text, text, text, jsonb, text) to service_role;

create or replace function public.apply_payment_webhook_env_v1(
  p_event_id uuid,
  p_order_no text,
  p_payment_key text,
  p_amount integer,
  p_canceled_amount integer,
  p_provider_status text,
  p_transaction_id text,
  p_approval_no text,
  p_approved_at timestamptz,
  p_virtual_due_at timestamptz,
  p_webhook_secret_hash text,
  p_safe_payload jsonb,
  p_key_environment text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.stamp_order_payment_environment_v1(p_order_no, p_key_environment);
  -- The inner RPC books the entire requested amount for CANCELED. Do not
  -- infer that amount when the provider ledger is absent or disagrees.
  if upper(btrim(p_provider_status)) = 'CANCELED' and
      (p_amount is null or p_amount < 1 or p_canceled_amount is distinct from p_amount) then
    raise exception using errcode = '22023', message = 'cancellation total mismatch';
  end if;
  return public.apply_payment_webhook_v1(
    p_event_id, p_order_no, p_payment_key, p_amount,
    p_canceled_amount, p_provider_status, p_transaction_id, p_approval_no,
    p_approved_at, p_virtual_due_at, p_webhook_secret_hash, p_safe_payload);
end;
$$;
revoke all on function public.apply_payment_webhook_v1(uuid, text, text, integer, integer, text, text, text, timestamptz, timestamptz, text, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.apply_payment_webhook_env_v1(uuid, text, text, integer, integer, text, text, text, timestamptz, timestamptz, text, jsonb, text) from public, anon, authenticated;
grant execute on function public.apply_payment_webhook_env_v1(uuid, text, text, integer, integer, text, text, text, timestamptz, timestamptz, text, jsonb, text) to service_role;

create or replace function public.mark_payment_webhook_failed_env_v1(
  p_event_id uuid,
  p_error_code text,
  p_key_environment text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.stamp_order_payment_environment_v1((
    select o.order_no from public.payment_events p join public.orders o on o.id = p.order_id
    where p.id = p_event_id
  ), p_key_environment);
  perform public.mark_payment_webhook_failed_v1(
    p_event_id, p_error_code);
end;
$$;
revoke all on function public.mark_payment_webhook_failed_v1(uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.mark_payment_webhook_failed_env_v1(uuid, text, text) from public, anon, authenticated;
grant execute on function public.mark_payment_webhook_failed_env_v1(uuid, text, text) to service_role;

create or replace function public.complete_payment_reconciliation_env_v1(
  p_payment_id uuid,
  p_lease_token uuid,
  p_next_seconds integer,
  p_error_code text,
  p_key_environment text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.stamp_order_payment_environment_v1((
    select o.order_no from public.payments p join public.orders o on o.id = p.order_id
    where p.id = p_payment_id
  ), p_key_environment);
  perform public.complete_payment_reconciliation_v1(
    p_payment_id, p_lease_token, p_next_seconds, p_error_code);
end;
$$;
revoke all on function public.complete_payment_reconciliation_v1(uuid, uuid, integer, text) from public, anon, authenticated, service_role;
revoke all on function public.complete_payment_reconciliation_env_v1(uuid, uuid, integer, text, text) from public, anon, authenticated;
grant execute on function public.complete_payment_reconciliation_env_v1(uuid, uuid, integer, text, text) to service_role;

-- A slow GET or worker suspension can invalidate a claim before a cancellation
-- retry. Recheck the live lease and active attempt against the database clock
-- immediately before retry. No credentials or provider data leave this RPC.
create or replace function public.verify_reconciliation_retry_env_v1(
  p_payment_id uuid,
  p_lease_token uuid,
  p_idempotency_key text,
  p_key_environment text
)
returns boolean
language sql
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.payments p
    join public.orders o on o.id=p.order_id
    join public.payment_attempts a on a.order_id=o.id and a.provider=p.provider
    where p.id=p_payment_id and p.reconcile_lease_token=p_lease_token
      and p.reconcile_lease_until>clock_timestamp()+interval '30 seconds'
      and p_key_environment in ('LIVE','TEST') and o.payment_environment=p_key_environment
      and a.operation='cancel' and a.idempotency_key=p_idempotency_key
      and a.status in ('started','in_progress','unknown')
      and a.reconcile_attempts between 1 and 8
  );
$$;
revoke all on function public.verify_reconciliation_retry_env_v1(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.verify_reconciliation_retry_env_v1(uuid, uuid, text, text) to service_role;
