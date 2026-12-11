import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("transfer gate compares security, refuses ambiguous and incomplete inputs, logs no values", () => {
  const dir = mkdtempSync(join(tmpdir(), "rb-fingerprint-"));
  const before = join(dir, "before.json"), after = join(dir, "after.json");
  const digest = { count: 1, digest: "f".repeat(32) };
  const fp = { security: digest, public_functions: digest, policies: digest, table_grants: digest,
    row_counts: { orders: 1, payments: 1, profiles: 1, product_variants: 2 }, cron: [],
    migrations: { count: 1, latest: "20261211000000" }, vault_secret_names: ["fixture-only-private"],
    extensions: ["fixture 1"], storage_objects: 0, auth_users_count: 1 };
  try {
    writeFileSync(before, "\uFEFF" + JSON.stringify([{ fp }]));
    for (const [candidate, expected] of [
      [fp,0], [{fingerprint: fp},0], [{fp},0], [{...fp,security:{...digest,count:2}},1],
      [{...fp,auth_users_count:0},1], [{...fp,security:undefined},2],
      [{...fp,cron:{}},2], [{...fp, security:{}},2], [{...fp,orders:1},2], [{...fp,row_counts:{}},2],
      [{fp,fingerprint:fp},2], [null,2], [[],2], [[{fp},{fp}],2], [{},2],
    ]) {
      writeFileSync(after, JSON.stringify(candidate));
      const r = spawnSync(process.execPath, ["docs/operations/release-control/tools/compare_fingerprint.mjs", before, after], {encoding:"utf8"});
      assert.equal(r.status, expected);
      assert.doesNotMatch(r.stdout+r.stderr, /fixture-only-private|ffffffff/);
    }
    const legacy = { ...fp, security: undefined };
    for (const [left, right] of [[legacy, legacy], [fp, legacy], [legacy, fp]]) {
      writeFileSync(before, JSON.stringify(left));
      writeFileSync(after, JSON.stringify(right));
      const r = spawnSync(process.execPath, ["docs/operations/release-control/tools/compare_fingerprint.mjs", before, after], {encoding:"utf8"});
      assert.equal(r.status, 2);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /LEGACY_FINGERPRINT/);
      assert.doesNotMatch(r.stderr, /fixture-only-private|ffffffff/);
    }
  } finally { rmSync(dir, {recursive:true,force:true}); }
});
