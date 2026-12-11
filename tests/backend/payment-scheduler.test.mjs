import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const migrationPath = new URL("../../supabase/migrations/20260828060000_payment_reconcile_scheduler.sql", import.meta.url);
const edgePath = new URL("../../supabase/functions/reconcile-payments/index.ts", import.meta.url);

const [migration, edge] = await Promise.all([
  readFile(migrationPath, "utf8"),
  readFile(edgePath, "utf8"),
]);

test("historical payment reconciliation scheduler uses pg_net, pg_cron, and Vault without a plaintext secret", () => {
  assert.match(migration, /create extension if not exists pg_net/i);
  assert.match(migration, /vault\.create_secret\(/);
  assert.match(migration, /reball_payment_reconcile_scheduler/);
  assert.match(migration, /cron\.schedule\(/);
  assert.match(migration, /net\.http_post\(/);
  assert.match(migration, /x-reball-reconcile-secret/);
  assert.match(migration, /functions\/v1\/reconcile-payments/);
  assert.doesNotMatch(migration, /x-reball-reconcile-secret['"\s,:=]+[0-9a-f]{64,}/i);
});

test("historical digest RPC grant is superseded at scheduled cutover", () => {
  assert.match(migration, /payment_reconcile_scheduler_secret_hash_v1/);
  assert.match(migration, /extensions\.digest\(decrypted_secret, 'sha256'\)/);
  assert.match(migration, /revoke all on function public\.payment_reconcile_scheduler_secret_hash_v1\(\) from public, anon, authenticated/i);
  assert.match(migration, /grant execute on function public\.payment_reconcile_scheduler_secret_hash_v1\(\) to service_role/i);
});

test("hosted Edge consumes a one-shot owner dispatch before claiming any payments", () => {
  assert.doesNotMatch(edge, /payment_reconcile_scheduler_secret_hash_v1/);
  assert.match(edge, /if \(manualLocalTest\)\s*\{\s*assertLocalTestSecret\(req\)/);
  assert.match(edge, /constantTimeEqual\(expected, supplied\)/);
  assert.match(edge, /req\.headers\.has\("x-reball-reconcile-secret"\)/);
  assert.match(edge, /body\.limit !== MAX_BATCH/);
  assert.match(edge, /Object\.keys\(body\)\.length !== 4/);
  assert.match(edge, /rpc<boolean>\("consume_reconcile_dispatch_v1",[\s\S]*?if \(consumed !== true\) throw[\s\S]*?"claim_payment_reconciliation_env_v1"/);
});

const seoulPath = new URL("../../supabase/migrations/20261211000000_payment_reconcile_seoul_region.sql", import.meta.url);
const seoul = await readFile(seoulPath, "utf8");

test("Seoul scheduler stops legacy dispatch and requires explicit owner activation", () => {
  assert.match(seoul, /cron\.schedule\(\s*'reball-payment-reconciliation',\s*'\*\/2 \* \* \* \*'/);
  assert.match(seoul, /'x-region', 'ap-northeast-2'/);
  assert.doesNotMatch(seoul, /https:\/\/\w+\.supabase\.co/);
  assert.match(seoul, /cron\.unschedule\('reball-payment-reconciliation'\)/);
  assert.match(seoul, /private\.activate_reconciliation_v1/);
  assert.match(seoul, /pg_catalog\.pg_control_system\(\)/);
  assert.match(seoul, /insert into private\.reconcile_requests\(request_id, dispatch_id, project_ref, environment, cluster_id\)/);
  assert.match(seoul, /jsonb_build_object\('limit', 3, 'dispatchId', v_dispatch_id,\s*'schedulerProjectRef', p_ref, 'schedulerEnvironment', p_environment\)/);
  assert.match(seoul, /timeout_milliseconds := 75000/);
  assert.doesNotMatch(seoul, /vault\.|x-reball-reconcile-secret|Authorization|apikey/i);
  assert.match(seoul, /revoke all on function public\.payment_reconcile_scheduler_secret_hash_v1\(\)\s*from public, anon, authenticated, service_role/i);
  assert.match(seoul, /grant execute on function public\.consume_reconcile_dispatch_v1\(uuid,text,text\) to service_role/);
  assert.match(seoul, /consumed_at is null[\s\S]*?interval '90 seconds'/);
  // the original job targets the same function and carries no region, so the new file is the only region source
  assert.doesNotMatch(migration, /x-region/);
});
