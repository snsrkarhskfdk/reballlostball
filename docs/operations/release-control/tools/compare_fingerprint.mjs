// Usage: node tools/compare_fingerprint.mjs before.json after.json
// 0 = identical captured fields; 1 = different; 2 = invalid/incomplete input.
// Never print fingerprint values. Matching captured fields is not full restore proof.
import { readFileSync } from "node:fs";
const keys = ["row_counts","public_functions","policies","table_grants","cron","vault_secret_names","extensions","migrations","storage_objects","auth_users_count"];
const isRecord = v => v !== null && typeof v === "object" && !Array.isArray(v);
const nat = v => Number.isSafeInteger(v) && v >= 0;
const digest = v => typeof v === "string" && /^[0-9a-f]{32}$/i.test(v);
const nonempty = v => typeof v === "string" && v.length > 0;
const summary = v => isRecord(v) && nat(v.count) && (v.count === 0 ? v.digest === null || digest(v.digest) : digest(v.digest));
const valid = v => isRecord(v) && Object.keys(v).every(k => keys.includes(k) || k === "security")
  && (!Object.hasOwn(v,"security") || (summary(v.security) && v.security.count>0))
  && keys.every(k => Object.hasOwn(v,k))
  && isRecord(v.row_counts) && ["orders","payments","profiles","product_variants"].every(k => Object.hasOwn(v.row_counts,k)) && Object.values(v.row_counts).every(nat)
  && ["public_functions","policies","table_grants"].every(k => summary(v[k]))
  && Array.isArray(v.cron) && v.cron.every(j => isRecord(j) && nonempty(j.name) && nonempty(j.schedule) && typeof j.active === "boolean" && digest(j.cmd_md5))
  && new Set(v.cron.map(j => j.name)).size === v.cron.length
  && ["vault_secret_names","extensions"].every(k => Array.isArray(v[k]) && v[k].every(nonempty))
  && isRecord(v.migrations) && nat(v.migrations.count) && (v.migrations.count === 0 ? v.migrations.latest === null : nonempty(v.migrations.latest))
  && nat(v.storage_objects) && nat(v.auth_users_count);
const canonical = v => Array.isArray(v) ? v.map(canonical) : isRecord(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k,canonical(v[k])])) : v;
const load = p => {
  const value = JSON.parse(readFileSync(p,"utf8").replace(/^\uFEFF/,""));
  const j = Array.isArray(value) && value.length === 1 && isRecord(value[0]?.fp) ? value[0] : value;
  if (isRecord(j) && Object.hasOwn(j,"fp") && Object.hasOwn(j,"fingerprint")) throw new Error("multiple fingerprints");
  return j?.fp ?? j?.fingerprint ?? j;
};
try {
  if (process.argv.length !== 4) throw new Error("usage");
  const [a,b] = [load(process.argv[2]),load(process.argv[3])];
  if (!valid(a) || !valid(b)) throw new Error("schema");
  if (!a.security || !b.security) {
    console.error("LEGACY_FINGERPRINT: recapture both sides before cutover");
    process.exit(2);
  }
  const changed = [...new Set([...Object.keys(a),...Object.keys(b)])].filter(k => JSON.stringify(canonical(a[k])) !== JSON.stringify(canonical(b[k])));
  console.log(changed.length ? "DIFF: " + changed.join(", ") : "IDENTICAL");
  process.exitCode = changed.length ? 1 : 0;
} catch {
  console.error("INVALID_FINGERPRINT_OR_ARGUMENTS");
  process.exitCode = 2;
}
