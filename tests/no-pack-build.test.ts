/**
 * The core builds and passes its tests with the packs folder emptied.
 *
 * A clone has one pack, the demo pack (packs/hello-world), found by itself
 * and enabled nowhere; any other packs/<name>/ is ignored by git, and the
 * list of the packs found (packs/index.ts) is generated. The core must not
 * need the demo pack, or any pack: whatever this checkout has under packs/, a
 * copy of it is made WITHOUT any packs/<name>/ (the working tree is not
 * touched), its pack registry is written (empty), and in the copy:
 *
 *   1. `tsc --noEmit` (engine, slack, scripts) and `tsc --noEmit -p ui/server`;
 *   2. the client build (`tsc -b && vite build`), which then holds no chunk of
 *      a pack;
 *   3. the core tests (`npm run test:core`), every one of them: none is
 *      skipped for want of a pack.
 *
 * Also checked here, on the real checkout: packs/index.ts is what the
 * generator writes, it is the only file of the core that imports from
 * packs/, and what git tracks and ignores under packs/: the README and the
 * demo pack are tracked; the registry and a pack dropped into packs/<name>/
 * are ignored, so installing one leaves `git status` clean.
 *
 * SWARM_NO_PACK_CHECK=skip skips the copy (it is set for the copy's own test
 * run, which would otherwise recurse). Run: npm test.
 */
import assert from "node:assert/strict";
import { withoutDataDir } from "./data-dir.ts";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { installedModules } from "../engine/modules.ts";
import { shippedPackNames } from "../engine/pack-install.ts";
import { installedPackNames, linkedPackNames, registrySource } from "../scripts/gen-pack-registry.ts";
import { EXAMPLE_PACK, packFilesBesidesDemo, privatePackNames, publicGitignore } from "./clone.ts";

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}

// --- the registry is generated, and is the only way into packs/ -------------------
ok(fs.readFileSync(path.join(REPO, "packs", "index.ts"), "utf8") === registrySource(installedPackNames()), "packs/index.ts is what scripts/gen-pack-registry.ts writes for the installed packs");
// … and it is this checkout's own, like every pack someone puts here: a clone gets the README and the demo pack.
if (fs.existsSync(path.join(REPO, ".git"))) {
  const git = (args: string[]) => spawnSync("git", ["-C", REPO, ...args], { encoding: "utf8" });
  // What is tracked, or would be by `git add -A` (the change this runs on may not be committed yet).
  const tracked = git(["ls-files", "-co", "--exclude-standard", "--", "packs"]).stdout.trim().split("\n").filter((f) => fs.existsSync(path.join(REPO, f)) && !privatePackNames(REPO).some((name) => f.startsWith(`packs/${name}/`)));
  checks++;
  assert.deepStrictEqual(packFilesBesidesDemo(tracked), ["packs/README.md"], "nothing under packs/ is tracked but its README and the demo pack");
  ok(["pack.ts", "pack.json", "README.md", "tests/greeting.test.ts"].every((f) => tracked.includes(`packs/${EXAMPLE_PACK}/${f}`)), "the demo pack is tracked: it ships with the swarm");
  const ignored = (f: string): boolean => git(["check-ignore", "-q", f]).status === 0;
  ok(ignored("packs/index.ts") && ignored("packs/some-pack/pack.ts") && ignored("packs/some-pack/engine/x.ts") && ignored("packs/some-pack"), "the pack registry and a pack put into packs/<name>/ are ignored");
  ok(!ignored(`packs/${EXAMPLE_PACK}/pack.ts`) && !ignored(`packs/${EXAMPLE_PACK}/client/new-file.tsx`) && !ignored("packs/README.md") && ignored(`packs/${EXAMPLE_PACK}/node_modules/x/index.js`), "the demo pack and the README are not — a new file of the demo pack is tracked like the rest of it");
  const rule = publicGitignore(REPO, fs.readFileSync(path.join(REPO, ".gitignore"), "utf8")).split("\n").filter((l) => /^!?\/packs\//.test(l));
  checks++;
  assert.deepStrictEqual([rule, shippedPackNames(REPO).filter((name) => !privatePackNames(REPO).includes(name))], [["/packs/*", "!/packs/README.md", `!/packs/${EXAMPLE_PACK}/`], [EXAMPLE_PACK]], "the rule: everything under packs/ is ignored, then one line lists each tracked pack back in");
}
// The generator lists real directories only: a linked pack cannot work (its code imports the core by relative path).
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-pack-names-"));
  for (const name of ["real", "Not_A_Name", "no-pack-file"]) fs.mkdirSync(path.join(dir, name));
  for (const name of ["real", "Not_A_Name"]) fs.writeFileSync(path.join(dir, name, "pack.ts"), "");
  fs.symlinkSync(path.join(dir, "real"), path.join(dir, "linked"), "dir");
  checks++;
  assert.deepStrictEqual([installedPackNames(dir), linkedPackNames(dir)], [["real"], ["linked"]], "a pack is a real directory with a pack.ts and a pack's name; a symbolic link is reported, not installed");
  ok(/import real from "\.\/real\/pack\.js";/.test(registrySource(["real"])) && /= \[\];/.test(registrySource([])), "the registry imports each pack, or lists none");
  fs.rmSync(dir, { recursive: true, force: true });
}

const CORE_DIRS = ["engine", "ui/server", "ui/client/src", "slack", "scripts"];
const SKIP = new Set(["node_modules", "dist", ".vite"]);
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (!SKIP.has(e.name)) out.push(...sources(rel));
    } else if (/\.(ts|tsx|mts|mjs|js)$/.test(e.name)) out.push(rel);
  }
  return out;
}
/** A static import, a re-export or a literal dynamic import whose path goes into packs/. */
const INTO_PACKS = /(?:from\s+|import\s*\(\s*|import\s+)["'][^"']*\/packs\/[^"']*["']/;
const REGISTRY = /["'](?:\.\.\/)+packs\/index\.(?:js|ts)["']/;
const offenders: string[] = [];
let registryImports = 0;
for (const f of CORE_DIRS.flatMap(sources)) {
  fs.readFileSync(path.join(REPO, f), "utf8")
    .split("\n")
    .forEach((line, i) => {
      if (!INTO_PACKS.test(line)) return;
      if (REGISTRY.test(line)) registryImports++;
      else offenders.push(`${f}:${i + 1}: ${line.trim()}`);
    });
}
checks++;
assert.deepStrictEqual(offenders, [], `core code imports from packs/ other than through packs/index.ts:\n${offenders.join("\n")}`);
ok(registryImports === 1, `exactly one core file imports the pack registry (found ${registryImports})`);
ok(INTO_PACKS.test('import x from "../packs/acme/pack.js";') && INTO_PACKS.test('await import("../../packs/acme/server/x.ts")') && !INTO_PACKS.test('const dir = path.join(root, "packs");'), "the import rule catches what it should");

if (process.env.SWARM_NO_PACK_CHECK === "skip") {
  console.log(`no-pack-build: ok — ${checks} checks (the copy without packs is skipped: SWARM_NO_PACK_CHECK=skip)`);
  process.exit(0);
}

// --- a copy without any pack --------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-no-pack-"));
const copy = path.join(tmp, "checkout");
const packNames = fs
  .readdirSync(path.join(REPO, "packs"), { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name);

const TOP = ["agents", "commands", "docs", "engine", "packs", "scripts", "slack", "tests", "ui", "package.json", "tsconfig.json"];
for (const name of TOP) {
  fs.cpSync(path.join(REPO, name), path.join(copy, name), {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(REPO, src).split(path.sep).join("/");
      const base = path.basename(src);
      if (base === "node_modules" || base === "dist" || base === ".vite" || base.endsWith(".tsbuildinfo") || base === ".env") return false;
      // No pack: every directory under packs/ stays behind.
      return !/^packs\/[^/]+$/.test(rel) || !fs.statSync(src).isDirectory();
    },
  });
}
// The tracked dot-files tests read (the harness's project settings), not the data directory.
fs.mkdirSync(path.join(copy, ".claude"), { recursive: true });
fs.copyFileSync(path.join(REPO, ".claude", "settings.json"), path.join(copy, ".claude", "settings.json"));
for (const dir of ["", "ui/server", "ui/client"]) fs.symlinkSync(path.join(REPO, dir, "node_modules"), path.join(copy, dir, "node_modules"), "dir");
ok(packNames.includes(EXAMPLE_PACK), "this checkout has the demo pack, so the copy is made without it");
for (const name of packNames) ok(!fs.existsSync(path.join(copy, "packs", name)), `the copy has no packs/${name}`);
checks++;
assert.deepStrictEqual(fs.readdirSync(path.join(copy, "packs")).filter((n) => n !== "index.ts"), ["README.md"], "the copy's packs folder is empty but for its README");
for (const name of packNames) ok(fs.existsSync(path.join(REPO, "packs", name)), `… and the working tree still has packs/${name}`);

// The tests of installing a pack need one to install: a copy of the demo pack, kept OUTSIDE the copy of the tree.
const demoSource = path.join(tmp, "demo-pack-source", EXAMPLE_PACK);
fs.cpSync(path.join(REPO, "packs", EXAMPLE_PACK), demoSource, { recursive: true, filter: (src) => path.basename(src) !== "node_modules" });
const env: NodeJS.ProcessEnv = { ...withoutDataDir(process.env), SWARM_NO_PACK_CHECK: "skip", SWARM_EXAMPLE_PACK_CHECK: "skip", SWARM_DEMO_PACK_SOURCE: demoSource };
function run(what: string, cmd: string, args: string[], cwd = copy): string {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  checks++;
  assert.equal(r.status, 0, `without packs, ${what} failed (the copy is kept at ${copy}):\n${out.slice(-6000)}`);
  return out;
}
const bin = (name: string) => path.join(REPO, "node_modules", ".bin", name);

run("generating the pack registry", bin("tsx"), ["scripts/gen-pack-registry.ts"]);
ok(/INSTALLED_PACKS: PackDefinition\[\] = \[\];/.test(fs.readFileSync(path.join(copy, "packs", "index.ts"), "utf8")), "the copy's registry lists no pack");

run("the typecheck of the engine, the Slack bot and the scripts", bin("tsc"), ["--noEmit"]);
run("the typecheck of the server", bin("tsc"), ["--noEmit", "-p", "ui/server"]);
run("the client build", "npm", ["--prefix", "ui/client", "run", "build"]);
const assets = fs.readdirSync(path.join(copy, "ui", "client", "dist", "assets"));
ok(fs.existsSync(path.join(copy, "ui", "client", "dist", "index.html")) && assets.some((a) => /^index-.*\.js$/.test(a)), "the client was built");
const built = assets.filter((a) => a.endsWith(".js")).map((a) => fs.readFileSync(path.join(copy, "ui", "client", "dist", "assets", a), "utf8")).join("\n");
const builtCss = assets.filter((a) => a.endsWith(".css")).map((a) => fs.readFileSync(path.join(copy, "ui", "client", "dist", "assets", a), "utf8")).join("\n");
for (const name of packNames) ok(!new RegExp(name, "i").test(built) && !new RegExp(name, "i").test(builtCss), `the built client does not mention '${name}'`);
// Nothing of a pack's client is in the build: not its views' own style classes, not the names of its tabs and modules.
for (const name of packNames) {
  const client = path.join(REPO, "packs", name, "client");
  const sheets = fs.existsSync(client) ? fs.readdirSync(client).filter((f) => f.endsWith(".css")) : [];
  const classes = new Set<string>();
  for (const f of sheets) {
    const css = fs.readFileSync(path.join(client, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const rule of css.matchAll(/([^{}@]+)\{/g)) for (const sel of rule[1].split(",")) {
      const first = /\.(-?[A-Za-z_][\w-]*)/.exec(sel)?.[1];
      if (first) classes.add(first);
    }
  }
  const left = [...classes].filter((c) => new RegExp(`\\.${c}(?![\\w-])`).test(builtCss));
  checks++;
  assert.deepStrictEqual(left, [], `the built style sheets define no class of packs/${name}/client (${classes.size} looked for)`);
  ok(sheets.length === 0 || classes.size > 0, `packs/${name}/client: its style classes were found to look for`);
  ok(assets.every((a) => !sheets.some((f) => a.startsWith(f.replace(/\.css$/, "")))), `no style sheet of packs/${name} is among the built assets`);
}
for (const m of installedModules().filter((x) => x.pack)) {
  const names = [m.title, ...(m.tabs ?? []).map((t) => t.label), ...(m.sections ?? []).flatMap((x) => [x.label, x.title])];
  for (const n of new Set(names)) ok(!built.includes(n) && !builtCss.includes(n), `the built client does not mention "${n}" (module ${m.id})`);
}
ok(assets.filter((a) => /\.js$/.test(a)).length >= 1 + installedModules().filter((m) => !m.pack && m.tabs?.length).length, "the tab of each core module is still its own lazy chunk");

const tests = run("the core tests", "npm", ["run", "--silent", "test:core"]);
ok(/no-pack-build: ok/.test(tests), "the copy ran the core tests to the end");
// Every core test ran there, on the neutral fixtures: none says it needs a pack.
const skipped = [...tests.matchAll(/^(\S+): skipped\b.*$/gm)].map((m) => m[0]);
checks++;
assert.deepStrictEqual(skipped, [], "no core test is skipped without the pack");
const ran = (name: string): number => Number(new RegExp(`^${name}: ok — (\\d+) checks`, "m").exec(tests)?.[1] ?? 0);
ok(ran("connectors") > 350, `the connector registry tests ran without a pack (${ran("connectors")} checks)`);
ok(/^modules: ok — \d+ checks \(the demo pack is not in this copy/m.test(tests) && /^neutral-lint: ok — .*; 0 pack module\(s\) checked for by name/m.test(tests), "… and so did the module and lint tests, on the core alone");
ok(/^pack-install: ok — \d+ checks$/m.test(tests), "… the tests of installing a pack ran whole, from an empty packs folder");
ok(/^example-pack: ok — \d+ checks \(the demo pack is not in this copy/m.test(tests) && /^pack-new: ok — \d+ checks \(the demo pack is not in this copy/m.test(tests), "… and the tests of the demo pack say that it is not there, and pass");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`no-pack-build: ok — ${checks} checks; typecheck, client build and core tests pass in a copy with the packs folder emptied${packNames.length ? ` (this checkout has ${packNames.map((n) => `packs/${n}`).join(", ")})` : ""}; none skipped there (connectors ${ran("connectors")} checks)`);
