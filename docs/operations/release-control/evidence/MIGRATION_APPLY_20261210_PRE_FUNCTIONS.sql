-- Pre-apply definitions of the 4 functions replaced by the 12-10 migration run.
-- Source: pg_restore of reball_prod_20261210T115153Z.dump (sha256 ef1e67f6...37e4e4), restored via TOC ids 435/452/454/489.
-- Rollback reference only. Do NOT use any pre-12-09 claim_payment_cancellation_v1 body (forensic_*_DO_NOT_APPLY.sql).
--
-- PostgreSQL database dump
--


-- Dumped from database version 17.6
-- Dumped by pg_dump version 17.12

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: claim_payment_cancellation_v1(text, uuid, text, text, text, text, text); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.claim_payment_cancellation_v1(p_order_no text, p_actor_user_id uuid, p_guest_token_hash text, p_idempotency_key text, p_request_hash text, p_reason text, p_sensitive_request_ciphertext text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_order public.orders%rowtype;
  v_payment public.payments%rowtype;
  v_attempt public.payment_attempts%rowtype;
  v_allowed boolean := false;
  v_cancel_amount integer := 0;
  v_local_only boolean := false;
  v_requires_refund_account boolean := false;
begin
  perform pg_advisory_xact_lock(hashtextextended('payment-cancel:' || btrim(p_order_no), 0));
  select * into strict v_order from public.orders where order_no = btrim(p_order_no) for update;
  select * into strict v_payment
  from public.payments where order_id = v_order.id and provider = v_order.payment_provider for update;

  -- Every branch must yield a definite boolean. For a guest order profile_id is
  -- NULL, so `v_order.profile_id = p_actor_user_id` evaluated to NULL rather than
  -- false for an unrelated signed-in member. NULL OR false OR false is NULL, and
  -- `if not NULL` does not take its branch, so the deny path never ran: any
  -- authenticated customer who knew a guest order number passed this gate.
  v_allowed := coalesce((
    p_actor_user_id is not null
    and v_order.profile_id is not null
    and v_order.profile_id = p_actor_user_id
  ) or (
    p_guest_token_hash is not null and v_order.profile_id is null
    and v_order.guest_lookup_token_hash = p_guest_token_hash
    and v_order.guest_lookup_expires_at > now()
  ) or (
    p_actor_user_id is not null and (
      private.user_has_role(p_actor_user_id, 'payments_manager')
      or private.user_has_role(p_actor_user_id, 'owner_admin')
    )
  ), false);
  if not coalesce(v_allowed, false) then
    raise exception using errcode = '42501', message = 'order access denied';
  end if;
  if length(btrim(coalesce(p_reason, ''))) < 2 or length(p_reason) > 200
     or length(coalesce(p_idempotency_key, '')) < 16 or length(p_idempotency_key) > 300
     or coalesce(p_request_hash, '') !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'invalid cancellation request';
  end if;

  -- Resolve the stable idempotency record before validating current provider state.
  -- A successful virtual-account refund changes payment.status to canceled, but the
  -- original identical request must still be replayable without losing its response.
  select * into v_attempt from public.payment_attempts
  where idempotency_key = p_idempotency_key for update;
  if found then
    if v_attempt.order_id <> v_order.id or v_attempt.request_hash <> p_request_hash then
      raise exception using errcode = '23505', message = 'cancellation idempotency payload mismatch';
    end if;
    return private.payment_operation_payload(v_order.id) || jsonb_build_object(
      'duplicate', true, 'attemptStatus', v_attempt.status,
      'paymentKey', v_payment.toss_payment_key,
      'canceledAmountBefore', coalesce((v_attempt.request_json ->> 'canceledAmountBefore')::integer, 0),
      'cancelAmount', coalesce((v_attempt.request_json ->> 'cancelAmount')::integer, 0),
      'localOnly', coalesce((v_attempt.request_json ->> 'localOnly')::boolean, false)
    );
  end if;

  v_local_only := v_payment.toss_payment_key is null or v_payment.status in ('ready', 'failed', 'expired');
  v_cancel_amount := case
    when v_local_only then 0
    else greatest(0, coalesce(v_payment.approved_amount, v_payment.requested_amount) - v_payment.canceled_amount)
  end;
  v_requires_refund_account := v_order.payment_method = 'virtual_account'
    and v_payment.status in ('done', 'partial_canceled');
  if v_requires_refund_account and (
    p_sensitive_request_ciphertext is null
    or length(p_sensitive_request_ciphertext) not between 32 and 4096
    or p_sensitive_request_ciphertext !~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{20,}$'
  ) then
    raise exception using errcode = '22023', message = 'refund account is required for deposited virtual account cancellation';
  end if;
  if not v_requires_refund_account and p_sensitive_request_ciphertext is not null then
    raise exception using errcode = '22023', message = 'refund account is not accepted for this payment';
  end if;

  -- Idempotent retries must be answered before terminal-state rejection. Otherwise a
  -- successful cancellation whose response was lost cannot be replayed safely.
  if v_order.status in ('shipping_ready', 'shipped', 'delivered', 'canceled', 'refunded') then
    raise exception using errcode = 'P0001', message = 'order cannot be canceled';
  end if;
  if exists (
    select 1 from public.payment_attempts
    where order_id = v_order.id and operation = 'cancel'
      and status in ('started', 'in_progress', 'unknown')
  ) then
    raise exception using errcode = '55P03', message = 'payment cancellation already in progress';
  end if;

  insert into public.payment_attempts (
    order_id, provider, operation, idempotency_key, request_hash,
    request_json, sensitive_request_ciphertext, status, created_at, updated_at
  ) values (
    v_order.id, v_payment.provider, 'cancel', p_idempotency_key, p_request_hash,
    jsonb_build_object(
      'reason', left(btrim(p_reason), 200),
      'canceledAmountBefore', v_payment.canceled_amount,
      'cancelAmount', v_cancel_amount,
      'localOnly', v_local_only
    ),
    p_sensitive_request_ciphertext, 'in_progress', now(), now()
  ) returning * into v_attempt;

  update public.payments
  set next_reconcile_at = now() + interval '2 minutes',
      reconcile_lease_until = null,
      reconcile_lease_token = null,
      last_reconcile_error = null,
      updated_at = now()
  where id = v_payment.id;

  if v_order.status in ('paid', 'waiting_for_deposit', 'payment_auth_started', 'partially_canceled') then
    update public.orders set status = 'cancel_requested', updated_at = now() where id = v_order.id;
  end if;
  insert into public.order_events (order_id, actor_user_id, event_type, from_status, to_status, payload_json)
  values (
    v_order.id, p_actor_user_id, 'payment_cancel_claimed', v_order.status,
    case when v_order.status in ('paid', 'waiting_for_deposit', 'payment_auth_started', 'partially_canceled') then 'cancel_requested' else v_order.status end,
    jsonb_build_object('attemptId', v_attempt.id)
  );

  return private.payment_operation_payload(v_order.id) || jsonb_build_object(
    'duplicate', false,
    'paymentKey', v_payment.toss_payment_key,
    'canceledAmountBefore', v_payment.canceled_amount,
    'cancelAmount', v_cancel_amount,
    'localOnly', v_local_only,
    'refundAccountRequired', v_requires_refund_account,
    'idempotencyKey', p_idempotency_key
  );
end;
$_$;


ALTER FUNCTION public.claim_payment_cancellation_v1(p_order_no text, p_actor_user_id uuid, p_guest_token_hash text, p_idempotency_key text, p_request_hash text, p_reason text, p_sensitive_request_ciphertext text) OWNER TO postgres;

--
-- Name: consume_edge_rate_limit_v1(text, text, integer, integer, integer); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.consume_edge_rate_limit_v1(p_scope text, p_key_hash text, p_limit integer, p_window_seconds integer, p_block_seconds integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_row private.edge_rate_limits%rowtype;
  v_now timestamptz := clock_timestamp();
  v_retry_after integer := 0;
  v_allowed boolean := true;
begin
  if p_scope !~ '^[a-z0-9:_-]{1,80}$'
     or p_key_hash !~ '^[0-9a-f]{64}$'
     or p_limit < 1 or p_limit > 10000
     or p_window_seconds < 1 or p_window_seconds > 604800
     or p_block_seconds < 1 or p_block_seconds > 604800 then
    raise exception using errcode = '22023', message = 'invalid rate-limit arguments';
  end if;

  select * into v_row
  from private.edge_rate_limits
  where scope = p_scope and key_hash = p_key_hash
  for update;

  if not found then
    insert into private.edge_rate_limits (
      scope, key_hash, window_started_at, hit_count, blocked_until, updated_at
    ) values (
      p_scope, p_key_hash, v_now, 1, null, v_now
    )
    returning * into v_row;
  elsif v_row.blocked_until is not null and v_row.blocked_until > v_now then
    v_allowed := false;
    v_retry_after := greatest(1, ceil(extract(epoch from (v_row.blocked_until - v_now)))::integer);
    update private.edge_rate_limits
    set updated_at = v_now
    where scope = p_scope and key_hash = p_key_hash;
  elsif v_row.window_started_at + make_interval(secs => p_window_seconds) <= v_now then
    update private.edge_rate_limits
    set window_started_at = v_now,
        hit_count = 1,
        blocked_until = null,
        updated_at = v_now
    where scope = p_scope and key_hash = p_key_hash
    returning * into v_row;
  else
    update private.edge_rate_limits
    set hit_count = hit_count + 1,
        blocked_until = case
          when hit_count + 1 > p_limit then v_now + make_interval(secs => p_block_seconds)
          else null
        end,
        updated_at = v_now
    where scope = p_scope and key_hash = p_key_hash
    returning * into v_row;

    if v_row.hit_count > p_limit then
      v_allowed := false;
      v_retry_after := greatest(1, ceil(extract(epoch from (v_row.blocked_until - v_now)))::integer);
    end if;
  end if;

  return jsonb_build_object(
    'allowed', v_allowed,
    'retryAfter', v_retry_after,
    'remaining', greatest(0, p_limit - v_row.hit_count)
  );
end;
$_$;


ALTER FUNCTION public.consume_edge_rate_limit_v1(p_scope text, p_key_hash text, p_limit integer, p_window_seconds integer, p_block_seconds integer) OWNER TO postgres;

--
-- Name: finalize_payment_confirmation_v1(text, text, text, integer, text, public.payment_method, text, text, timestamp with time zone, text, timestamp with time zone, jsonb); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.finalize_payment_confirmation_v1(p_order_no text, p_idempotency_key text, p_payment_key text, p_amount integer, p_provider_status text, p_method public.payment_method, p_transaction_id text, p_approval_no text, p_approved_at timestamp with time zone, p_webhook_secret_hash text, p_virtual_due_at timestamp with time zone, p_safe_payload jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_order public.orders%rowtype;
  v_payment public.payments%rowtype;
  v_attempt public.payment_attempts%rowtype;
  v_target_order public.order_status;
  v_target_payment public.payment_status;
  v_active_cancel boolean := false;
  v_blocking_cancel boolean := false;
begin
  perform pg_advisory_xact_lock(hashtextextended('payment-confirm:' || btrim(p_order_no), 0));
  select * into strict v_order from public.orders where order_no = btrim(p_order_no) for update;
  select * into strict v_payment
  from public.payments where order_id = v_order.id and provider = v_order.payment_provider for update;
  select * into strict v_attempt
  from public.payment_attempts
  where order_id = v_order.id and idempotency_key = p_idempotency_key and operation = 'confirm'
  for update;

  if p_amount <> v_order.total_krw or p_amount <> v_payment.requested_amount then
    raise exception using errcode = '22023', message = 'payment amount mismatch';
  end if;
  if v_payment.toss_payment_key is not null and v_payment.toss_payment_key <> p_payment_key then
    raise exception using errcode = '23505', message = 'payment key mismatch';
  end if;

  if v_order.status in ('canceled', 'partially_canceled', 'refunded') then
    update public.payment_attempts
    set status = 'superseded_by_cancellation',
        error_code = 'PAYMENT_CANCELED',
        response_json = coalesce(response_json, '{}'::jsonb)
          || jsonb_build_object('supersededBy', 'cancellation'),
        completed_at = coalesce(completed_at, now()),
        updated_at = now()
    where id = v_attempt.id and status in ('started', 'in_progress', 'unknown');
    return private.order_payload(v_order.id) || jsonb_build_object(
      'duplicate', true, 'paymentTerminated', true
    );
  end if;

  -- The order row lock makes this stable against a concurrent cancellation claim,
  -- because every claim locks the same order before creating its attempt.
  select exists (
    select 1 from public.payment_attempts
    where order_id = v_order.id and operation = 'cancel'
      and status in ('started', 'in_progress', 'unknown')
  ) into v_active_cancel;
  select exists (
    select 1 from public.payment_attempts
    where order_id = v_order.id and operation = 'cancel'
      and status in ('started', 'in_progress', 'unknown', 'manual_review')
  ) into v_blocking_cancel;

  case upper(p_provider_status)
    when 'DONE' then
      v_target_order := 'paid';
      v_target_payment := 'done';
    when 'WAITING_FOR_DEPOSIT' then
      v_target_order := 'waiting_for_deposit';
      v_target_payment := 'waiting_for_deposit';
    else
      raise exception using errcode = '22023', message = 'provider payment is not finalized';
  end case;

  -- A late confirmation must not reopen fulfillment while a provider cancellation
  -- is unresolved. Preserve a prior partial-cancel ledger on replay as well.
  if v_blocking_cancel then
    v_target_order := 'cancel_requested';
    if v_payment.status = 'partial_canceled' then
      v_target_payment := 'partial_canceled';
    end if;
  end if;

  -- A virtual-account deposit can complete between the provider confirmation
  -- response and this finalizer acquiring the order lock. Never let the stale
  -- WAITING_FOR_DEPOSIT response downgrade an already authoritative DONE state.
  if v_payment.status = 'done' and upper(p_provider_status) = 'WAITING_FOR_DEPOSIT' then
    v_target_payment := 'done';
    v_target_order := case
      when v_order.status = 'cancel_requested' or v_blocking_cancel then 'cancel_requested'::public.order_status
      when v_order.status in ('shipping_ready', 'shipped', 'delivered') then v_order.status
      else 'paid'::public.order_status
    end;
  end if;

  if v_order.status = v_target_order and v_payment.status = v_target_payment then
    update public.payment_attempts
    set status = 'succeeded', completed_at = coalesce(completed_at, now()), updated_at = now()
    where id = v_attempt.id;
    update public.payments
    set next_reconcile_at = case
          when v_active_cancel then now() + interval '2 minutes'
          when v_blocking_cancel then null
          when v_target_payment = 'waiting_for_deposit' then now() + interval '15 minutes'
          else null
        end,
        reconcile_lease_until = null,
        reconcile_lease_token = null,
        last_reconcile_error = null,
        updated_at = now()
    where id = v_payment.id;
    return private.order_payload(v_order.id) || jsonb_build_object('duplicate', true);
  end if;
  if not private.valid_order_transition(v_order.status, v_target_order) then
    raise exception using errcode = 'P0001', message = 'invalid payment state transition';
  end if;

  if v_target_payment = 'done' then
    perform private.consume_order_inventory(v_order.id);
  elsif v_target_payment = 'waiting_for_deposit' then
    update public.inventory_reservations
    set expires_at = greatest(expires_at, coalesce(p_virtual_due_at, now() + interval '15 minutes')),
        updated_at = now()
    where order_id = v_order.id and status = 'reserved';
    update public.orders
    set reservation_expires_at = greatest(
      coalesce(reservation_expires_at, now()),
      coalesce(p_virtual_due_at, now() + interval '15 minutes')
    )
    where id = v_order.id;
  end if;

  update public.payments
  set toss_payment_key = p_payment_key,
      method = p_method,
      status = v_target_payment,
      approved_amount = case when v_target_payment = 'done' then p_amount else approved_amount end,
      transaction_id = nullif(left(coalesce(p_transaction_id, ''), 200), ''),
      approval_no = nullif(left(coalesce(p_approval_no, ''), 100), ''),
      approved_at = case when v_target_payment = 'done' then coalesce(p_approved_at, now()) else approved_at end,
      webhook_secret_hash = case
        when p_webhook_secret_hash ~ '^[0-9a-f]{64}$' then p_webhook_secret_hash
        else webhook_secret_hash
      end,
      virtual_due_at = case
        when v_target_payment = 'waiting_for_deposit' then coalesce(p_virtual_due_at, virtual_due_at)
        else virtual_due_at
      end,
      next_reconcile_at = case
        when v_active_cancel then now() + interval '2 minutes'
        when v_blocking_cancel then null
        when v_target_payment = 'waiting_for_deposit' then now() + interval '15 minutes'
        else null
      end,
      reconcile_lease_until = null,
      reconcile_lease_token = null,
      last_reconcile_error = null,
      raw_response_json = coalesce(p_safe_payload, '{}'::jsonb),
      updated_at = now()
  where id = v_payment.id;
  update public.orders
  set status = v_target_order,
      payment_status = v_target_payment,
      transaction_id = nullif(left(coalesce(p_transaction_id, ''), 200), ''),
      approval_no = nullif(left(coalesce(p_approval_no, ''), 100), ''),
      updated_at = now()
  where id = v_order.id;
  update public.payment_attempts
  set response_json = coalesce(p_safe_payload, '{}'::jsonb), status = 'succeeded',
      completed_at = now(), updated_at = now()
  where id = v_attempt.id;
  insert into public.payment_snapshots (order_id, payload_json)
  values (v_order.id, coalesce(p_safe_payload, '{}'::jsonb));
  insert into public.order_events (order_id, event_type, from_status, to_status, payload_json)
  values (
    v_order.id,
    case
      when v_target_payment = 'done' then 'payment_paid'
      when v_target_payment = 'waiting_for_deposit' then 'payment_waiting_for_deposit'
      else 'payment_confirmation_replayed_during_cancel'
    end,
    v_order.status, v_target_order,
    jsonb_build_object('providerStatus', upper(p_provider_status), 'attemptId', v_attempt.id)
  );

  return private.order_payload(v_order.id) || jsonb_build_object('duplicate', false);
end;
$_$;


ALTER FUNCTION public.finalize_payment_confirmation_v1(p_order_no text, p_idempotency_key text, p_payment_key text, p_amount integer, p_provider_status text, p_method public.payment_method, p_transaction_id text, p_approval_no text, p_approved_at timestamp with time zone, p_webhook_secret_hash text, p_virtual_due_at timestamp with time zone, p_safe_payload jsonb) OWNER TO postgres;

--
-- Name: rotate_guest_lookup_token_after_payment_v2(text, text); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.rotate_guest_lookup_token_after_payment_v2(p_order_no text, p_new_guest_token_hash text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_order public.orders%rowtype;
begin
  if coalesce(p_new_guest_token_hash, '') !~ '^[0-9a-f]{64}$' then
    return false;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('guest-token-rotate:' || upper(btrim(p_order_no)), 0));

  select * into v_order
  from public.orders
  where order_no = upper(btrim(p_order_no))
  for update;

  if not found
     or v_order.profile_id is not null
     or v_order.payment_provider <> 'toss_payments'
     or v_order.status not in ('paid', 'waiting_for_deposit') then
    return false;
  end if;

  if v_order.guest_lookup_token_hash = p_new_guest_token_hash then
    return true;
  end if;

  update public.orders
  set guest_lookup_token_hash = p_new_guest_token_hash,
      updated_at = now()
  where id = v_order.id;

  insert into public.order_events (
    order_id, event_type, from_status, to_status, payload_json
  ) values (
    v_order.id,
    'guest_lookup_token_rotated_after_payment',
    v_order.status,
    v_order.status,
    jsonb_build_object('reason', 'mobile_payment_return_recovery')
  );

  return true;
end;
$_$;


ALTER FUNCTION public.rotate_guest_lookup_token_after_payment_v2(p_order_no text, p_new_guest_token_hash text) OWNER TO postgres;

--
-- PostgreSQL database dump complete
--


