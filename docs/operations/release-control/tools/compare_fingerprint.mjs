// Usage: node tools/compare_fingerprint.mjs before.json after.json
// Each file is either the raw fp object or the SQL result row {fp:{...}}. Exit 1 on any difference.
import { readFileSync } from "node:fs";
const load = (p) => { const j = JSON.parse(readFileSync(p, "utf8")); return j.fp ?? j.fingerprint ?? j; };
const [a, b] = [load(process.argv[2]), load(process.argv[3])];
const diffs = [];
const walk = (x, y, path) => {
  if (x && y && typeof x === "object" && typeof y === "object") {
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], `${path}.${k}`);
  } else if (JSON.stringify(x) !== JSON.stringify(y)) diffs.push(`${path}: ${JSON.stringify(x)} -> ${JSON.stringify(y)}`);
};
walk(a, b, "fp");
console.log(diffs.length ? `DIFF (${diffs.length})\n${diffs.join("\n")}` : "IDENTICAL");
process.exit(diffs.length ? 1 : 0);
