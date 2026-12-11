-- Read-only probe of claim_payment_cancellation_v1 authorization. Run it after any
-- migration that touches this function (prod or test).
-- Every call passes an empty reason, so an authorized caller stops at request
-- validation (22023) before any write. The final RAISE aborts the transaction, so
-- nothing is kept.
-- Expected message: PROBE stranger=42501 guest_hash=22023 admin=22023
-- If there is no admin role row or no unexpired guest order, that case reports SKIPPED.
do $probe$
declare
  v_no text; v_hash text; v_admin uuid; r text := '';
  v_state text; v_msg text; v_case text; v_actor uuid; v_g text;
begin
  select order_no, guest_lookup_token_hash into v_no, v_hash
  from public.orders where profile_id is null and guest_lookup_expires_at > now()
  order by created_at desc limit 1;
  if v_no is null then
    select order_no into v_no from public.orders where profile_id is null order by created_at desc limit 1;
  end if;
  select user_id into v_admin from public.user_roles
  where role::text in ('owner_admin', 'payments_manager') limit 1;
  foreach v_case in array array['stranger', 'guest_hash', 'admin'] loop
    if (v_case = 'guest_hash' and v_hash is null) or (v_case = 'admin' and v_admin is null) then
      r := r || v_case || '=SKIPPED '; continue;
    end if;
    v_actor := case v_case when 'stranger' then gen_random_uuid() when 'admin' then v_admin else null end;
    v_g := case v_case when 'guest_hash' then v_hash else null end;
    begin
      perform public.claim_payment_cancellation_v1(v_no, v_actor, v_g, 'probe-idempotency-key-verify', repeat('0', 64), '', null);
      v_state := 'NO_ERROR';
    exception when others then
      get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    end;
    r := r || v_case || '=' || v_state || ' ';
  end loop;
  raise exception 'PROBE %', r;
end
$probe$;
