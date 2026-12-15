// One-off restore helper: splits an esbuild bundle at its "// src/xxx.ts" markers
// and writes readable drafts (unicode escapes decoded, `var` -> `const`,
// `void 0` -> `undefined`, @__PURE__ removed). Drafts were then typed by hand.
// Usage: node tools/split-bundle.mjs <bundle.mjs> <outDir>
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";

const [, , bundlePath, outDir] = process.argv;
if (!bundlePath || !outDir) {
  console.error("usage: node tools/split-bundle.mjs <bundle.mjs> <outDir>");
  process.exit(1);
}
const src = readFileSync(bundlePath, "utf8");

// Decode \uXXXX, \u{XXXXX}, \xXX when the result is a printable non-ASCII char
// and the backslash is not itself escaped.
function decode(s) {
  return s.replace(/(\\*)\\(?:u\{([0-9A-Fa-f]+)\}|u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2}))/g, (all, pre, cp1, cp2, cp3) => {
    if (pre.length % 2 === 1) return all; // escaped backslash
    const cp = parseInt(cp1 ?? cp2 ?? cp3, 16);
    if (cp < 0xa0 || cp === 0x2028 || cp === 0x2029 || (cp >= 0xd800 && cp <= 0xdfff) || cp === 0xfeff) return all;
    return pre + String.fromCodePoint(cp);
  });
}

const parts = src.split(/^\/\/ (src\/[\w/.-]+\.ts)\n/m);
mkdirSync(outDir, { recursive: true });
for (let i = 1; i < parts.length; i += 2) {
  const name = parts[i];
  let body = parts[i + 1];
  body = body
    .split("\n")
    .map((line) => (line.length > 5000 ? line : decode(line)))
    .join("\n")
    .replace(/^var /gm, "const ")
    .replace(/\/\* @__PURE__ \*\/ /g, "")
    .replace(/\bvoid 0\b/g, "undefined");
  const out = join(outDir, basename(name));
  writeFileSync(out, body);
  console.log(out, body.length);
}
