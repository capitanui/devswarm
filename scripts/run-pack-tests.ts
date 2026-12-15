/**
 * Runs the tests each pack in the packs folder brings: every
 * packs/<name>/tests/*.test.ts — the demo pack's among them — one after the
 * other, stopping at the first failure. With the folder empty there is
 * nothing to run. Part of `npm test` (the core tests are `test:core`).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PACKS = path.join(ROOT, "packs");

const files: string[] = [];
for (const pack of fs.existsSync(PACKS) ? fs.readdirSync(PACKS).sort() : []) {
  const dir = path.join(PACKS, pack, "tests");
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
  for (const f of fs.readdirSync(dir).sort()) if (f.endsWith(".test.ts")) files.push(path.join(dir, f));
}
if (!files.length) console.log("pack tests: no pack brings tests");
for (const file of files) {
  const r = spawnSync(path.join(ROOT, "node_modules", ".bin", "tsx"), [file], { cwd: ROOT, stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`pack test failed: ${path.relative(ROOT, file)}`);
    process.exit(r.status ?? 1);
  }
}
