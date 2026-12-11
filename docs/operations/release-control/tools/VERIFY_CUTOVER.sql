-- READ ONLY. Run after all candidate migrations, while writers remain frozen and
-- BEFORE activating the schedule. Source-body hashes from PostgreSQL 17.6 replay.
-- This is not approval to sell, classify orders, apply a migration or move inventory.
-- Never rebaseline from the target DB. Compare mismatches against reviewed source.
with expected(ns,name,src_hash,definer,service) as (
  values
  ('private','activate_reconciliation_v1','6d0f1dcb7b7ae21290685217afb422f8',false,false),
  ('private','check_reconcile_target_v1','8a0985db8ae790628f15f17102daf3c6',false,false),
  ('private','dispatch_reconciliation_v1','e7912978eb1ff52b5ec2ff6b7cdc255e',false,false),
  ('private','orders_payment_environment_guard','cec52f659c0529f6433c6763f9db243e',false,false),
  ('private','write_order_payment_environment','23fb6421c148a60537ff57d54304eeed',true,false),
  ('public','admin_add_order_note_v1','73b1a2a98e4768232736bbc238b0fb55',true,true),
  ('public','admin_catalog_update_v2','2a4f503f374eea72aae36353fd3e7219',true,true),
  ('public','admin_classify_order_payment_environment_v1','46550e11de0204a1200600fb04ac6eb3',true,false),
  ('public','admin_ops_mutation_v1','d12b9b75858413dc7b8aecedb5483c8a',true,true),
  ('public','admin_order_latest_payments_v1','a0f6a2f35a86bd90bd05fa7a37faf328',true,true),
  ('public','admin_order_notes_page_v1','7b9155f701271ea6f7c93812d769379c',true,true),
  ('public','admin_save_policy_v2','c7afe99fb2e28cf7620a07f5a01a2fa4',true,true),
  ('public','admin_set_user_role_v2','40d0c3033ff82cd0904113109cace500',true,true),
  ('public','admin_update_shipping_env_v1','963384215e404553a92ef0eacb5957a0',true,true),
  ('public','admin_update_shipping_v1','179153849bfdd614dad9d61e84aa2ad5',true,false),
  ('public','admin_update_store_settings_v2','c6d26fdc52f5143b1dd2386b5f6ee3ea',true,true),
  ('public','apply_payment_webhook_env_v1','0c7482e198d9606c189452b4ce146f8b',true,true),
  ('public','apply_payment_webhook_v1','4421d88d44dd88449b083d18b99b3a88',true,false),
  ('public','assert_order_payment_environment_v1','90eb2cb22518bd3d0a3a430c14fed6cb',true,true),
  ('public','check_signup_identity_v1','6c5b307d4585adc7f1659d9bf5d165df',true,true),
  ('public','claim_payment_cancellation_env_v1','cdeeb61ec6cc8dff51eb1dba43719e35',true,true),
  ('public','claim_payment_cancellation_v1','871618c53b598fa495f4a6fb4c8aee9f',true,false),
  ('public','claim_payment_confirmation_env_v1','a1df5cbe84253d9e711adf30cddc1184',true,true),
  ('public','claim_payment_confirmation_v1','4db940bcc90ccde3945acac79f112be8',true,false),
  ('public','claim_payment_reconciliation_env_v1','891d04d54ccdd1b420c8e6845ecf8182',true,true),
  ('public','claim_payment_reconciliation_v1','000e2e09be7edb7f7eadd6163b58688c',true,false),
  ('public','claim_payment_webhook_env_v1','76589c02ca5c8dcf75bc651656ab391d',true,true),
  ('public','claim_payment_webhook_v1','0fe2a3941ec2f54901295f47bc711b43',true,false),
  ('public','complete_payment_reconciliation_env_v1','bda25ef09b06ec2575eef4dce80640c4',true,true),
  ('public','complete_payment_reconciliation_v1','8e8c737944d7c32cc6205343971c1213',true,false),
  ('public','complete_signup_profile_v1','603e2fb9b6a5f2ad8d4183308eaec4a4',true,true),
  ('public','consume_edge_rate_limit_v1','9b5a5a3e035de42a15f06ce519283983',true,true),
  ('public','consume_reconcile_dispatch_v1','d664abb5f6a69c33885fbb07db62bc53',true,true),
  ('public','create_order_env_v1','7db7307e6218799887cb2a99ebc1fb86',true,true),
  ('public','create_order_v1','89d95aa0beed1be2a86812b3ec0df718',true,false),
  ('public','expire_order_reservations_v1','4696bc7e20489baa2466134613d077bc',true,true),
  ('public','fail_payment_cancellation_env_v1','dc664bd0282a4f22b851f6f613dc0788',true,true),
  ('public','fail_payment_cancellation_v1','07abf6080dfdbbe59b41be59fb9f0283',true,false),
  ('public','fail_payment_confirmation_env_v1','899b4fea4f9865e0fcc10b3419984d35',true,true),
  ('public','fail_payment_confirmation_v1','738beff7b399103af34f827b12853f20',true,false),
  ('public','finalize_payment_cancellation_env_v1','2bc97b5eca6e24bce2a1c9c56fc73880',true,true),
  ('public','finalize_payment_cancellation_v1','3645b36561183965895cd8ba5f15a8d6',true,false),
  ('public','finalize_payment_confirmation_env_v1','4e4e58b241a64bd0d7031c14c65b780c',true,true),
  ('public','finalize_payment_confirmation_v1','11469c664a7147d8a6c73ca19491932d',true,false),
  ('public','get_order_v1','593840cef68ac89718e948c3c6a200fe',true,true),
  ('public','mark_payment_cancellation_review_env_v1','570fcb7d94798b22a4f9caafe0cf5c96',true,true),
  ('public','mark_payment_cancellation_review_v1','82cdc1aaf753d9bb2637b6fad714b79b',true,false),
  ('public','mark_payment_webhook_failed_env_v1','fb062e2f6f6898575d84dfef17ee6171',true,true),
  ('public','mark_payment_webhook_failed_v1','de1355b4635360df4cbef5584c6d7468',true,false),
  ('public','payment_reconcile_scheduler_secret_hash_v1','a35012fad8f9f4a47c824027b1f60618',true,false),
  ('public','payment_return_guest_hash_v2','e9a0f96100529ea2e366b98e38d4a568',true,true),
  ('public','release_order_reservation_v1','0040b2c86a4667dbdf71d293ffc9bcb1',true,false),
  ('public','reset_edge_rate_limit_v1','88ac48ea4c212e9f1bb4b88edab26351',true,true),
  ('public','resolve_auth_recovery_profile_v1','795339b2101d2ab3bf6d8b5a6d286d27',true,true),
  ('public','resolve_login_email_v1','d169b62d60106109f71ad6cd2ea59ec8',true,true),
  ('public','rotate_guest_lookup_token_after_payment_v2','29d8ad2e608634cdbcda49c239fc8ee5',true,true),
  ('public','stamp_order_payment_environment_v1','a2ad6c575f208ca863a7e9307daa716f',true,true),
  ('public','verify_payment_webhook_secret_v1','fdd4943a24a8feaa8e9b945a60ed388e',true,true),
  ('public','verify_reconciliation_retry_env_v1','4a0e46dfebad6cfbb4a3e04253d16b79',true,true)
), checked as (
  select e.ns,e.name,
    count(p.oid) = 1 and coalesce(bool_and(md5(p.prosrc)=e.src_hash
      and p.prosecdef=e.definer
      and not has_function_privilege('anon',p.oid,'EXECUTE')
      and not has_function_privilege('authenticated',p.oid,'EXECUTE')
      and has_function_privilege('service_role',p.oid,'EXECUTE')=e.service),false) ok
  from expected e left join pg_namespace n on n.nspname=e.ns
    left join pg_proc p on p.pronamespace=n.oid and p.proname=e.name
  group by e.ns,e.name
), direct_writes as (
  select t from unnest(array['orders','order_items','order_item_snapshots','shipping_snapshots',
    'payment_snapshots','order_events','payments','payment_attempts','payment_events',
    'payment_refunds','inventory_reservations']) t
  cross join unnest(array['anon','authenticated','service_role']) r
  where has_table_privilege(r,'public.'||t,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
     or has_any_column_privilege(r,'public.'||t,'INSERT,UPDATE')
), guard as (
  select not exists(select 1 from direct_writes)
    and not exists(select 1 from pg_class c where c.relnamespace='public'::regnamespace
      and c.relkind in ('r','p') and not c.relrowsecurity)
    and not exists(select 1 from unnest(array['anon','authenticated','service_role']) r
      where has_table_privilege(r,'private.reconcile_requests','SELECT,UPDATE,INSERT,DELETE,TRUNCATE,TRIGGER')
        or has_any_column_privilege(r,'private.reconcile_requests','SELECT,UPDATE,INSERT'))
    and not exists(select 1 from cron.job where jobname='reball-payment-reconciliation')
    and not exists(select 1 from public.inventory_reservations where status::text not in ('consumed','released','expired'))
    and not exists(select 1 from public.payments where next_reconcile_at is not null or reconcile_lease_until>now())
    as ok
)
select (select ok from guard) and bool_and(ok) as ready_for_isolated_probe,
  count(*) as checked_functions,
  coalesce(jsonb_agg(ns||'.'||name order by ns,name) filter(where not ok),'[]'::jsonb) as mismatched_functions,
  (select count(*) from direct_writes) as direct_write_conflicts
from checked;
