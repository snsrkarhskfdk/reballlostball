import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, linkSync, unlinkSync, symlinkSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

// Test the actual CLI on synthetic inventory only. The Windows job uses NTFS
// junctions, which do not require symbolic-link privileges.
test("private Edge snapshots stay outside the checkout, including ancestor aliases", () => {
  const cli = resolve("docs/operations/release-control/tools/check_edge_snapshot.mjs");
  const root = mkdtempSync(join(tmpdir(), "rb-path-"));
  const repo = join(root, "checkout");
  const names = Array.from({ length:17 }, (_, i) => "demo-" + String.fromCharCode(97+i));
  const alias = (source, target) => symlinkSync(source, target, process.platform === "win32" ? "junction" : "dir");
  function inventory(dir) {
    mkdirSync(dir,{recursive:true});
    for (const slug of [...names, "site", "site-header-test"]) {
      writeFileSync(join(dir, slug + ".json"), JSON.stringify({
        slug, version:1, verify_jwt:false, hash:"a".repeat(64),
        files:[{name:"index.ts",content:'Deno.serve(() => new Response("SYNTHETIC_SOURCE_ONLY"));'}],
      }));
    }
    return dir;
  }
  function check(dir, allow = false) {
    const r = spawnSync(process.execPath, [cli, dir, "--digests"], {cwd:repo,encoding:"utf8"});
    assert.equal(r.status, allow ? 0 : 2);
    assert.doesNotMatch(r.stdout + r.stderr, /SYNTHETIC_SOURCE_ONLY/);
    if (allow) assert.equal(Object.keys(JSON.parse(r.stdout)).length,19);
    else assert.equal(r.stdout, "");
  }
  try {
    const sb = join(repo, "supabase");
    mkdirSync(join(sb,"functions"),{recursive:true});
    writeFileSync(join(sb,"config.toml"),names.map(n => "[functions."+n+"]\nverify_jwt = false").join("\n"));
    for (const n of names) {
      const dir = join(sb,"functions",n);
      mkdirSync(dir);
      writeFileSync(join(dir,"index.ts"),"Deno.serve(() => new Response());");
    }
    check(inventory(join(repo, "inside")));
    check(inventory(join(repo, "..private")));
    check(inventory(join(repo,"inner","snapshots")));
    check(repo);
    check(join(root,"missing"));
    const good = inventory(join(root,"private","snapshots"));
    check(good,true);
    alias(join(repo,"inner"),join(root,"alias-in"));
    check(join(root,"alias-in","snapshots"));
    alias(join(root,"private"),join(repo,"alias-out"));
    check(join(repo,"alias-out","snapshots"));
    alias(good,join(root,"direct"));
    check(join(root,"direct"));
    const copy = join(repo,"copy.json");
    linkSync(join(good,"site.json"),copy);
    check(good);
    unlinkSync(copy);
    check(good,true);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
