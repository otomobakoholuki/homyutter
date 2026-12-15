// 本番バンドルと、復元ソースから esbuild したバンドルを比較する。
// - "// src/xxx.ts" のモジュール境界コメントは除く（assets.ts を分けたぶん並びが変わるため）
// - 埋め込みアセット（HOMYU_AVATAR / LOGO_PNG_B64）は値が同一かを別に確認し、行としては除く
// 残りのコードが1行も違わなければ「機能的に同一」とみなす。差分があれば表示して exit 1。
// Usage: node tools/compare-bundle.mjs <original.mjs> <rebuilt.js>
import { readFileSync } from "node:fs";

const [, , aPath, bPath] = process.argv;
if (!aPath || !bPath) {
  console.error("usage: node tools/compare-bundle.mjs <original.mjs> <rebuilt.js>");
  process.exit(2);
}

const ASSETS = ["HOMYU_AVATAR", "LOGO_PNG_B64"];

function load(path) {
  const lines = readFileSync(path, "utf8").split("\n");
  const assets = {};
  const code = [];
  for (const line of lines) {
    if (/^\/\/ src\/[\w/.-]+\.ts$/.test(line)) continue;
    const asset = ASSETS.find((n) => line.startsWith(`var ${n} = `));
    if (asset) {
      assets[asset] = line;
      continue;
    }
    code.push(line);
  }
  while (code.length && code[code.length - 1] === "") code.pop();
  return { assets, code: code.filter((l, i, arr) => !(l === "" && arr[i - 1] === "")) };
}

const a = load(aPath);
const b = load(bPath);
let ok = true;

for (const n of ASSETS) {
  const same = a.assets[n] !== undefined && a.assets[n] === b.assets[n];
  console.log(`${same ? "OK  " : "DIFF"} asset ${n} (${(a.assets[n] ?? "").length} chars)`);
  if (!same) ok = false;
}

// simple LCS-free line diff: walk both and report first divergences with context
let diffs = 0;
const max = Math.max(a.code.length, b.code.length);
let i = 0;
let j = 0;
while (i < a.code.length || j < b.code.length) {
  if (a.code[i] === b.code[j]) {
    i++;
    j++;
    continue;
  }
  // try to resync within a small window
  let synced = false;
  for (let k = 1; k <= 20 && !synced; k++) {
    if (a.code[i + k] !== undefined && a.code[i + k] === b.code[j]) {
      for (let t = 0; t < k; t++) console.log(`- [orig ${i + t + 1}] ${a.code[i + t].slice(0, 200)}`);
      i += k;
      synced = true;
    } else if (b.code[j + k] !== undefined && b.code[j + k] === a.code[i]) {
      for (let t = 0; t < k; t++) console.log(`+ [new  ${j + t + 1}] ${b.code[j + t].slice(0, 200)}`);
      j += k;
      synced = true;
    }
  }
  if (!synced) {
    if (i < a.code.length) console.log(`- [orig ${i + 1}] ${a.code[i].slice(0, 200)}`);
    if (j < b.code.length) console.log(`+ [new  ${j + 1}] ${b.code[j].slice(0, 200)}`);
    i++;
    j++;
  }
  diffs++;
  if (diffs > 60) {
    console.log("... too many differences, stopping");
    break;
  }
}
console.log(`code lines: orig=${a.code.length} new=${b.code.length} (max ${max}), differing hunks: ${diffs}`);
if (diffs) ok = false;
console.log(ok ? "RESULT: identical (except module markers / asset placement)" : "RESULT: DIFFERENT");
process.exit(ok ? 0 : 1);
