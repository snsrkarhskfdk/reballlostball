-- monitor_fixture is a TEMP VIEW of the unmodified operational SELECT.
insert into net._http_response(id) values (999);
do $$
declare
  v_case record;
  v_count int;
begin
  if (select details->'counts'->>'PENDING' from monitor_fixture where check_name='scheduler_http') is distinct from '1' then
    raise exception 'Unrelated 200 replaced a pending request';
  end if;
  update private.reconcile_requests set submitted_at=now()-interval '2 minutes';
  if (select status from monitor_fixture where check_name='scheduler_http') is distinct from 'ALERT' then
    raise exception 'Missing response was not alerted';
  end if;
  insert into net._http_response(id) values(101);
  if (select details->'counts'->>'UNCONSUMED' from monitor_fixture where check_name='scheduler_http') is distinct from '1'
    or (select details->>'unconsumed_expired' from monitor_fixture where check_name='scheduler_http') is distinct from '1'
    or (select status from monitor_fixture where check_name='scheduler_http') is distinct from 'ALERT' then
    raise exception 'Unconsumed 200 falsely accepted';
  end if;
  delete from private.reconcile_requests;
  if (select status from monitor_fixture where check_name='scheduler_http') is distinct from 'NO_TRAFFIC' then
    raise exception 'Idle traffic treated as active';
  end if;
  insert into private.reconcile_requests(request_id,dispatch_id,project_ref,environment,cluster_id,submitted_at,consumed_at)
    select n,gen_random_uuid(),'aohziyemqxfhpbbqpicx','TEST',(select system_identifier from pg_catalog.pg_control_system()),
      now()-make_interval(mins=>2*n),now()-make_interval(mins=>2*n)+interval '1 second' from generate_series(1,14) n;
  insert into net._http_response(id) select request_id from private.reconcile_requests;
  insert into cron.job_run_details
    select j.jobid,n,'succeeded',now()-make_interval(mins=>2*n),now()-make_interval(mins=>2*n)
    from cron.job j cross join generate_series(1,14) n where jobname='reball-payment-reconciliation';
  if (select status from monitor_fixture where check_name='scheduler_submission') is distinct from 'SUBMISSION_OBSERVED'
    or (select status from monitor_fixture where check_name='scheduler_http') is distinct from 'TRANSPORT_ONLY' then
    raise exception 'Empty queue must only certify transport';
  end if;
  for v_case in select * from (values
    (1,'TIMEOUT'),(2,'NETWORK_ERROR'),(3,'HTTP_ERROR'),(4,'MISSING_REGION'),(5,'WRONG_REGION'),
    (6,'INVALID_PAYLOAD'),(7,'EDGE_FAILURE'),(8,'DEFERRED'),(9,'EDGE_COMPLETE'),
    (10,'INVALID_PAYLOAD'),(11,'INVALID_PAYLOAD'),(12,'DUPLICATE_RESPONSE'),(13,'INVALID_PAYLOAD')
  ) as x(id,expected) loop
    update net._http_response set timed_out=id=1, error_msg=case when id=2 then 'synthetic' end,
      status_code=case when id=3 then 503 else 200 end,
      headers=case when id=4 then null when id=5 then '{"x-sb-edge-region":"ap-northeast-1"}'::jsonb else headers end,
      content=case id
        when 6 then 'malformed'
        when 7 then '{"claimed":1,"reconciled":0,"deferred":0,"failed":1}'
        when 8 then '{"claimed":1,"reconciled":0,"deferred":1,"failed":0}'
        when 9 then '{"claimed":1,"reconciled":1,"deferred":0,"failed":0}'
        when 10 then '{"claimed":1,"reconciled":0,"deferred":0,"failed":0}'
        when 11 then '{"claimed":0,"reconciled":0,"deferred":0,"failed":"0"}'
        when 13 then '{"claimed":0,"reconciled":0,"deferred":0,"failed":1,"failed":0}'
        else content end where id=v_case.id;
    if v_case.id=12 then insert into net._http_response(id) values (12); end if;
    select (details->'counts'->>v_case.expected)::int into v_count from monitor_fixture where check_name='scheduler_http';
    if v_count is distinct from (case v_case.id when 10 then 2 when 11 then 3 when 13 then 4 else 1 end) then
      raise exception 'Monitor did not flag synthetic case % as %',v_case.id,v_case.expected;
    end if;
  end loop;
  if (select status from monitor_fixture where check_name='scheduler_http') is distinct from 'ALERT' then
    raise exception 'Transport failure was masked';
  end if;
  if (select details->>'ap-northeast-1' from monitor_fixture where check_name='scheduler_http') is distinct from '1'
    or (select details->>'ap-northeast-2' from monitor_fixture where check_name='scheduler_http') is distinct from '11' then
    raise exception 'Observed regions not correlated';
  end if;
end $$;

-- Never return free-form error text or order identifiers even under incident conditions.
insert into public.orders(id,profile_id,order_no,subtotal_krw,total_krw,payment_provider,status,payment_status,
  guest_lookup_token_hash,guest_lookup_expires_at)
values ('12121212-1212-4121-8121-121212121212',null,'SYNTHETIC-DO-NOT-PRINT',10000,10000,'toss_payments',
  'payment_auth_started','in_progress',repeat('d',64),now()+interval '1 day');
insert into public.payments(order_id,provider,requested_amount,status,next_reconcile_at,
  last_reconcile_error,reconcile_lease_until)
values ('12121212-1212-4121-8121-121212121212','toss_payments',10000,'ready',now()-interval '11 minutes',
  'SYNTHETIC-DO-NOT-PRINT',now()-interval '11 minutes');
do $$ begin
  if (select count(*) from monitor_fixture where status='ALERT'
      and check_name in ('payment_state','queue','last_errors','stuck_leases'))<>4
    or exists (select from monitor_fixture where details::text like '%SYNTHETIC-DO-NOT-PRINT%') then
    raise exception 'Monitor missed queue, error, mismatch, stale lease, or redaction';
  end if;
end $$;
