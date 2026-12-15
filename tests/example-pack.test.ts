/**
 * The example pack (examples/packs/hello-world) installs the documented way
 * and works, and the tests that need a pack run with it.
 *
 * A clone has no pack. Here a copy of the committed tree is made
 * (tests/clone.ts), the example is copied to its `packs/hello-world/` — what
 * docs/PACKS.md tells a developer to do — and nothing else is done by hand:
 *
 *   1. the list of installed packs (packs/index.ts) is not in the copy; the
 *      typecheck writes it;
 *   2. `tsc --noEmit`, `tsc --noEmit -p ui/server`, `tsc --noEmit -p tests`
 *      pass with the pack's code included;
 *   3. the client build has the pack's tab as its own chunk;
 *   4. the core tests that have a part for an installed pack run that part:
 *      modules (registry, sources, the server with the pack's routes, tab and
 *      agent), config (the module's schema fragment), agents-lint (the pack's
 *      agent renders) and neutral-lint (nothing of the pack is named in the
 *      core);
 *   5. the pack's own test runs with `npm run test:packs`;
 *   6. removing the directory removes the pack: the registry is empty again.
 *
 * The working tree is not touched. SWARM_EXAMPLE_PACK_CHECK=skip skips the
 * copy (set for test runs inside a copy). Run: npm test.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXAMPLE_PACK, examplePackDir, freshClone, packDirs, treeFiles } from "./clone.ts";
import { withoutDataDir } from "./data-dir.ts";

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

// --- the example, where it is ----------------------------------------------------------
const example = examplePackDir(REPO);
const exampleFiles = treeFiles(REPO).filter((f) => f.startsWith(`examples/packs/${EXAMPLE_PACK}/`)).map((f) => f.slice(`examples/packs/${EXAMPLE_PACK}/`.length));
for (const f of ["README.md", "pack.json", "pack.ts", "agents/greeter.md", "engine/greeting.ts", "engine/greeting-cli.ts", "server/greeting.ts", "client/index.tsx", "client/GreetingTab.tsx", "tests/greeting.test.ts"]) ok(exampleFiles.includes(f), `the example has ${f}`);
ok(new RegExp(`name: "${EXAMPLE_PACK}"`).test(fs.readFileSync(path.join(example, "pack.ts"), "utf8")), "the example pack is named after its directory");
const guide = fs.readFileSync(path.join(REPO, "docs", "PACKS.md"), "utf8");
ok(guide.includes(`npx tsx engine/cli.ts pack add examples/packs/${EXAMPLE_PACK}`) && /Build your first module/.test(guide) && /## Installing a pack/.test(guide), "docs/PACKS.md walks through installing it, with the pack command");
for (const f of exampleFiles.filter((x) => /^(pack\.ts|pack\.json|agents\/|engine\/|server\/|client\/|tests\/)/.test(x))) ok(guide.includes(f), `… and names ${f}`);

if (process.env.SWARM_EXAMPLE_PACK_CHECK === "skip") {
  console.log(`example-pack: ok — ${checks} checks (the copy with the example installed is made by the outer run: SWARM_EXAMPLE_PACK_CHECK=skip)`);
  process.exit(0);
}

// --- a copy of the tree with the example installed ------------------------------------------
const installedHere = packDirs(REPO);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-example-pack-"));
const copy = path.join(tmp, "checkout");
const files = freshClone(REPO, copy, { packs: { [EXAMPLE_PACK]: example } });
same(files.filter((f) => f.startsWith("packs/")), ["packs/README.md"], "the tree itself has no pack");
ok(fs.existsSync(path.join(copy, "packs", EXAMPLE_PACK, "pack.ts")) && !fs.existsSync(path.join(copy, "packs", "index.ts")), "the example is copied into packs/, and the list of installed packs is not written yet");

const env: NodeJS.ProcessEnv = { ...withoutDataDir(process.env), SWARM_NO_PACK_CHECK: "skip", SWARM_EXAMPLE_PACK_CHECK: "skip" };
function run(what: string, cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { cwd: copy, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  checks++;
  assert.equal(r.status, 0, `with the example pack installed, ${what} failed (the copy is kept at ${copy}):\n${out.slice(-6000)}`);
  return out;
}
const bin = (name: string) => path.join(REPO, "node_modules", ".bin", name);
const registry = () => fs.readFileSync(path.join(copy, "packs", "index.ts"), "utf8");

// 1 + 2. The typecheck writes the registry, and passes with the pack's code.
run("the typecheck of the engine, the Slack bot, the scripts and the pack's engine code", "npm", ["run", "--silent", "typecheck"]);
ok(/import helloWorld from "\.\/hello-world\/pack\.js";/.test(registry()) && /INSTALLED_PACKS: PackDefinition\[\] = \[helloWorld\];/.test(registry()), "the typecheck wrote the list of installed packs: the example");
run("the typecheck of the server and the pack's server code", bin("tsc"), ["--noEmit", "-p", "ui/server"]);
run("the typecheck of the tests and the pack's tests", bin("tsc"), ["--noEmit", "-p", "tests"]);

// 3. The client build.
run("the client build", "npm", ["--prefix", "ui/client", "run", "build"]);
const assets = fs.readdirSync(path.join(copy, "ui", "client", "dist", "assets"));
ok(assets.some((a) => /^GreetingTab-.*\.js$/.test(a)) && assets.some((a) => /^GreetingTab-.*\.css$/.test(a)), "the pack's tab is its own chunk, with its own style sheet");
const entry = assets.filter((a) => /^index-.*\.(js|css)$/.test(a)).map((a) => fs.readFileSync(path.join(copy, "ui", "client", "dist", "assets", a), "utf8")).join("\n");
ok(entry.length > 1000 && !entry.includes("hw-greeting") && !entry.includes("Ask the greeter"), "… not part of what every page load downloads");

// 4. The core tests that have a part for an installed pack.
const tsx = bin("tsx");
const modules = run("tests/modules.test.ts", tsx, ["tests/modules.test.ts"]);
ok(/^modules: ok — \d+ checks$/m.test(modules), "the module tests ran their pack part (registry, sources, the server with the pack's routes, tab and agent)");
const config = run("tests/config.test.ts", tsx, ["tests/config.test.ts"]);
ok(/^ok — \d+ checks$/m.test(config), "the config tests ran with the pack's schema fragment");
const agentsLint = run("tests/agents-lint.test.ts", tsx, ["tests/agents-lint.test.ts"]);
ok(/^agents-lint: ok/m.test(agentsLint), "the pack's agent renders and passes the lint");
const neutral = run("tests/neutral-lint.test.ts", tsx, ["tests/neutral-lint.test.ts"]);
ok(/^neutral-lint: ok — .*; 1 pack module\(s\) checked for by name/m.test(neutral), "the core names nothing the pack brings");

// 5. The pack's own test.
const packTests = run("npm run test:packs", "npm", ["run", "--silent", "test:packs"]);
ok(/^greeting: ok — \d+ checks$/m.test(packTests), "the pack's own test ran");

// 6. Removing the directory removes the pack.
fs.rmSync(path.join(copy, "packs", EXAMPLE_PACK), { recursive: true, force: true });
run("the typecheck after removing the pack", "npm", ["run", "--silent", "typecheck"]);
ok(/INSTALLED_PACKS: PackDefinition\[\] = \[\];/.test(registry()), "with the directory gone the list is empty again");
same(packDirs(REPO), installedHere, "the working tree was not touched: the example was installed in the copy only");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`example-pack: ok — ${checks} checks; the example pack installed into a copy of the tree: typecheck, client build, the pack parts of the core tests and the pack's own test pass`);
