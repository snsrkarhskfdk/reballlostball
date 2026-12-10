-- EMERGENCY ONLY. This is the incident response for the 2026-12-09 cancellation
-- authorization fix, in place of any rollback.
--
-- Never re-apply the pre-fix function body
-- (forensic_vulnerable_claim_payment_cancellation_v1_DO_NOT_APPLY.sql): it lets any
-- signed-in member cancel a guest order (P0).
--
-- Effect: the function body stays the fixed one, but the payment-cancel Edge function
-- (service_role) can no longer execute it. Its RPC gets 42501 and returns 403, so no
-- customer or admin cancellation runs through the site. Handle cancellations manually
-- in the Toss merchant console until the fix is corrected.

revoke execute on function public.claim_payment_cancellation_v1(text, uuid, text, text, text, text, text) from service_role;

-- Verify: expect false.
select has_function_privilege('service_role', 'public.claim_payment_cancellation_v1(text,uuid,text,text,text,text,text)', 'EXECUTE') as service_can_cancel;

-- Restore only after a corrected fix passes verify_cancel_authorization_probe.sql:
-- grant execute on function public.claim_payment_cancellation_v1(text, uuid, text, text, text, text, text) to service_role;
