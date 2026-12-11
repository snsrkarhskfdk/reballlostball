// Hosted TEST replay lexical preflight. Node 22+, no dependencies, no DB/network.
// Usage (repo root): node docs/operations/release-control/tools/check_hosted_test_replay.mjs
// Exit 2 = blocked/inventory failure; exit 3 = no lexical findings, STILL NOT AUTHORIZED.
// Self-test: append --self-test. Exit 0 applies ONLY to synthetic/static test results.
// A separately reviewed isolated replay plan must prove cron and outbound containment
// BEFORE applying history; a post-restore cron disable is insufficient.
// Never edit historical migration ledger, touch SL or run SQL just to make this check green.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

function inspectReplay(files) {
  const required = ["20260828060000_payment_reconcile_scheduler.sql","20261211000000_payment_reconcile_seoul_region.sql"];
  const issues = [];
  if (!Array.isArray(files) || files.length === 0) return [{file:"(inventory)",code:"EMPTY_OR_INVALID_INVENTORY"}];
  const names = new Set();
  for (const file of files) {
    if (!file || typeof file.name !== "string" || !/^(?:000[1-7]|\d{14})_[a-zA-Z0-9_-]+\.sql$/.test(file.name) || typeof file.sql !== "string" || !file.sql.trim()) {
      issues.push({file:"(inventory)",code:"INVALID_MIGRATION_ENTRY"}); continue;
    }
    if (names.has(file.name)) issues.push({file:file.name,code:"DUPLICATE_MIGRATION"});
    names.add(file.name);
    // Conservative lexical scan, including comments, strings and dormant functions.
    // The new owner-only function intentionally contains a PROD allowlist entry.
    // Active historical jobs must still be fenced before any hosted replay.
    if (/qbftalhhyfcndanrcwpy/i.test(file.sql)) issues.push({file:file.name,code:"PRODUCTION_REF_PRESENT"});
    if (/\bnet\s*\.\s*"?http_(?:post|get|delete)"?\s*\(/i.test(file.sql) ||
        (/\bcron\s*\.\s*"?schedule(?:_in_database)?"?\s*\(/i.test(file.sql) &&
         /https?:\/\/|http_|pg_net|reconcile-payments/i.test(file.sql))) {
      issues.push({file:file.name,code:"NETWORK_SCHEDULER_OR_REQUEST_PRESENT"});
    }
  }
  for (const name of required) if (!names.has(name)) issues.push({file:name,code:"REQUIRED_HISTORY_MISSING"});
  return issues;
}

function runChecks(actual, inspect) {
  const clean=["20260828060000_payment_reconcile_scheduler.sql","20261211000000_payment_reconcile_seoul_region.sql"].map(name=>({name,sql:"select 1;"}));
  const fixture=sql=>[...clean,{name:"20261212000000_synthetic.sql",sql}];
  const has=(items,code)=>items.some(y=>y.code===code);
  const checks=[
    ["actual legacy and Seoul both blocked",actual,x=>clean.every(n=>x.some(y=>y.file===n.name&&y.code==="PRODUCTION_REF_PRESENT")&&x.some(y=>y.file===n.name&&y.code==="NETWORK_SCHEDULER_OR_REQUEST_PRESENT"))],
    ["legacy four-digit ledger entries scanned",fixture("select 1").concat({name:"0001_init.sql",sql:"select 1"}),x=>x.length===0],
    ["unknown four-digit entry blocked",fixture("select 1").concat({name:"0008_extra.sql",sql:"select 1"}),x=>has(x,"INVALID_MIGRATION_ENTRY")],
    ["empty blocked",[],x=>has(x,"EMPTY_OR_INVALID_INVENTORY")],
    ["missing history blocked",clean.slice(1),x=>has(x,"REQUIRED_HISTORY_MISSING")],
    ["duplicate blocked",[...clean,clean[0]],x=>has(x,"DUPLICATE_MIGRATION")],
    ["bad filename blocked",[...clean,{name:"unexpected.sql",sql:"select 1"}],x=>has(x,"INVALID_MIGRATION_ENTRY")],
    ["empty SQL blocked",[...clean,{name:"20261212000000_empty.sql",sql:" "}],x=>has(x,"INVALID_MIGRATION_ENTRY")],
    ["uppercase production reference blocked",fixture("SELECT '"+ "qbftalhhyfcndanrcwpy".toUpperCase()+"';"),x=>has(x,"PRODUCTION_REF_PRESENT")],
    ["direct HTTP blocked",fixture("SELECT net.http_post(url := 'https://synthetic.invalid');"),x=>has(x,"NETWORK_SCHEDULER_OR_REQUEST_PRESENT")],
    ["quoted HTTP blocked",fixture('SELECT net."http_get" (url := \'https://synthetic.invalid\');'),x=>has(x,"NETWORK_SCHEDULER_OR_REQUEST_PRESENT")],
    ["cron URL blocked",fixture("SELECT cron.schedule('x','* * * * *','https://synthetic.invalid');"),x=>has(x,"NETWORK_SCHEDULER_OR_REQUEST_PRESENT")],
    ["clean lexical inventory",clean,x=>x.length===0],
    ["SQL-only expiry schedule",fixture("SELECT cron.schedule('expiry','*/2 * * * *','select public.expire()');"),x=>x.length===0]
  ];
  return checks.map(([name,files,ok])=>({name,pass:ok(inspect(files))}));
}

function main() {
  const args = process.argv.slice(2);
  const selfTest = args.length === 1 && args[0] === "--self-test";
  if (args.length && !selfTest) throw new Error("INVALID_USAGE");
  const dir = resolve("supabase/migrations");
  const entries = readdirSync(dir, { withFileTypes: true });
  if (entries.some(e => !e.isFile())) throw new Error("UNEXPECTED_MIGRATION_DIRECTORY_ENTRY");
  const files = entries.map(e => ({name:e.name, sql:readFileSync(join(dir,e.name),"utf8")}));
  if (selfTest) {
    const actual = files.filter(f => ["20260828060000_payment_reconcile_scheduler.sql","20261211000000_payment_reconcile_seoul_region.sql"].includes(f.name));
    const tests = runChecks(actual,inspectReplay);
    console.log(JSON.stringify({scope:"STATIC_SELF_TEST_ONLY",tests},null,2));
    process.exitCode = tests.every(t=>t.pass) ? 0 : 2;
    return;
  }
  const issues = inspectReplay(files);
  console.log(JSON.stringify({status:issues.length ? "BLOCKED" : "STATIC_CLEAR_NOT_AUTHORIZED", scanned:files.length, issues},null,2));
  process.exitCode = issues.length ? 2 : 3;
}
try { main(); } catch {
  console.error(JSON.stringify({status:"BLOCKED",reason:"INVENTORY_OR_USAGE_ERROR"}));
  process.exitCode = 2;
}
