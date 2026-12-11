-- Supplemental READ ONLY metadata gate for PR #37 source fa79cc254d2b99388e92ea5e57b049c3c504fe8d.
-- Use ONLY with canonical VERIFY_CUTOVER.sql after candidate migrations, before
-- isolated probe and scheduler activation. Not a deployment/migration or permission change.
-- A false/null result is STOP; do not rebaseline from the target.
-- Catalog checks are not runtime proof. Do not use in place of PostgreSQL fixture replay.
with expected(ns,name) as (
  values
    ('private','orders_payment_environment_guard'),
    ('private','write_order_payment_environment'),
    ('public','stamp_order_payment_environment_v1'),
    ('public','create_order_env_v1'),
    ('public','assert_order_payment_environment_v1'),
    ('public','admin_classify_order_payment_environment_v1'),
    ('public','claim_payment_cancellation_env_v1'),
    ('public','admin_update_shipping_env_v1'),
    ('public','claim_payment_reconciliation_env_v1'),
    ('public','claim_payment_confirmation_env_v1'),
    ('public','finalize_payment_confirmation_env_v1'),
    ('public','fail_payment_confirmation_env_v1'),
    ('public','finalize_payment_cancellation_env_v1'),
    ('public','fail_payment_cancellation_env_v1'),
    ('public','mark_payment_cancellation_review_env_v1'),
    ('public','claim_payment_webhook_env_v1'),
    ('public','apply_payment_webhook_env_v1'),
    ('public','mark_payment_webhook_failed_env_v1'),
    ('public','complete_payment_reconciliation_env_v1'),
    ('public','verify_reconciliation_retry_env_v1')
), col as (
  select a.attnum, a.attnotnull, a.atttypid, a.attgenerated,
    pg_get_expr(d.adbin,d.adrelid) as default_expr
  from pg_attribute a left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum
  where a.attrelid=to_regclass('public.orders') and a.attname='payment_environment'
    and a.attnum>0 and not a.attisdropped
), checks(name,ok) as (
  select 'environment_column', count(*)=1 and coalesce(bool_and(
    attnotnull and atttypid='text'::regtype and attgenerated=''
    and default_expr='''UNKNOWN''::text'),false) from col
  union all
  select 'environment_check_constraint', count(*)=1 and coalesce(bool_and(
    c.contype='c' and c.convalidated and c.conkey::text='{'||a.attnum::text||'}'
    and regexp_replace(pg_get_expr(c.conbin,c.conrelid),'[[:space:]()]','','g')
      ='payment_environment=ANYARRAY[''TEST''::text,''LIVE''::text,''UNKNOWN''::text]'),false)
  from pg_constraint c cross join col a
  where c.conrelid=to_regclass('public.orders') and c.conname='orders_payment_environment_check'
  union all
  select 'environment_guard_trigger', count(*)=1 and coalesce(bool_and(
    t.tgenabled='O' and not t.tgisinternal and t.tgtype=23
    and t.tgfoid=to_regprocedure('private.orders_payment_environment_guard()')
    and t.tgattr::text=a.attnum::text and t.tgqual is null and t.tgnargs=0),false)
  from pg_trigger t cross join col a
  where t.tgrelid=to_regclass('public.orders') and t.tgname='orders_payment_environment_guard'
  union all
  select 'current_session_origin', current_setting('session_replication_role',true)='origin'
  union all
  select 'fixed_search_path:'||e.ns||'.'||e.name,
    count(p.oid)=1 and coalesce(bool_and(
      exists (select 1 from pg_options_to_table(p.proconfig) o
        where o.option_name='search_path' and o.option_value in ('','""'))),false)
  from expected e left join pg_namespace n on n.nspname=e.ns
  left join pg_proc p on p.pronamespace=n.oid and p.proname=e.name
  group by e.ns,e.name
)
select coalesce(bool_and(coalesce(ok,false)),false) as metadata_ready,
  count(*) as checked_items,
  coalesce(jsonb_agg(name order by name) filter(where ok is distinct from true),'[]'::jsonb) as failed_items
from checks;
