/**
 * Tests never touch the data directory of a running swarm.
 *
 * A swarm exports SWARM_DATA_DIR (and SWARM_ROOT, its earlier name) to every
 * process it starts, and the engine prefers SWARM_DATA_DIR. So `npm test` run
 * by an agent of the swarm, or from a shell that inherited the variable, sees
 * the live directory in its environment. A test that named its own directory
 * under SWARM_ROOT alone would then read and write the live `.swarm/`.
 *
 *   1. every test names its data directory under both names (tests/data-dir.ts);
 *   2. run with a data directory in the environment — a stand-in for the live
 *      one, holding a config and a feature — the tests that write feature
 *      records and start the server pass and leave it byte for byte as it was.
 *
 * Run: npm test.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { dataDirEnv, swarmRoot } from "../engine/config.ts";
import { dataDir, useDataDir, withoutDataDir } from "./data-dir.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);

let checks = 0;
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

// --- 1. both names, everywhere --------------------------------------------------------
same(dataDir("/x"), dataDirEnv("/x"), "the tests' helper names the directory the way the engine gives it to its children");
same(swarmRoot({ ...dataDir("/mine"), SOMETHING: "else" }), "/mine", "… which is what the engine then reads");
same(swarmRoot({ SWARM_DATA_DIR: "/live", SWARM_ROOT: "/mine" }), "/live", "SWARM_ROOT alone does not win over an inherited SWARM_DATA_DIR — the reason for this test");
same(swarmRoot(Object.assign({ SWARM_DATA_DIR: "/live" }, dataDir("/mine"))), "/mine", "… naming both does");
const stripped = withoutDataDir({ SWARM_DATA_DIR: "/live", SWARM_ROOT: "/live", PATH: "/bin" });
same(stripped, { PATH: "/bin" }, "a child that should use its working directory is given neither name");

const saved = { SWARM_DATA_DIR: process.env.SWARM_DATA_DIR, SWARM_ROOT: process.env.SWARM_ROOT };
useDataDir("/mine");
same([process.env.SWARM_DATA_DIR, process.env.SWARM_ROOT], ["/mine", "/mine"], "useDataDir points this process at the directory under both names");
for (const [k, v] of Object.entries(saved)) {
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

/** Test sources: tests/ and every pack's tests/. */
const sources = [
  ...fs.readdirSync(HERE).filter((f) => f.endsWith(".ts")).map((f) => path.join(HERE, f)),
  ...fs
    .readdirSync(path.join(REPO, "packs"), { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(REPO, "packs", e.name, "tests")))
    .flatMap((e) => fs.readdirSync(path.join(REPO, "packs", e.name, "tests")).filter((f) => f.endsWith(".ts")).map((f) => path.join(REPO, "packs", e.name, "tests", f))),
];
/** A line that names the earlier variable without the current one sets (or clears) only half of the setting. */
const halfNamed = (line: string): boolean => /\bSWARM_ROOT\b/.test(line) && !/\bSWARM_DATA_DIR\b/.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line);
const offenders: string[] = [];
for (const file of sources) {
  if (file === fileURLToPath(import.meta.url) || file === path.join(HERE, "data-dir.ts")) continue; // this test, and the helper that names both
  fs.readFileSync(file, "utf8")
    .split("\n")
    .forEach((line, i) => {
      if (halfNamed(line)) offenders.push(`${path.relative(REPO, file)}:${i + 1}: ${line.trim()}`);
    });
}
same(offenders, [], "no test names its data directory as SWARM_ROOT alone (use dataDir / useDataDir / withoutDataDir from tests/data-dir.ts)");
same([halfNamed("env: { ...process.env, SWARM_ROOT: root },"), halfNamed("process.env.SWARM_ROOT = dir;"), halfNamed("delete env.SWARM_ROOT;"), halfNamed("env: { ...process.env, ...dataDir(root) },"), halfNamed("  // SWARM_ROOT is the earlier name")], [true, true, true, false, false], "the rule catches what it should");
checks++;
assert.ok(sources.length > 10, "the test sources were found");

// --- 2. a data directory in the environment is left alone ---------------------------------
if (process.env.SWARM_ISOLATION_CHECK === "skip") {
  console.log(`isolation: ok — ${checks} checks (the run against a stand-in data directory is skipped: SWARM_ISOLATION_CHECK=skip)`);
  process.exit(0);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-isolation-"));
const live = path.join(tmp, "live");
fs.mkdirSync(path.join(live, ".swarm", "features"), { recursive: true });
fs.writeFileSync(
  path.join(live, ".swarm", "config.json"),
  JSON.stringify({ version: 6, app: { name: "LIVE", description: "the swarm that is running" }, harness: { default: "codex" }, projects: [{ name: "live", repo: "acme/live" }], tracker: { provider: "stub", team: "Live", issueUrlTemplate: "https://tracker.example.test/{key}", statusMap: { done: "Shipped" } } }),
);
fs.writeFileSync(path.join(live, ".swarm", "features", "LIVE-1.json"), JSON.stringify({ key: "LIVE-1" }));

/** Every file under `dir` with a digest of its content. */
function fingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const file = path.join(d, e.name);
      if (e.isDirectory()) walk(file);
      else out[path.relative(dir, file)] = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    }
  };
  walk(dir);
  return out;
}
const before = fingerprint(live);
same(Object.keys(before).sort(), [".swarm/config.json", ".swarm/features/LIVE-1.json"], "the stand-in for a live data directory");

// The environment a swarm gives its children: the current name alone, and both.
const inherited: Array<[string, NodeJS.ProcessEnv]> = [
  ["SWARM_DATA_DIR", { ...withoutDataDir(process.env), SWARM_DATA_DIR: live }],
  ["SWARM_DATA_DIR and SWARM_ROOT", { ...process.env, ...dataDir(live) }],
];
// The tests that write feature records through the CLI and start the server.
const runs: Array<[string, NodeJS.ProcessEnv]> = [
  ["launch-gate", inherited[0][1]],
  ["tracker-codehost", inherited[1][1]],
];
for (const [name, env] of runs) {
  const r = spawnSync(path.join(REPO, "node_modules", ".bin", "tsx"), [path.join(HERE, `${name}.test.ts`)], { cwd: REPO, env, encoding: "utf8", timeout: 300_000, maxBuffer: 64 * 1024 * 1024 });
  checks++;
  assert.equal(r.status, 0, `tests/${name}.test.ts fails when a data directory is in the environment:\n${`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000)}`);
  same(fingerprint(live), before, `tests/${name}.test.ts left the data directory in its environment as it was`);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`isolation: ok — ${checks} checks`);
