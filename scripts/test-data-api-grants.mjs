import { stripTypeScriptTypes } from 'node:module';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { runMetadataTamper } from '../tests/db/data-api-grants/cutover-metadata-tamper.mjs';

// Deliberately cannot target a hosted project or a normal application database.
const target = process.env.REBALL_GRANTS_TEST_URL;
if (!target) throw new Error('Set REBALL_GRANTS_TEST_URL to a NEW local reball_grants_* database');
const url = new URL(target);
assert(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'Loopback PostgreSQL only');
assert(/^\/reball_grants_[a-z0-9_]+$/.test(url.pathname), 'Isolated database name required');
// A URI query can override the parsed host in libpq-compatible clients. Reject
// overrides before opening a connection and check the server before bootstrap.
assert(['postgres:', 'postgresql:'].includes(url.protocol) && !url.search && !url.hash, 'Plain PostgreSQL URL only');
const client = new pg.Client({ connectionString: target });
const params = client.connectionParameters;
assert(['127.0.0.1', 'localhost', '::1', '[::1]'].includes(params.host) && params.database === url.pathname.slice(1),
  'Expected loopback grants database');
const ciContainer = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY === 'snsrkarhskfdk/reballlostball'
  && params.database === 'reball_grants_ci' && params.host === '127.0.0.1';
await client.connect();
let checks = 0;
async function check(label, sql, expected) {
  const { rows } = await client.query(sql);
  assert.deepEqual(rows[0]?.value, expected, label);
  checks++;
  console.log(`PASS ${label}`);
}
async function denied(label, sql) {
  await client.query('savepoint denied_case');
  let code;
  try { await client.query(sql); } catch (error) { code = error.code; }
  await client.query('rollback to savepoint denied_case');
  assert.equal(code, '42501', label);
  checks++;
  console.log(`PASS ${label} (42501)`);
}
async function actor(role, uid = '') {
  await client.query('reset role');
  await client.query("select set_config('request.jwt.claim.sub',$1,false)", [uid]);
  assert(['anon', 'authenticated', 'service_role'].includes(role));
  await client.query(`set role ${role}`);
}
try {
  const { rows: [guard] } = await client.query(`
    select current_database()=$1 and current_setting('is_superuser')='on'
      and (inet_server_addr() << '127.0.0.0/8'::inet or inet_server_addr()='::1'::inet
        or ($2::boolean and inet_server_addr() << '172.16.0.0/12'::inet))
      and not exists (select 1 from pg_extension where extname <> 'plpgsql')
      and not exists (select 1 from pg_roles where rolname in ('anon','authenticated','service_role','authenticator'))
      and not exists (select 1 from pg_namespace where nspname !~ '^pg_' and nspname not in ('public','information_schema'))
      and not exists (select 1 from pg_class where relnamespace='public'::regnamespace)
      and not exists (select 1 from pg_proc where pronamespace='public'::regnamespace)
      as pristine`, [params.database, ciContainer]);
  assert.equal(guard.pristine, true, 'Refusing non-local, shared or populated database before bootstrap');
  await client.query(await readFile('tests/db/data-api-grants/bootstrap.sql', 'utf8'));
  const names = (await readdir('supabase/migrations')).filter(n => n.endsWith('.sql')).sort();
  const patches = names.filter(n => n.endsWith('_explicit_data_api_grants.sql'));
  assert.equal(patches.length, 1);
  const patchName = patches[0];
  const patch = await readFile(`supabase/migrations/${patchName}`, 'utf8');
  for (const name of names.filter(n => n !== patchName)) {
    const original = await readFile(`supabase/migrations/${name}`, 'utf8');
    // Only two infrastructure extension-install statements are substituted.
    // Their SQL bodies/schedules still replay, against inert cron/Vault doubles.
    const sql = original.replace(/^create extension if not exists (pg_cron|pg_net)( with schema extensions)?;$/gm, '-- local infrastructure test double installed by bootstrap');
    await client.query(sql);
    console.log(`MIGRATION ${name} sha256=${createHash('sha256').update(original).digest('hex')}`);
  }
  console.log(`REPLAY ${names.length - 1} baseline migrations; cron/pg_net installs substituted, no scheduled jobs executed`);
  const snapshotSQL = `select jsonb_build_object(
    'policies',(select jsonb_agg(to_jsonb(p) order by tablename,policyname) from pg_policies p where schemaname='public'),
    'rls',(select jsonb_agg(jsonb_build_array(relname,relrowsecurity,relforcerowsecurity) order by relname) from pg_class where relnamespace='public'::regnamespace and relkind='r'),
    'functions',(select jsonb_agg(jsonb_build_array(oid::regprocedure::text,proacl::text,pg_get_functiondef(oid)) order by oid::regprocedure::text) from pg_proc where pronamespace in ('public'::regnamespace,'private'::regnamespace)),
    'defaults',(select jsonb_agg(to_jsonb(d)) from pg_default_acl d)) value`;
  const before = (await client.query(snapshotSQL)).rows[0].value;
  // First establish the precise failure on an otherwise complete migration replay.
  await check('baseline inquiry INSERT grant absent', "select has_table_privilege('authenticated','public.customer_inquiries','INSERT') value", false);
  await check('baseline return SELECT grant absent', "select has_table_privilege('authenticated','public.return_requests','SELECT') value", false);
  await check('baseline service POS SELECT grant absent', "select has_table_privilege('service_role','public.pos_devices','SELECT') value", false);
  await client.query('begin');
  await actor('authenticated', '11111111-1111-4111-8111-111111111111');
  await denied('baseline real inquiry SELECT denied', 'select * from public.customer_inquiries');
  await client.query('reset role; rollback');
  await client.query(patch);
  const firstACL = (await client.query("select relname,relacl::text from pg_class where relnamespace='public'::regnamespace order by relname")).rows;
  await client.query(patch);
  assert.deepEqual((await client.query("select relname,relacl::text from pg_class where relnamespace='public'::regnamespace order by relname")).rows, firstACL, 'Patch replay must be idempotent');
  checks++;
  assert.deepEqual((await client.query(snapshotSQL)).rows[0].value, before, 'RLS, functions/RPC ACLs and default ACLs unchanged');
  checks++;
  await check('all public tables retain RLS', "select bool_and(relrowsecurity) value from pg_class where relnamespace='public'::regnamespace and relkind='r'", true);
  await check('no anon target privileges', "select not exists(select 1 from unnest(array['customer_inquiries','return_requests','pos_devices']) t cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p where has_table_privilege('anon','public.'||t,p)) value", true);
  await check('member target privilege matrix is minimal', `select bool_and(has_table_privilege('authenticated','public.'||t,p) = (p='SELECT' or (p='INSERT' and t<>'pos_devices'))) value from unnest(array['customer_inquiries','return_requests','pos_devices']) t cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p`, true);
  await check('service target privilege matrix is SELECT only', `select bool_and(has_table_privilege('service_role','public.'||t,p) = (p='SELECT')) value from unnest(array['customer_inquiries','return_requests','pos_devices','brands','banners','benefit_policies','reviews','admin_audit_logs','store_profile','policy_versions']) t cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p`, true);
  await check('admin mutation RPC service only', `select has_function_privilege('service_role','public.admin_ops_mutation_v1(uuid,text,jsonb)','EXECUTE') and not has_function_privilege('anon','public.admin_ops_mutation_v1(uuid,text,jsonb)','EXECUTE') and not has_function_privilege('authenticated','public.admin_ops_mutation_v1(uuid,text,jsonb)','EXECUTE') value`, true);
  await client.query('begin');
  await client.query(await readFile('tests/db/data-api-grants/fixtures.sql', 'utf8'));
  const member = '11111111-1111-4111-8111-111111111111';
  const other = '22222222-2222-4222-8222-222222222222';
  const store = '33333333-3333-4333-8333-333333333333';
  const cs = '44444444-4444-4444-8444-444444444444';
  const payments = '55555555-5555-4555-8555-555555555555';
  await actor('authenticated',member);
  await check('member can create and return own inquiry', `insert into public.customer_inquiries(profile_id,subject,body) values('${member}','synthetic','synthetic') returning subject='synthetic' value`, true);
  await check('member can create own return', `insert into public.return_requests(order_id,requested_by,request_type,reason) values('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','${member}','return','synthetic') returning status='requested' value`, true);
  await denied('cannot insert another member inquiry', `insert into public.customer_inquiries(profile_id,subject,body) values('${other}','bad','bad')`);
  await denied('cannot spoof inquiry reply', `insert into public.customer_inquiries(profile_id,subject,body,admin_reply) values('${member}','bad','bad','spoof')`);
  await denied('cannot spoof resolved return', `insert into public.return_requests(order_id,requested_by,request_type,reason,status) values('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','${member}','return','bad','completed')`);
  await denied('cannot return another member order', `insert into public.return_requests(order_id,requested_by,request_type,reason) values('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','${member}','return','bad')`);
  await denied('cannot spoof return requester', `insert into public.return_requests(order_id,requested_by,request_type,reason) values('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','${other}','return','bad')`);
  await check('member cannot read POS', 'select count(*)::int=0 value from public.pos_devices', true);
  await denied('member cannot update inquiry', "update public.customer_inquiries set status='closed'");
  await denied('member cannot delete return', 'delete from public.return_requests');
  await denied('member cannot invoke actor-spoofed admin RPC', `select public.admin_ops_mutation_v1('${store}','pos_create','{"name":"bad"}')`);
  await actor('authenticated',other);
  await check('other member cannot read inquiry', 'select count(*)::int=0 value from public.customer_inquiries', true);
  await check('other member cannot read return', 'select count(*)::int=0 value from public.return_requests', true);
  for (const [id, label, inquiries, returns, pos] of [[store,'store',1,1,1],[cs,'cs',1,1,0],[payments,'payments',0,1,0]]) {
    await actor('authenticated',id);
    for (const [table,n] of [['customer_inquiries',inquiries],['return_requests',returns],['pos_devices',pos]]) {
      await check(`${label} RLS ${table}`, `select count(*)::int value from public.${table}`,n);
    }
    await denied(`${label} cannot directly write POS`, "insert into public.pos_devices(name) values('bad')");
  }
  await actor('anon');
  for (const table of ['customer_inquiries','return_requests','pos_devices']) {
    await denied(`anon SELECT ${table}`,`select * from public.${table}`);
    await denied(`anon INSERT ${table}`, `insert into public.${table} default values`);
  }
  await actor('service_role');
  for (const table of ['customer_inquiries','return_requests','pos_devices','brands','banners','benefit_policies','reviews','admin_audit_logs','store_profile','policy_versions']) {
    await client.query(`select * from public.${table} limit 1`); checks++;
  }
  await denied('service cannot directly update inquiry', "update public.customer_inquiries set status='closed'");
  await denied('service cannot use customer actor as admin', `select public.admin_ops_mutation_v1('${member}','pos_create','{"name":"bad"}')`);
  await denied('service cannot use payments actor for CS reply', `select public.admin_ops_mutation_v1('${payments}','inquiry_create','{"subject":"bad","body":"bad"}')`);
  await check('service store actor can create POS through RPC', `select (public.admin_ops_mutation_v1('${store}','pos_create','{"name":"synthetic rpc"}')->>'id') is not null value`, true);
  const inquiry = (await client.query('select id from public.customer_inquiries limit 1')).rows[0].id;
  const returnId = (await client.query('select id from public.return_requests limit 1')).rows[0].id;
  await check('service CS actor can reply through RPC', `select public.admin_ops_mutation_v1('${cs}','inquiry_reply','{"id":"${inquiry}","reply":"synthetic reply"}')->>'status' = 'replied' value`, true);
  await check('service payments actor can resolve return through RPC', `select public.admin_ops_mutation_v1('${payments}','return_status','{"id":"${returnId}","status":"approved"}')->>'status' = 'approved' value`, true);
  await client.query('reset role');
  await check('three successful mutations produced audit entries', "select count(*)::int value from public.admin_audit_logs where action in ('pos_create','inquiry_reply','return_status_update')", 3);
  await client.query('rollback');
  // P0 regression (prod incident fixed 2026-12-09): after ALL migrations, the final
  // claim_payment_cancellation_v1 must deny an unrelated member on a guest order.
  // profile_id is NULL there, and a NULL authorization used to fail open.
  await client.query('begin');
  const guestHash = 'a'.repeat(64);
  await client.query(`insert into public.orders(id,profile_id,order_no,subtotal_krw,total_krw,payment_provider,guest_lookup_token_hash,guest_lookup_expires_at)
    values('cccccccc-cccc-4ccc-8ccc-cccccccccccc',null,'GRANTS-GUEST',10000,10000,'toss_payments','${guestHash}',now()+interval '1 day')`);
  await client.query("insert into public.payments(order_id,provider,requested_amount) values('cccccccc-cccc-4ccc-8ccc-cccccccccccc','toss_payments',10000)");
  // Empty reason: an authorized caller stops at request validation (22023) before any write.
  const cancelAs = (actorSql, hashSql) => `select public.claim_payment_cancellation_v1('GRANTS-GUEST',${actorSql},${hashSql},'p0-regression-idempotency','${'0'.repeat(64)}','',null)`;
  await denied('unrelated member cannot cancel a guest order', cancelAs("'22222222-2222-4222-8222-222222222222'", 'null'));
  await denied('caller with neither member nor guest token is denied', cancelAs('null', 'null'));
  await client.query('savepoint rightful_guest');
  let guestCode;
  try { await client.query(cancelAs('null', `'${guestHash}'`)); } catch (error) { guestCode = error.code; }
  await client.query('rollback to savepoint rightful_guest');
  assert.equal(guestCode, '22023', 'rightful guest passes authorization and stops at request validation');
  checks++;
  console.log('PASS rightful guest passes cancellation authorization (22023 at validation)');
  await client.query('rollback');
  // Atomic provenance regression, isolated fresh loopback DB only, no provider calls.
  await check('atomic create RPC service-only ACL', "select has_function_privilege('service_role','public.create_order_env_v1(uuid,text,text,jsonb,jsonb,public.payment_method,public.payment_provider,text,text)','EXECUTE') and not has_function_privilege('anon','public.create_order_env_v1(uuid,text,text,jsonb,jsonb,public.payment_method,public.payment_provider,text,text)','EXECUTE') and not has_function_privilege('authenticated','public.create_order_env_v1(uuid,text,text,jsonb,jsonb,public.payment_method,public.payment_provider,text,text)','EXECUTE') value", true);
  await client.query('begin');
  await client.query(await readFile('tests/db/data-api-grants/order-environment.sql', 'utf8'));
  await client.query('rollback');
  checks++;
  console.log('PASS atomic order environment fixture (creation, retry, legacy UNKNOWN, audit failure rollback)');
  await client.query('begin');
  await client.query(await readFile('tests/db/data-api-grants/environment-lockdown.sql', 'utf8'));
  await client.query('rollback');
  checks++;
  console.log('PASS payment environment and legacy writer lockdown');
  await client.query('begin');
  await client.query(await readFile('tests/db/data-api-grants/reconcile-scheduler.sql', 'utf8'));
  const monitor = await readFile('docs/operations/release-control/tools/RECONCILE_MONITOR.sql', 'utf8');
  await client.query('create temp view monitor_fixture as ' + monitor);
  await client.query(await readFile('tests/db/data-api-grants/reconcile-monitor.sql', 'utf8'));
  await client.query('rollback');
  checks += 2;
  console.log('PASS scheduler activation, request correlation and monitor faults');
  // Legacy installations retain their pre-existing grants. This is deliberately
  // not a revoke/hardening migration and must not silently change that contract.
  await client.query('begin');
  await client.query(`grant all on public.customer_inquiries,public.return_requests,public.pos_devices to anon,authenticated,service_role`);
  const legacySQL = "select relname,relacl::text from pg_class where relnamespace='public'::regnamespace order by relname";
  const legacyBefore = (await client.query(legacySQL)).rows;
  await client.query(patch);
  await client.query(patch);
  assert.deepEqual((await client.query(legacySQL)).rows,legacyBefore,'Existing legacy ACLs are preserved');
  assert.deepEqual((await client.query(snapshotSQL)).rows[0].value,before,'Legacy RLS/RPC/default boundaries preserved');
  checks += 2;
  await client.query('rollback');
  // Check the named PostgREST argument contract against the actual fresh schema,
  // not a concatenation of historical CREATE OR REPLACE statements. There are no
  // dynamic RPC names or spread argument dictionaries in this candidate.
  const { rows: signatures } = await client.query(`
    select p.proname, p.proargnames[1:p.pronargs] as args,
      p.pronargs - p.pronargdefaults as required,
      has_function_privilege('service_role',p.oid,'EXECUTE') as service,
      has_function_privilege('anon',p.oid,'EXECUTE') or
        has_function_privilege('authenticated',p.oid,'EXECUTE') as exposed
    from pg_proc p where p.pronamespace='public'::regnamespace and p.prokind='f'`);
  let calls = 0;
  const targets = new Set();
  const entries = await readdir('supabase/functions', { withFileTypes: true });
  for (const entry of entries.filter(e => e.isDirectory())) {
    const dir = 'supabase/functions/' + entry.name;
    for (const file of (await readdir(dir)).filter(f => f.endsWith('.ts'))) {
      const source = stripTypeScriptTypes(await readFile(dir + '/' + file, 'utf8'))
        .replace(/export async function rpc\s*\(/g, 'function rpcHelper(');
      const sites = [...source.matchAll(/\brpc\s*\(\s*"([a-z0-9_]+)"\s*,\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)];
      assert.equal(sites.length, (source.match(/\brpc\s*\(/g) || []).length, dir + '/' + file + ' dynamic call needs review');
      for (const [, name, args] of sites) {
        const names = [...args.matchAll(/(?:^|,)\s*(p_[a-z0-9_]+)\s*:/g)].map(m => m[1]);
        assert.equal(new Set(names).size, names.length, name + ' duplicate arguments');
        assert(!args.includes('...'), name + ' spread arguments require review');
        const matches = signatures.filter(p => p.proname === name
          && names.every(n => p.args?.includes(n))
          && (p.args || []).slice(0, p.required).every(n => names.includes(n)));
        assert.equal(matches.length, 1, dir + ' ' + name + ' named argument mismatch: ' + names.join(','));
        assert(matches[0].service && !matches[0].exposed, name + ' must be service-only');
        targets.add(name);
        calls++;
      }
    }
  }
  assert(calls >= 50 && targets.size >= 25, 'unexpectedly small Edge call inventory');
  console.log(`PASS ${calls} Edge call sites, ${targets.size} distinct database RPC signatures and effective grants`);
  checks++;
  // Rehearse read-only operational proofs on synthetic metadata, not live project data.
  await client.query('begin');
  await client.query(`
    create schema supabase_migrations;
    create table supabase_migrations.schema_migrations(version text primary key);
    insert into supabase_migrations.schema_migrations values ('20261211020000');
    create view vault.secrets as select name from vault.decrypted_secrets;
  `);
  const ops = 'docs/operations/release-control/tools/';
  const proofSQL = await readFile(ops+'VERIFY_CUTOVER.sql','utf8');
  const proof = (await client.query(proofSQL)).rows[0];
  assert.equal(proof.ready_for_isolated_probe,true,JSON.stringify(proof));
  assert.equal(Number(proof.checked_functions),59);
  const fp = await readFile(ops+'PROD_FINGERPRINT.sql','utf8');
  const beforeSecurity = (await client.query(fp)).rows[0].fp.security;
  assert(beforeSecurity.count>0 && /^[0-9a-f]{32}$/.test(beforeSecurity.digest));
  await client.query('grant execute on function public.consume_reconcile_dispatch_v1(uuid,text,text) to anon');
  assert.equal((await client.query(proofSQL)).rows[0].ready_for_isolated_probe,false);
  checks++;
  console.log('PASS candidate cutover proof detects incorrect RPC access');
  assert.notEqual((await client.query(fp)).rows[0].fp.security.digest, beforeSecurity.digest);
  await client.query('rollback');
  console.log('PASS transfer security fingerprint detects altered function ACL');
  checks++;
  // Supplemental catalog gate: guard trigger, column/constraint and function search_path drift.
  // Runs only after the proof transaction above rolled back, on this fresh loopback database.
  await client.query('reset role');
  const metadataProof = await readFile(ops + 'VERIFY_CUTOVER_METADATA.sql', 'utf8');
  const tampered = await runMetadataTamper(client, metadataProof, { isolatedReplay: true });
  assert.equal(tampered.length, 14, 'all fourteen catalog tamper cases must be detected');
  checks++;
  console.log(`PASS metadata verifier: clean 25/25 and ${tampered.length} catalog tamper cases detected, each rolled back`);
  const audit = await client.query(`select c.relname, c.relrowsecurity,
    (select string_agg(p.privilege_type,',' order by p.privilege_type) from information_schema.role_table_grants p where p.table_schema='public' and p.table_name=c.relname and p.grantee='anon') anon,
    (select string_agg(p.privilege_type,',' order by p.privilege_type) from information_schema.role_table_grants p where p.table_schema='public' and p.table_name=c.relname and p.grantee='authenticated') authenticated,
    (select string_agg(p.privilege_type,',' order by p.privilege_type) from information_schema.role_table_grants p where p.table_schema='public' and p.table_name=c.relname and p.grantee='service_role') service_role
    from pg_class c where c.relnamespace='public'::regnamespace and c.relkind='r' order by c.relname`);
  console.log('FINAL_TABLE_ACL ' + JSON.stringify(audit.rows));
  console.log(`PASS ${checks} checks; restrictive fresh DB and legacy ACL replay; synthetic data rolled back`);
} finally {
  await client.query('reset role; rollback').catch(() => {});
  await client.end();
}
