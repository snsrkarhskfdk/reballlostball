-- REBALL prod fingerprint: READ-ONLY. No customer rows, no secret values.
-- Run before and after any org transfer / restore and diff the two JSON results.
-- Output: ONE row, column fp (jsonb). Compare with: node tools/compare_fingerprint.mjs before.json after.json
select jsonb_build_object(
  'row_counts', (
    select jsonb_object_agg(table_name, (xpath('/row/c/text()',
      query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text::bigint)
    from information_schema.tables where table_schema='public' and table_type='BASE TABLE'),
  'public_functions', (select jsonb_build_object('count',count(*),'digest',md5(string_agg(p.proname||':'||md5(p.prosrc), ',' order by p.proname, p.oid)))
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'),
  'policies', (select jsonb_build_object('count',count(*),'digest',md5(string_agg(schemaname||'.'||tablename||'.'||policyname||':'||coalesce(qual,'')||'|'||coalesce(with_check,''), ',' order by schemaname,tablename,policyname)))
    from pg_policies where schemaname='public'),
  'table_grants', (select jsonb_build_object('count',count(*),'digest',md5(string_agg(grantee||'.'||table_name||'.'||privilege_type, ',' order by grantee,table_name,privilege_type)))
    from information_schema.role_table_grants where table_schema='public' and grantee in ('anon','authenticated','service_role')),
  'cron', (select jsonb_agg(jsonb_build_object('name',jobname,'schedule',schedule,'active',active,'cmd_md5',md5(command)) order by jobname) from cron.job),
  'vault_secret_names', (select coalesce(jsonb_agg(name order by name),'[]'::jsonb) from vault.secrets),
  'extensions', (select jsonb_agg(extname||' '||extversion order by extname) from pg_extension),
  'migrations', (select jsonb_build_object('count',count(*),'latest',max(version)) from supabase_migrations.schema_migrations),
  'storage_objects', (select count(*) from storage.objects),
  'auth_users_count', (select count(*) from auth.users)
) as fp;
