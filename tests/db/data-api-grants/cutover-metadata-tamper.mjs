// Supplemental verifier fixture. NOT a migration or standalone command.
// Integrate only into the canonical fresh loopback grants harness AFTER its
// operational proof transaction has rolled back. Import runMetadataTamper,
// pass the connected client and exact VERIFY_CUTOVER_METADATA.sql text,
// with { isolatedReplay: true } only after bootstrap/migrations completed.
// All mutations are synthetic, rolled back individually and again at exit.
import assert from 'node:assert/strict';

const cases = [
  ['trigger disabled', 'environment_guard_trigger',
    'alter table public.orders disable trigger orders_payment_environment_guard'],
  ['trigger always', 'environment_guard_trigger',
    'alter table public.orders enable always trigger orders_payment_environment_guard'],
  ['trigger wrong update column', 'environment_guard_trigger',
    'drop trigger orders_payment_environment_guard on public.orders; create trigger orders_payment_environment_guard before insert or update of updated_at on public.orders for each row execute function private.orders_payment_environment_guard()'],
  ['trigger missing', 'environment_guard_trigger',
    'drop trigger orders_payment_environment_guard on public.orders'],
  ['column default drift', 'environment_column',
    "alter table public.orders alter column payment_environment set default 'TEST'"],
  ['column nullable', 'environment_column',
    'alter table public.orders alter column payment_environment drop not null'],
  ['constraint unvalidated', 'environment_check_constraint',
    "alter table public.orders drop constraint orders_payment_environment_check; alter table public.orders add constraint orders_payment_environment_check check (payment_environment in ('TEST','LIVE','UNKNOWN')) not valid"],
  ['constraint widened', 'environment_check_constraint',
    "alter table public.orders drop constraint orders_payment_environment_check; alter table public.orders add constraint orders_payment_environment_check check (payment_environment in ('TEST','LIVE','UNKNOWN','OTHER'))"],
  ['function search_path drift', 'fixed_search_path:public.stamp_order_payment_environment_v1',
    'alter function public.stamp_order_payment_environment_v1(text,text) set search_path = public'],
  ['replica session', 'current_session_origin',
    "set local session_replication_role = 'replica'"],
  ['service session default', 'login_replication_origin',
    "alter role service_role set session_replication_role = 'replica'"],
  ['database session default', 'login_replication_origin',
    "do $$ begin execute format('alter database %I set session_replication_role = replica',current_database()); end $$"],
  ['role override scoped to database', 'login_replication_origin',
    "do $$ begin execute format('alter role authenticated in database %I set session_replication_role = replica',current_database()); end $$"],
  ['function replication drift', 'fixed_search_path:public.stamp_order_payment_environment_v1',
    "alter function public.stamp_order_payment_environment_v1(text,text) set session_replication_role = 'replica'"]
];

export async function runMetadataTamper(client, proofSQL, { isolatedReplay = false } = {}) {
  const p = client.connectionParameters || {};
  assert.equal(isolatedReplay, true, 'Explicit fresh replay opt-in required');
  assert(['127.0.0.1', 'localhost', '::1', '[::1]'].includes(p.host), 'Loopback only');
  assert(/^reball_grants_[a-z0-9_]+$/.test(p.database || ''), 'Fresh grants database name required');
  assert(typeof proofSQL === 'string' && proofSQL.includes('as metadata_ready'), 'Exact supplemental verifier required');
  const guard = (await client.query(`select current_database() as db,
    -- Recheck the connection authorized by the fresh-cluster preflight.
    coalesce(inet_server_addr() << '127.0.0.0/8'::inet or inet_server_addr() = '::1'::inet
      or ($1::boolean and inet_server_addr() << '172.16.0.0/12'::inet),false) as loopback,
    current_setting('is_superuser') = 'on' as local_superuser,
    not exists(select 1 from pg_extension where extname in ('pg_cron','pg_net','supabase_vault')) as inert,
    exists(select 1 from pg_proc f join pg_namespace n on n.oid=f.pronamespace
      where n.nspname='cron' and f.proname='schedule' and f.prosrc like '%on conflict(jobname) do update%') as cron_double,
    not exists(select 1 from public.orders) as no_orders`, [
      process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY === 'snsrkarhskfdk/reballlostball'
        && p.database === 'reball_grants_ci' && p.host === '127.0.0.1'
    ])).rows[0];
  assert(guard && guard.db === p.database && guard.loopback === true &&
    guard.local_superuser === true && guard.inert === true && guard.cron_double === true && guard.no_orders === true,
    'Refusing non-synthetic or non-loopback database ' + JSON.stringify({
      name: guard?.db === p.database, loopback: guard?.loopback, superuser: guard?.local_superuser,
      inert: guard?.inert, cronDouble: guard?.cron_double, noOrders: guard?.no_orders }));
  async function observe() {
    const { rows } = await client.query(proofSQL);
    assert.equal(rows.length, 1, 'One verifier result required');
    const row = rows[0];
    assert.equal(Number(row.checked_items), 25, 'Unexpected verifier inventory');
    assert(Array.isArray(row.failed_items), 'Missing failure inventory');
    return row;
  }
  async function baseline() {
    const row = await observe();
    assert.equal(row.metadata_ready, true, 'Clean metadata must pass');
    assert.deepEqual(row.failed_items, [], 'Clean failure list must be empty');
  }
  const passed = [];
  await client.query('begin');
  try {
    await baseline();
    for (const [label, expected, sql] of cases) {
      await client.query('savepoint metadata_tamper');
      try {
        await client.query(sql);
        const row = await observe();
        assert.equal(row.metadata_ready, false, label + ': drift was not rejected');
        assert.deepEqual(row.failed_items, [expected], label + ': wrong failure inventory');
      } finally {
        await client.query('rollback to savepoint metadata_tamper');
        await client.query('release savepoint metadata_tamper');
      }
      await baseline();
      passed.push(label);
    }
  } finally {
    await client.query('rollback');
  }
  await baseline();
  return passed;
}
