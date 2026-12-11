// Offline. Supply a private directory of <slug>.json get_edge_function results.
// The output contains digests, version numbers and file paths only. No deployment.
// From repo root: node docs/operations/release-control/tools/check_edge_snapshot.mjs <dir>
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, lstatSync, realpathSync } from "node:fs";
import { resolve, join, posix, relative, isAbsolute, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
const hash = data => createHash("sha256").update(data).digest("hex");
const read = p => readFileSync(p, "utf8");
const inventory = new URL("../receipts/EDGE_ROLLBACK_20261211.json", import.meta.url);
const root = "supabase/functions";
const sorted = entries => Object.fromEntries(entries.sort(([a],[b])=>a<b?-1:a>b?1:0));
const digest = files => hash(JSON.stringify(sorted(Object.entries(files).map(([name,src])=>[name,hash(src)]))));
const pinned = /^import "https:\/\/raw\.githubusercontent\.com\/snsrkarhskfdk\/reballlostball\/([0-9a-f]{40})\/supabase\/functions\/([a-z-]+)\/index\.ts";\s*$/;
function bundle(slug, load) {
  const files = {};
  function visit(name) {
    assert(name === slug + "/index.ts" || /^_shared\/[a-z0-9_-]+\.ts$/.test(name));
    if (Object.hasOwn(files,name)) return;
    const contents = load(name);
    assert.equal(typeof contents,"string");
    files[name] = contents;
    for (const [,target] of contents.replace(/^\s*\/\/.*$/gm, "").matchAll(/(?:\bfrom\s*|\bimport\s*)["']([^"']+)["']/g)) {
      assert(target.startsWith("."));
      visit(posix.join(posix.dirname(name),target));
    }
  }
  visit(slug + "/index.ts");
  return files;
}
function main() {
  assert([3,4].includes(process.argv.length));
  const folder = resolve(process.argv[2]);
  // Compare actual path components. "..private" is not the parent. A junction
  // or symlink in a parent may also point an external path into the checkout.
  const outside = (checkout, target) => {
    const path = relative(checkout, target);
    return path === ".." || path.startsWith(".." + sep) || isAbsolute(path);
  };
  const info = lstatSync(folder);
  assert(info.isDirectory() && !info.isSymbolicLink());
  assert(outside(process.cwd(), folder) && outside(realpathSync.native(process.cwd()), realpathSync.native(folder)),
    "Keep private snapshots outside checkout");
  const config = [...read("supabase/config.toml").matchAll(/^\[functions\.([a-z-]+)\]\s+verify_jwt\s*=\s*(false|true)/gm)];
  const candidate = new Set(config.map(m=>m[1]));
  assert.equal(candidate.size,17);
  assert(config.every(m=>m[2]==="false"));
  assert.deepEqual([...candidate].sort(),readdirSync(root).filter(x=>x!=="_shared").sort());
  const slugs = [...candidate,"site","site-header-test"].sort();
  assert.deepEqual(readdirSync(folder).sort(),slugs.map(s=>s+".json").sort());
  const records = {};
  for (const slug of slugs) {
    const file = join(folder,slug+".json");
    const fileInfo = lstatSync(file);
    assert(fileInfo.isFile() && fileInfo.nlink === 1, "Regular unshared snapshot files only");
    const fn = JSON.parse(read(file).replace(/^\uFEFF/,""));
    const bundleHash = fn.ezbr_sha256 ?? fn.hash;
    assert(fn.slug===slug && fn.verify_jwt===false && Number.isInteger(fn.version) && fn.version>0);
    assert(/^[0-9a-f]{64}$/.test(bundleHash));
    const files = {};
    for (const {name,content} of fn.files) {
      assert(name==="index.ts" || name===slug+"/index.ts" || /^_shared\/[a-z0-9_-]+\.ts$/.test(name));
      const key = name==="index.ts" ? slug+"/index.ts" : name;
      assert(!Object.hasOwn(files,key) && typeof content==="string" && content.trim().length>0);
      files[key] = content;
    }
    const entry = slug+"/index.ts";
    assert(Object.hasOwn(files,entry));
    const record = records[slug] = { version: fn.version, verify_jwt: false, bundle_sha256: bundleHash,
      exported_files: Object.keys(files).length, export_sha256: digest(files) };
    if (!candidate.has(slug)) continue;
    const stub = pinned.exec(files[entry]);
    if (stub) {
      assert.equal(stub[2],slug);
      record.pinned_commit=stub[1];
    }
    const old = bundle(slug, name => stub ?
      execFileSync("git",["show",stub[1]+":"+root+"/"+name],{encoding:"utf8"}) : files[name]);
    const current = bundle(slug, name=>read(join(root,name)));
    assert(current[entry].includes("Deno.serve("));
    record.resolved_old_sha256=digest(old);
    record.candidate_sha256=digest(current);
    record.entry_changed=old[entry]!==current[entry];
    record.shared_delta=[...new Set([...Object.keys(old),...Object.keys(current)])]
      .filter(name=>name!==entry && old[name]!==current[name]).sort();
  }
  if (process.argv[3]==="--digests") {
    console.log(JSON.stringify(records,null,2));
    return;
  }
  assert.equal(process.argv.length,3);
  assert(isDeepStrictEqual(records,JSON.parse(read(inventory))));
  console.log("Verified all 19 exported source sets and 17 candidate graphs. Hosted restore NOT_RUN.");
}
try { main(); } catch {
  console.error("STOP: inventory, source, Git history, config or digest mismatch. Never print source files.");
  process.exitCode=2;
}
