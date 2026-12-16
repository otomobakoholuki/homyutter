#!/usr/bin/env node
// wrangler.jsonc から Workers Script Upload API 用の metadata JSON を作る（API で直接アップロードするとき用）。
//
//   node tools/make-upload-metadata.mjs [main_module] > /tmp/worker-metadata.json
//
// main_module の既定は "worker.mjs"（custom.cloudflare の cf.py upload-worker がこの名前でスクリプトを送るため）。
// 出力に含めるもの: main_module / compatibility_date / compatibility_flags / keep_bindings ["secret_text"] /
//   bindings（d1・kv_namespace・ratelimit・plain_text）。
// シークレット（ADMIN_TOKEN, BLOCKED_TERMS）は書かない。keep_bindings: ["secret_text"] で本番の値をそのまま残す。
// bindings に列挙しなかったバインディングはアップロードで消えるので、wrangler.jsonc に全部書いておくこと。
import { readFileSync } from "node:fs";

const mainModule = process.argv[2] ?? "worker.mjs";
const config = JSON.parse(
  readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => !/^\s*\/\//.test(l))
    .join("\n")
);

const known = new Set(["$schema", "name", "main", "compatibility_date", "compatibility_flags", "workers_dev", "d1_databases", "kv_namespaces", "ratelimits", "vars"]);
const unknown = Object.keys(config).filter((k) => !known.has(k));
if (unknown.length) {
  console.error(`wrangler.jsonc に未対応のキーがあります（metadata に入らず本番から消える恐れ）: ${unknown.join(", ")}`);
  process.exit(1);
}

const bindings = [];
for (const d of config.d1_databases ?? []) bindings.push({ name: d.binding, type: "d1", database_id: d.database_id });
for (const k of config.kv_namespaces ?? []) bindings.push({ name: k.binding, type: "kv_namespace", namespace_id: k.id });
for (const r of config.ratelimits ?? []) {
  if (!/^\d+$/.test(r.namespace_id) || ![10, 60].includes(r.simple?.period) || !(r.simple?.limit > 0)) {
    console.error(`ratelimits の設定が不正です: ${r.name}`);
    process.exit(1);
  }
  bindings.push({ name: r.name, type: "ratelimit", namespace_id: r.namespace_id, simple: { limit: r.simple.limit, period: r.simple.period } });
}
for (const [name, text] of Object.entries(config.vars ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
  bindings.push({ name, type: "plain_text", text: String(text) });
}

const metadata = {
  main_module: mainModule,
  compatibility_date: config.compatibility_date,
  compatibility_flags: config.compatibility_flags ?? [],
  keep_bindings: ["secret_text"],
  bindings
};
process.stdout.write(JSON.stringify(metadata, null, 2) + "\n");
