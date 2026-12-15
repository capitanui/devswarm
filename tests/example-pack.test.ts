/**
 * The demo pack (packs/hello-world) ships in the packs folder, is found there
 * by itself, is enabled nowhere, and works once it is enabled; and the tests
 * that need a pack run with it.
 *
 * A clone has the demo pack and no other. Here a copy of the committed tree
 * is made (tests/clone.ts) and nothing is done by hand — the pack is not
 * copied anywhere, it is where a clone has it:
 *
 *   0. it is found and offered, not enabled: `pack list` says so, the default
 *      config lists no pack, and no module is on;
 *   1. the list of the packs found (packs/index.ts) is not in the copy; the
 *      typecheck writes it, with the demo pack;
 *   2. `tsc --noEmit`, `tsc --noEmit -p ui/server`, `tsc --noEmit -p tests`
 *      pass with the pack's code included;
 *   3. the client build has the pack's tab as its own chunk;
 *   4. the core tests that have a part for a pack run that part: modules
 *      (registry, sources, the server with the pack enabled: its routes, tab
 *      and agent), config (the module's schema fragment), agents-lint (the
 *      pack's agent renders) and neutral-lint (nothing of the pack is named
 *      in the core);
 *   5. the pack's own test runs with `npm run test:packs`;
 *   6. removing the directory removes the pack: the registry is empty again,
 *      and the core still compiles.
 *
 * The working tree is not touched. SWARM_EXAMPLE_PACK_CHECK=skip skips the
 * copy (set for test runs inside a copy). In a copy made without packs
 * (tests/no-pack-build.test.ts) there is no demo pack to look at: the test
 * says so and passes. Run: npm test.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXAMPLE_PACK, demoPackHere, examplePackDir, freshClone, packDirs, packFilesBesidesDemo, treeFiles } from "./clone.ts";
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

// --- the demo pack, where it is ---------------------------------------------------------
if (!demoPackHere(REPO)) {
  // A copy made to show that the core does not need the demo pack (tests/no-pack-build.test.ts).
  ok(!fs.existsSync(path.join(REPO, ".git")), "only a copy made without packs lacks the demo pack: a checkout has it");
  console.log(`example-pack: ok — ${checks} checks (the demo pack is not in this copy: nothing to look at)`);
  process.exit(0);
}
const example = examplePackDir(REPO);
const exampleFiles = treeFiles(REPO).filter((f) => f.startsWith(`packs/${EXAMPLE_PACK}/`)).map((f) => f.slice(`packs/${EXAMPLE_PACK}/`.length));
for (const f of ["README.md", "pack.json", "pack.ts", "agents/greeter.md", "engine/greeting.ts", "engine/greeting-cli.ts", "server/greeting.ts", "client/index.tsx", "client/GreetingTab.tsx", "tests/greeting.test.ts"]) ok(exampleFiles.includes(f), `the demo pack has ${f}`);
ok(new RegExp(`name: "${EXAMPLE_PACK}"`).test(fs.readFileSync(path.join(example, "pack.ts"), "utf8")), "the demo pack is named after its directory");
same(JSON.parse(fs.readFileSync(path.join(example, "pack.json"), "utf8")).template, true, "… and says that it is the one `pack new` copies");
ok(!fs.existsSync(path.join(REPO, "examples")), "it is in the packs folder, not in a folder of examples to copy from");
const guide = fs.readFileSync(path.join(REPO, "docs", "PACKS.md"), "utf8");
ok(guide.includes("npx tsx engine/cli.ts pack new <name>") && guide.includes(`packs/${EXAMPLE_PACK}`) && !guide.includes("examples/packs") && /Build your first module/.test(guide) && /## Installing a pack/.test(guide), "docs/PACKS.md walks through the demo pack where it is, and starts a new pack from a copy of it");
for (const f of exampleFiles.filter((x) => /^(pack\.ts|pack\.json|agents\/|engine\/|server\/|client\/|tests\/)/.test(x))) ok(guide.includes(f), `… and names ${f}`);
for (const doc of ["README.md", "docs/ARCHITECTURE.md", "packs/README.md", `packs/${EXAMPLE_PACK}/README.md`]) ok(!fs.readFileSync(path.join(REPO, doc), "utf8").includes("examples/packs"), `${doc} does not send anyone to the old place`);

if (process.env.SWARM_EXAMPLE_PACK_CHECK === "skip") {
  console.log(`example-pack: ok — ${checks} checks (the clone is made by the outer run: SWARM_EXAMPLE_PACK_CHECK=skip)`);
  process.exit(0);
}

// --- a copy of the tree: the demo pack is in its packs folder -------------------------------
const installedHere = packDirs(REPO);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-example-pack-"));
const copy = path.join(tmp, "checkout");
const files = freshClone(REPO, copy);
same(packFilesBesidesDemo(files), ["packs/README.md"], "of packs/ the tree has the README and the demo pack");
same([packDirs(copy), fs.existsSync(path.join(copy, "packs", EXAMPLE_PACK, "pack.ts")), fs.existsSync(path.join(copy, "packs", "index.ts"))], [[EXAMPLE_PACK], true, false], "the demo pack is the only pack of the copy, in its packs folder — nothing was copied there by hand — and the list of packs is not written yet");

const env: NodeJS.ProcessEnv = { ...withoutDataDir(process.env), SWARM_NO_PACK_CHECK: "skip", SWARM_EXAMPLE_PACK_CHECK: "skip" };
function run(what: string, cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { cwd: copy, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  checks++;
  assert.equal(r.status, 0, `in a clone, with the demo pack in its packs folder, ${what} failed (the copy is kept at ${copy}):\n${out.slice(-6000)}`);
  return out;
}
const bin = (name: string) => path.join(REPO, "node_modules", ".bin", name);
const registry = () => fs.readFileSync(path.join(copy, "packs", "index.ts"), "utf8");

// 0. Found, offered, not enabled. (`pack list` is the first command of the copy: the engine writes the registry it needs.)
{
  const list = run("pack list", bin("tsx"), ["engine/cli.ts", "pack", "list"]);
  same(list.split("\n")[0], `${EXAMPLE_PACK}  [available, not enabled — shipped with the swarm]  modules: greeting; agents: greeter, greeting-reviewer`, "pack list: the demo pack is found by itself, not enabled, and it says where it came from and what it brings");
  const fresh = run("the config of a fresh install", bin("tsx"), ["engine/cli.ts", "config"]);
  const cfg = JSON.parse(fresh.slice(fresh.indexOf("{")));
  same([cfg.packs, Object.values(cfg.modules as Record<string, { enabled: boolean }>).filter((m) => m.enabled), cfg.modules.greeting], [[], [], { enabled: false }], "a fresh install enables no pack and has no module on: the demo pack's module is there to switch on, and off");
  fs.rmSync(path.join(copy, "packs", "index.ts"));
}

// 1 + 2. The typecheck writes the registry, and passes with the pack's code.
run("the typecheck of the engine, the Slack bot, the scripts and the pack's engine code", "npm", ["run", "--silent", "typecheck"]);
ok(/import helloWorld from "\.\/hello-world\/pack\.js";/.test(registry()) && /INSTALLED_PACKS: PackDefinition\[\] = \[helloWorld\];/.test(registry()), "the typecheck wrote the list of the packs found: the demo pack");
run("the typecheck of the server and the pack's server code", bin("tsc"), ["--noEmit", "-p", "ui/server"]);
run("the typecheck of the tests and the pack's tests", bin("tsc"), ["--noEmit", "-p", "tests"]);

// 3. The client build.
run("the client build", "npm", ["--prefix", "ui/client", "run", "build"]);
const assets = fs.readdirSync(path.join(copy, "ui", "client", "dist", "assets"));
ok(assets.some((a) => /^GreetingTab-.*\.js$/.test(a)) && assets.some((a) => /^GreetingTab-.*\.css$/.test(a)), "the pack's tab is its own chunk, with its own style sheet");
const entry = assets.filter((a) => /^index-.*\.(js|css)$/.test(a)).map((a) => fs.readFileSync(path.join(copy, "ui", "client", "dist", "assets", a), "utf8")).join("\n");
ok(entry.length > 1000 && !entry.includes("hw-greeting") && !entry.includes("Ask the greeter"), "… not part of what every page load downloads: someone who never enables the pack never gets it");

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
same(packDirs(REPO), installedHere, "the working tree was not touched: the pack was removed in the copy only");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`example-pack: ok — ${checks} checks; the demo pack in the packs folder of a clone: found and not enabled; typecheck, client build, the pack parts of the core tests and the pack's own test pass`);
