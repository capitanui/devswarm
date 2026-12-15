/**
 * Optional modules.
 *
 *   1. The registry: the core modules, what a pack adds, ids and tabs that do
 *      not collide, a module that is on only with its flag AND its pack.
 *   2. Sources: the agents and commands of a module are in use only while it
 *      is on.
 *   3. The server, booted from a copy of the checkout with a throwaway data
 *      directory, a stub `claude`/`codex` first on PATH and a free port that
 *      is never 7717 or 5173:
 *        a. a fresh install (no config, no modules, no connectors) boots,
 *           serves the client, has no module route (404), no module job, no
 *           module agent and starts no run;
 *        b. one core module switched on: its routes answer, its tab is listed;
 *        c. (with the example pack installed) a config that enables the pack
 *           and its module: its routes answer, its tab is listed, its agent
 *           is rendered and its route starts it; with only that module on,
 *           only its routes, tabs and agents are there; the module's switch
 *           without the pack in `packs` leaves it off;
 *        d. a module switched off in the config while the server runs: its
 *           routes stay (until the restart), its agents are no longer
 *           started.
 *      "Every route" is the pinned list ALL_ROUTES. For a module that is
 *      on, the server's own route table (GET /api/modules → routes) equals
 *      it and every GET address is a route (401 without the token: no
 *      handler runs); for one that is off the table is empty and every
 *      address, whatever the method, answers 404.
 *   4. A clone is a fresh install: no file of an installation's data
 *      directory is committed.
 *
 * The pack parts use the demo pack (packs/hello-world), which every clone
 * has. In a copy made without it (tests/no-pack-build.test.ts) parts 1–3b
 * and 3d run on the core alone; so they do in a checkout where another pack
 * was installed beside the demo (the pack parts count on the demo being the
 * only one, as in a clone — tests/example-pack.test.ts runs this file in one).
 * Run: npm test.
 */
import assert from "node:assert/strict";
import { dataDir } from "./data-dir.ts";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findAgent, loadSources, renderAgent } from "../engine/agents.ts";
import { DEFAULT_CONFIG, MODULES, moduleEnabled, validateConfig, type SwarmConfig } from "../engine/config.ts";
import { CORE_MODULES, enabledModules, heldBack, installedModules, installedPacks, moduleFragmentDirs, moduleOfAgent, moduleOfConfigPath, moduleOfIntent, moduleOfSchedule, moduleProblems, moduleProcesses, moduleRunMetadata, moduleUi } from "../engine/modules.ts";
import { loadServerModules } from "../ui/server/modules.ts";
import { EXAMPLE_PACK, demoPackHere, onlyDemoPack } from "./clone.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
/** Whether the example pack is installed in this checkout (it is not in a clone). */
const PACK = onlyDemoPack(REPO);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "modules-test-"));

let checks = 0;
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  try {
    assert.deepStrictEqual(actual, expected);
  } catch (err: any) {
    console.error(`FAIL ${what}\n${err.message}`);
    throw err;
  }
}
const ok = (cond: unknown, what: string): void => same(!!cond, true, what);
const write = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}
/** The views that were part of every installation before they became modules. */
const VIEW_MODULES = ["teamPool", "myPullRequests", "reviewRequests"];
const withModules = (on: string[], packs: string[] = []): SwarmConfig => ({
  ...structuredClone(DEFAULT_CONFIG),
  packs,
  modules: Object.fromEntries(MODULES.map((id) => [id, { enabled: on.includes(id) }])),
});

// ---------------------------------------------------------------------------
// 1. The registry
// ---------------------------------------------------------------------------
{
  same(CORE_MODULES.map((m) => m.id), ["teamPool", "myPullRequests", "reviewRequests", "slack"], "the core modules: the team backlog, one's pull requests, review requests and the Slack bot");
  same(CORE_MODULES.map((m) => m.title), ["Team backlog", "My pull requests", "Review requests", "Slack bot"], "… by their titles");
  same(moduleProblems(), [], "the module declarations are sound");
  same(installedModules().map((m) => m.id), MODULES, "the config knows exactly the installed modules");
  same(Object.values(DEFAULT_CONFIG.modules).some((m) => m.enabled), false, "a fresh install has every module off");
  same([DEFAULT_CONFIG.packs, DEFAULT_CONFIG.connectors], [[], {}], "… no pack and no connector");
  same(enabledModules(DEFAULT_CONFIG), [], "… so nothing is enabled");
  same(moduleUi(() => false), { tabs: [], sections: [] }, "… and no module tab is shown");
  ok(installedModules().every((m) => m.title && m.description), "every module has a title and a description");
  for (const m of installedModules()) {
    if (m.server) ok(fs.existsSync(path.join(REPO, m.server)), `${m.id}: its server entry ${m.server} exists`);
    if (m.process) ok(fs.existsSync(path.join(REPO, m.process.entry)), `${m.id}: its process entry ${m.process.entry} exists`);
    for (const cli of Object.values(m.clis ?? {})) ok(fs.existsSync(path.join(REPO, cli)), `${m.id}: its CLI ${cli} exists`);
    const dir = m.pack ? path.join(REPO, "packs", m.pack) : REPO;
    for (const a of m.agents ?? []) ok(fs.existsSync(path.join(dir, "agents", `${a}.md`)), `${m.id}: its agent ${a} is ${m.pack ? "the pack's" : "a core source"}`);
    for (const c of m.commands ?? []) ok(fs.existsSync(path.join(dir, "commands", `${c}.md`)), `${m.id}: its command ${c} is ${m.pack ? "the pack's" : "a core source"}`);
    if (m.fragments) ok(fs.readdirSync(path.join(REPO, m.fragments)).every((agent) => fs.existsSync(path.join(REPO, "agents", `${agent}.md`))), `${m.id}: its prompt fragments are for agents that exist`);
    for (const job of m.schedules ?? []) ok(Object.hasOwn(DEFAULT_CONFIG.schedules, job), `${m.id}: its schedule ${job} is a job of the config`);
    if (m.pack) ok([m.server, ...Object.values(m.clis ?? {})].every((p) => !p || p.startsWith(`packs/${m.pack}/`)), `${m.id}: a pack module's code is under packs/${m.pack}/`);
  }
  const reviewsOn = withModules(["reviewRequests"]);
  same([moduleEnabled(reviewsOn, "reviewRequests"), moduleEnabled(reviewsOn, "slack"), moduleEnabled(reviewsOn, "nope")], [true, false, false], "a module is on by its flag; an id nobody has is off");
  same(moduleUi((id) => id === "reviewRequests").tabs.map((t) => [t.id, t.module, t.enabled]), [["reviews", "reviewRequests", true]], "the review requests bring their tab");
  // The three views that used to be part of every installation: each is a module like any other.
  same(
    moduleUi((id) => VIEW_MODULES.includes(id)).tabs.map((t) => [t.id, t.module, t.group, t.label]),
    [["pool", "teamPool", "work", "Team backlog"], ["prs", "myPullRequests", "codeHost", "My pull requests"], ["reviews", "reviewRequests", "codeHost", "Review requests"]],
    "the team backlog, the pull-request list and the review requests each bring one tab",
  );
  for (const id of VIEW_MODULES) {
    same(moduleUi((x) => x === id).tabs.map((t) => t.module), [id], `${id} alone: only its tab`);
    same(moduleEnabled(withModules([id]), id), true, `${id} is on by its flag`);
    same(moduleEnabled(DEFAULT_CONFIG, id), false, `… and off on a fresh install`);
  }
  same(VIEW_MODULES.map((id) => CORE_MODULES.find((m) => m.id === id)!.agents), [["pool-pr-check"], ["my-prs-sync", "my-prs-status", "pr-doctor"], ["review-requests-sync", "pr-reviewer", "review-poster", "pr-explainer"]], "their agents");
  same(VIEW_MODULES.map((id) => CORE_MODULES.find((m) => m.id === id)!.schedules ?? []), [["poolFetch"], ["myPrsSync", "myPrsStatus"], []], "their schedules");
  same([moduleOfIntent("claim")?.id, moduleOfIntent("dismiss")?.id, moduleOfIntent("approve"), moduleOfIntent("close")], ["teamPool", "teamPool", undefined, undefined], "claiming and dismissing a backlog issue are the team backlog's intents; the lifecycle's belong to no module");
  same([moduleOfConfigPath("prs")?.id, moduleOfConfigPath("tracker.pool")?.id, moduleOfConfigPath("reviews")?.id, moduleOfConfigPath("tracker")], ["myPullRequests", "teamPool", "reviewRequests", undefined], "a config block belongs to its module");
  same([moduleOfSchedule("myPrsSync")?.id, moduleOfSchedule("poolFetch")?.id, moduleOfSchedule("tick"), moduleOfSchedule("prSync"), moduleOfSchedule("prConflict")], ["myPullRequests", "teamPool", undefined, undefined, undefined], "a schedule belongs to its module; the lifecycle's jobs to none");
  const lifecycleAgents = ["tracker-discovery", "tracker-sync", "feature-analyst", "feature-implementer", "code-reviewer", "testing-agent", "pr-manager", "pr-sync", "pr-conflict-monitor", "release-tester", "metrics-analyst"];
  same(lifecycleAgents.filter((a) => installedModules().some((m) => m.agents?.includes(a))), [], "no lifecycle agent belongs to a module");
  const orphan = validateConfig({ ...reviewsOn, modules: { ...reviewsOn.modules, nope: { enabled: true } }, nope: { every: "6h" } } as any);
  same([orphan.problems, orphan.warnings.filter((w) => /nope/.test(w))], [[], ["modules.nope: module nope is configured but its pack is not installed — install it or remove the block"]], "a module no one installed is a warning, not an error: one line for its switch and its block");
  ok(CORE_MODULES.every((m) => !m.pack && !/packs\//.test(JSON.stringify(m))), "the core modules belong to no pack and point at no pack's code");
  same(await loadServerModules(REPO, []), [], "no enabled module, no server entry loaded");
  const loaded = await loadServerModules(REPO, enabledModules(reviewsOn));
  same(loaded.map((m) => [m.def.id, typeof m.server.register, typeof m.server.startJobs]), [["reviewRequests", "function", "function"]], "an enabled module's server entry brings its routes and jobs");
  same(
    (await loadServerModules(REPO, enabledModules(withModules(VIEW_MODULES)))).map((m) => [m.def.id, typeof m.server.register, typeof m.server.startJobs]),
    [["teamPool", "function", "undefined"], ["myPullRequests", "function", "function"], ["reviewRequests", "function", "function"]],
    "the three views are server modules: routes each, timers for the pull-request list and the review requests",
  );
}

if (PACK) {
  const ids = ["greeting"];
  same(installedPacks().map((p) => [p.name, p.modules.map((m) => m.id)]), [[EXAMPLE_PACK, ids]], "the demo pack is found in the packs folder, and brings its module");
  same([DEFAULT_CONFIG.packs, moduleEnabled(DEFAULT_CONFIG, "greeting"), enabledModules(DEFAULT_CONFIG).length], [[], false, 0], "… found is not enabled: a fresh install lists no pack and has no module on");
  const all = withModules(MODULES as string[], [EXAMPLE_PACK]);
  const flagsOnly = withModules(MODULES as string[], []);
  same(enabledModules(all).map((m) => m.id), [...CORE_MODULES.map((m) => m.id), ...ids], "flag and pack: on");
  same(enabledModules(flagsOnly).map((m) => m.id), CORE_MODULES.map((m) => m.id), "a pack's module stays off while its pack is not in `packs`");
  same(validateConfig(flagsOnly).warnings.filter((w) => w.includes(`comes from the pack '${EXAMPLE_PACK}'`)).length, 1, "… and the config says so");
  const ui = moduleUi((id) => moduleEnabled(all, id));
  same(ui.tabs.map((t) => [t.id, t.pack ?? null]), [["pool", null], ["prs", null], ["reviews", null], ["greeting", EXAMPLE_PACK]], "the tabs of the core modules and of the pack's");
  same(moduleUi((id) => id === "greeting").tabs.map((t) => t.id), ["greeting"], "one module, one tab");
  const meta = moduleRunMetadata();
  same([meta.actions.greeter, meta.budgetsUsd.greeter], ["Write Greeting", 1], "the pack names and caps its own runs");
}

// ---------------------------------------------------------------------------
// 2. Sources
// ---------------------------------------------------------------------------
{
  const off = loadSources(REPO, DEFAULT_CONFIG);
  ok(off.agents.some((a) => a.id === "feature-analyst") && findAgent(REPO, DEFAULT_CONFIG, "feature-analyst"), "the lifecycle agents are always there");
  same([...heldBack({ packs: [] }).agents], [], "a caller that gives no module switches gets every source");

  // The team backlog, the pull-request list, the review requests: agents and commands only while the module is on.
  for (const id of VIEW_MODULES) {
    const def = CORE_MODULES.find((m) => m.id === id)!;
    const others = VIEW_MODULES.filter((x) => x !== id).flatMap((x) => CORE_MODULES.find((m) => m.id === x)!.agents!);
    const on = loadSources(REPO, withModules([id]));
    same(def.agents!.filter((a) => off.agents.some((x) => x.id === a)), [], `${id} off: none of its agents is in use`);
    same(def.agents!.filter((a) => on.agents.some((x) => x.id === a)), def.agents, `${id} on: all of them are`);
    same(others.filter((a) => on.agents.some((x) => x.id === a)), [], `… and no agent of the other two`);
    same((def.commands ?? []).map((c) => [off.commands.some((x) => x.name === c), on.commands.some((x) => x.name === c)]), (def.commands ?? []).map(() => [false, true]), `${id}: its commands follow it`);
    same([findAgent(REPO, DEFAULT_CONFIG, def.agents![0]), findAgent(REPO, withModules([id]), def.agents![0])?.id], [null, def.agents![0]], `${id} off: its agent has no definition to launch`);
    same(moduleOfAgent(def.agents![0])?.id, id, `${id}: the launch gate knows whose agent it is`);
  }

  // A module can add prompt text to a core agent while it is on: discovery lists the team backlog only then.
  const discovery = (cfg: SwarmConfig) => renderAgent(findAgent(REPO, cfg, "tracker-discovery")!, { root: REPO, config: cfg, configRoot: tmp }).body;
  const plain = discovery(DEFAULT_CONFIG);
  const withBacklog = discovery(withModules(["teamPool"]));
  ok(/npx tsx engine\/cli\.ts reconcile/.test(plain) && !/team-pool|--prune-pool|team backlog/i.test(plain), "discovery, team backlog off: assigned issues only — no backlog listing, no pruning");
  ok(/"source":\s*"team-pool"/.test(withBacklog) && /engine\/cli\.ts reconcile --prune-pool/.test(withBacklog), "discovery, team backlog on: it lists the backlog and prunes what left it");
  ok(!/\{\{/.test(plain) && !/\{\{/.test(withBacklog), "… with no placeholder left either way");
  same(moduleFragmentDirs(REPO, DEFAULT_CONFIG), [], "no module fragment directory while every module is off");
  same(moduleFragmentDirs(REPO, withModules(["teamPool"])).map((d) => [d.module, path.relative(REPO, d.dir)]), [["teamPool", path.join("agents", "fragments", "teamPool")]], "… the team backlog's while it is on");
  const meta = moduleRunMetadata();
  same([meta.budgetsUsd["pr-doctor"], meta.budgetsUsd["pr-reviewer"], meta.budgetsUsd["pool-refresh"], meta.capabilities["pool-fetch"]], [8, 5, 6, ["tracker.issue.get"]], "the modules name the budgets and capabilities of their own runs");
  if (PACK) {
    const on = loadSources(REPO, withModules(["greeting"], [EXAMPLE_PACK]));
    same(on.agents.filter((a) => a.pack).map((a) => a.id), ["greeter", "greeting-reviewer"], "the enabled module's pack agents are in use");
    const off = loadSources(REPO, withModules([], [EXAMPLE_PACK]));
    same(off.agents.filter((a) => a.pack).map((a) => a.id), [], "… and not while the module is off, though its pack is enabled");
    ok(off.packs.length === 1, "the pack's prompt knowledge does not depend on its modules");
  }
}

// ---------------------------------------------------------------------------
// 2b. The Slack bot is a module: off, it does not start and asks for nothing
// ---------------------------------------------------------------------------
{
  const fresh = path.join(tmp, "slack-fresh");
  fs.mkdirSync(path.join(fresh, ".swarm"), { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, ...dataDir(fresh) };
  for (const k of Object.keys(env)) if (/^SLACK_/.test(k)) delete env[k];
  const r = spawnSync(path.join(REPO, "node_modules", ".bin", "tsx"), ["slack/index.ts"], { cwd: REPO, env, encoding: "utf8", timeout: 60_000 });
  same([r.status, /switched off\. Switch it on in the control panel \(Settings → Modules, or Settings → Slack\)/.test(r.stderr), /token|\.env/i.test(r.stderr)], [1, true, false], "with the module off the Slack bot stops at once, before it asks for any token");
  // The start script starts the separate process of every module that is on, and of no other: it asks the engine.
  same(moduleProcesses(DEFAULT_CONFIG), [], "a fresh install has no module process to start");
  same(moduleProcesses(withModules(["slack", "reviewRequests"])), [{ id: "slack", title: "Slack bot", entry: "slack/index.ts", ready: "slack/ready.ts", hint: "Settings → Slack, or see slack/README.md" }], "the Slack bot is the process of its module, started only once its settings are complete (it says itself whether they are)");
  // Neither the environment nor a legacy slack/.env of this checkout may decide what the command says here.
  const cli = (root: string, extra: NodeJS.ProcessEnv = {}) => spawnSync(path.join(REPO, "node_modules", ".bin", "tsx"), ["engine/cli.ts", "module-processes"], { cwd: REPO, env: { ...env, ...dataDir(root), SWARM_SLACK_ENV_FILE: path.join(tmp, "no-such.env"), ...extra }, encoding: "utf8", timeout: 60_000 });
  same([cli(fresh).status, cli(fresh).stdout], [0, ""], "engine/cli.ts module-processes: nothing on a fresh install");
  const withBot = path.join(tmp, "slack-on");
  write(path.join(withBot, ".swarm", "config.json"), JSON.stringify({ version: 6, modules: { slack: { enabled: true } } }));
  same(
    cli(withBot).stdout,
    "slack|slack/index.ts|waiting|missing: the bot token (xoxb-…); the app-level token (xapp-…); the Slack user who may use the bot (member id or email) — Settings → Slack, or see slack/README.md\n",
    "… and one line per process of an enabled module: without its settings the bot is listed as waiting, with what is missing",
  );
  const fromEnv = cli(withBot, { SLACK_BOT_TOKEN: "xoxb-test-0000", SLACK_APP_TOKEN: "xapp-test-0000", SLACK_USER_ID: "U0000TEST" });
  same(fromEnv.stdout, "slack|slack/index.ts|ready|\n", "… and as ready once they are complete (here from the environment)");
  ok(!/xoxb-test|xapp-test/.test(fromEnv.stdout + fromEnv.stderr), "… and the line never holds a value");
  const start = fs.readFileSync(path.join(REPO, "scripts", "start.sh"), "utf8");
  ok(/engine\/cli\.ts" module-processes/.test(start) && !/slack\/index|run --silent slack|modules\.slack\.enabled\)/.test(start), "the start script starts what that command lists, and names no module's process itself");
}

// ---------------------------------------------------------------------------
// 4. A clone is a fresh install
// ---------------------------------------------------------------------------
{
  // `npm start` runs with the checkout as its data root: a committed .swarm/config.json would make every clone
  // boot as the installation that committed it.
  const git = (args: string[]) => spawnSync("git", ["-C", REPO, ...args], { encoding: "utf8" });
  // (A copy made for the no-pack check is not a repository: there is nothing committed to look at.)
  if (fs.existsSync(path.join(REPO, ".git"))) {
    same(git(["ls-files", "--", ".swarm"]).stdout, "", "no file of the data directory (.swarm/) is committed");
    same(git(["check-ignore", "-q", ".swarm/config.json"]).status, 0, "… and the whole directory is ignored, its config included");
    ok(/^\.swarm\/$/m.test(fs.readFileSync(path.join(REPO, ".gitignore"), "utf8")), ".gitignore ignores .swarm/ as a whole");
  }
}

// ---------------------------------------------------------------------------
// 3. The server
// ---------------------------------------------------------------------------
const stubBin = path.join(tmp, "bin");
const stubOut = path.join(tmp, "stub-out");
fs.mkdirSync(stubBin, { recursive: true });
fs.mkdirSync(stubOut, { recursive: true });
write(
  path.join(stubBin, "stub.cjs"),
  [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    "const e = process.env;",
    'fs.writeFileSync(path.join(e.STUB_OUT, (e.SWARM_RUN_ID || String(process.pid)) + ".json"), JSON.stringify({ argv: process.argv.slice(2), at: Date.now() }));',
    // While the file STUB_HOLD exists a run does not end: a test holds a run open to ask what the server says meanwhile.
    'const done = () => process.stdout.write(fs.readFileSync(path.join(e.STUB_FIXTURES, "done.log")));',
    'const wait = () => (fs.existsSync(e.STUB_HOLD) ? setTimeout(wait, 25) : done());',
    "wait();",
  ].join("\n"),
);
const stubHold = path.join(tmp, "hold");
/** The agent of each run the stub was started for, oldest first. */
const stubAgents = (): string[] =>
  fs
    .readdirSync(stubOut)
    .map((f) => JSON.parse(fs.readFileSync(path.join(stubOut, f), "utf8")) as { argv: string[]; at: number })
    .sort((a, b) => a.at - b.at)
    .map((r) => (r.argv.includes("--agent") ? r.argv[r.argv.indexOf("--agent") + 1] : "(a job without a definition)"));
for (const cli of ["claude", "codex"]) fs.writeFileSync(path.join(stubBin, cli), `#!/bin/sh\nexec "${process.execPath}" "${path.join(stubBin, "stub.cjs")}" "$@"\n`, { mode: 0o755 });

/** A copy of the checkout the server runs from (it renders agent files into its checkout), with a stand-in for the built client. */
const copy = path.join(tmp, "checkout");
// slack/: the server's Slack routes use the bot's own reading of its settings and its sign-in check (ui/server/slack.ts).
for (const dir of ["engine", "agents", "commands", "packs", "scripts"]) fs.cpSync(path.join(REPO, dir), path.join(copy, dir), { recursive: true });
// The server's Slack settings routes read slack/ (never a settings file someone left there).
fs.cpSync(path.join(REPO, "slack"), path.join(copy, "slack"), { recursive: true, filter: (src) => path.basename(src) !== ".env" });
fs.cpSync(path.join(REPO, "ui", "server"), path.join(copy, "ui", "server"), { recursive: true, filter: (src) => path.basename(src) !== "node_modules" });
// (.gitignore travels with a checkout: it says which packs under packs/ the repository itself tracks. A copy made without packs has none.)
for (const f of ["package.json", "tsconfig.json", ".gitignore"]) if (fs.existsSync(path.join(REPO, f))) fs.cpSync(path.join(REPO, f), path.join(copy, f));
fs.symlinkSync(path.join(REPO, "node_modules"), path.join(copy, "node_modules"), "dir");
fs.symlinkSync(path.join(REPO, "ui", "server", "node_modules"), path.join(copy, "ui", "server", "node_modules"), "dir");
const CLIENT_PAGE = "<!doctype html><html><head><title>client</title></head><body><div id=\"root\"></div></body></html>";
write(path.join(copy, "ui", "client", "dist", "index.html"), CLIENT_PAGE);
fs.mkdirSync(path.join(copy, "ui", "client", "src"), { recursive: true });

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

interface Booted {
  get(url: string): Promise<{ status: number; type: string; body: any }>;
  post(url: string, body?: unknown): Promise<{ status: number; body: any }>;
  /** The status of a request for an address: a GET is sent without the token (401 = a registered route, 404 = none), any other method with it. */
  probe(method: string, url: string): Promise<number>;
  /** Replace the config file while the server runs. */
  setConfig(config: unknown): void;
  output(): string;
  /** Agent and command files the server rendered into its checkout. */
  rendered(): string[];
  runs(): number;
  /** The data directory (holds `.swarm/`). */
  root: string;
}

/** Boot the server on `config` (undefined = no config file at all), run `fn`, stop it. */
async function withServer(name: string, config: unknown, fn: (s: Booted) => Promise<void>): Promise<void> {
  const root = path.join(tmp, `swarm-${name}`);
  fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
  if (config !== undefined) write(path.join(root, ".swarm", "config.json"), typeof config === "string" ? config : JSON.stringify(config));
  fs.rmSync(path.join(copy, ".claude"), { recursive: true, force: true });
  for (const f of fs.readdirSync(stubOut)) fs.rmSync(path.join(stubOut, f));
  fs.rmSync(stubHold, { force: true });
  let port = await freePort();
  while ([7717, 5173, 7727, 5183].includes(port)) port = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: [stubBin, process.env.PATH].join(path.delimiter),
    STUB_OUT: stubOut,
    STUB_HOLD: stubHold,
    STUB_FIXTURES: path.join(HERE, "fixtures"),
    ...dataDir(root),
    PORT: String(port),
    HOST: "127.0.0.1",
    // The stand-in client is served as it is (no comparison with the sources).
    SWARM_SERVE_DIST: "1",
  };
  delete env.SWARM_API;
  delete env.SWARM_RUN_ID;
  let output = "";
  const server: ChildProcess = spawn(path.join(REPO, "node_modules", ".bin", "tsx"), ["ui/server/index.ts"], { cwd: copy, env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout!.on("data", (d) => (output += d));
  server.stderr!.on("data", (d) => (output += d));
  const base = `http://127.0.0.1:${port}`;
  let token = "";
  try {
    await until(async () => {
      if (server.exitCode !== null) throw new Error(`the server (${name}) exited:\n${output.slice(-3000)}`);
      if (!token) {
        // Not the temporary file the token is written through: it is renamed to the real one a moment later.
        const f = fs.readdirSync(path.join(root, ".swarm")).find((n) => /token/.test(n) && !n.endsWith(".tmp"));
        if (!f) return false;
        token = fs.readFileSync(path.join(root, ".swarm", f), "utf8").trim();
        if (!token) return false;
      }
      try {
        return (await fetch(`${base}/api/features`, { headers: { authorization: `Bearer ${token}` } })).ok && /optional module jobs/.test(output);
      } catch {
        return false;
      }
    }, `the server (${name}) on port ${port}`, 60_000);
    await fn({
      async get(url) {
        const res = await fetch(`${base}${url}`, { headers: { authorization: `Bearer ${token}` } });
        const type = res.headers.get("content-type") ?? "";
        return { status: res.status, type, body: type.includes("json") ? await res.json() : await res.text() };
      },
      async post(url, body = {}) {
        const res = await fetch(`${base}${url}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json().catch(() => null) };
      },
      async probe(method, url) {
        // A GET without the token: a registered route refuses it (401) before its handler. Other methods are refused
        // without a token wherever they go, so they are sent with it — the caller uses that for absent routes only.
        const res = method === "GET" ? await fetch(`${base}${url}`) : await fetch(`${base}${url}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
        await res.arrayBuffer();
        return res.status;
      },
      setConfig: (next) => write(path.join(root, ".swarm", "config.json"), JSON.stringify(next)),
      output: () => output,
      rendered: () =>
        ["agents", "commands"].flatMap((d) => {
          const dir = path.join(copy, ".claude", d);
          return fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => `${d}/${f.replace(/\.md$/, "")}`) : [];
        }),
      runs: () => fs.readdirSync(stubOut).length,
      root,
    });
  } catch (err) {
    // What the server said is the first thing needed to see why a check failed.
    console.error(`--- output of the server (${name}), last lines ---\n${output.split("\n").slice(-40).join("\n")}`);
    throw err;
  } finally {
    server.kill("SIGTERM");
    await until(() => server.exitCode !== null || server.signalCode !== null, "the server to stop", 10_000).catch(() => server.kill("SIGKILL"));
  }
}

/** Routes of each module: one address per route family it registers. (The example pack's are known here whether or not it is installed: without it they must answer 404.) */
const ROUTES: Record<string, string[]> = {
  teamPool: ["/api/pool/status"],
  myPullRequests: ["/api/prs"],
  reviewRequests: ["/api/reviews"],
  greeting: ["/api/greeting"],
};
/** Every route of the modules, as "METHOD /pattern". */
const ALL_ROUTES: Record<string, string[]> = {
  teamPool: ["POST /api/pool/refresh", "POST /api/pool/check-prs", "POST /api/pool/fetch", "GET /api/pool/status"],
  myPullRequests: ["GET /api/prs", "POST /api/prs/refresh", "POST /api/prs/actions", "POST /api/prs/auto", "GET /api/prs/actions/:id/runlog", "GET /api/prs/stream"],
  reviewRequests: [
    "GET /api/reviews",
    "POST /api/reviews/refresh",
    "POST /api/reviews/:owner/:repo/:number/review",
    "POST /api/reviews/:owner/:repo/:number/ask",
    "POST /api/reviews/:owner/:repo/:number/ask/:qid/retry",
    "PATCH /api/reviews/:owner/:repo/:number/findings/:fid",
    "POST /api/reviews/:owner/:repo/:number/post",
    "GET /api/reviews/stream",
  ],
  greeting: ["GET /api/greeting", "POST /api/greeting/ask"],
};
/** A route pattern with sample values for its parameters. */
const sample = (pattern: string): string => pattern.replace(/:\w+/g, "X-1");
/** Each route of a module, asked for by its address (GETs without the token, so no handler runs): "401" = it is registered, "404" = it is not. */
async function probes(s: Booted, id: string, methods: "GET" | "all"): Promise<string[]> {
  const out: string[] = [];
  for (const route of ALL_ROUTES[id]) {
    const [method, pattern] = route.split(" ");
    if (methods === "GET" && method !== "GET") continue;
    out.push(`${route} ${await s.probe(method, sample(pattern))}`);
  }
  return out;
}
/** A module that is on: the server registered exactly the routes it always had, and their addresses are there. */
async function present(s: Booted, id: string, what: string): Promise<void> {
  const reported: string[] = (await s.get("/api/modules")).body.modules.find((m: any) => m.id === id).routes;
  same([...reported].sort(), [...ALL_ROUTES[id]].sort(), `${what}: the routes the server registered for it are all the routes it had`);
  same(await probes(s, id, "GET"), ALL_ROUTES[id].filter((r) => r.startsWith("GET ")).map((r) => `${r} 401`), `… and each GET address is a route`);
}
/** A module that is off: it registered nothing, and every address it had answers 404, whatever the method. */
async function absent(s: Booted, id: string, what: string): Promise<void> {
  // (A pack's module is not even listed in a checkout without the pack.)
  same((await s.get("/api/modules")).body.modules.find((m: any) => m.id === id)?.routes ?? [], [], `${what}: the server registered no route for it`);
  same(await probes(s, id, "all"), ALL_ROUTES[id].map((r) => `${r} 404`), `… and every address it had answers 404`);
}

const CORE_ROUTES = ["/api/features", "/api/config", "/api/modules", "/api/connectors", "/api/schedules", "/api/runs"];
/** Agents and commands of the optional modules, as the server renders them. */
const MODULE_FILES = /greet|pool-pr-check|my-prs|pr-doctor|review-requests|pr-reviewer|review-poster|pr-explainer|swarm-prs/;

async function statuses(s: Booted, urls: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const u of urls) out[u] = (await s.get(u)).status;
  return out;
}
const all = (urls: string[], status: number): Record<string, number> => Object.fromEntries(urls.map((u) => [u, status]));

async function main(): Promise<void> {
  // --- a. fresh install --------------------------------------------------------
  await withServer("fresh", undefined, async (s) => {
    const page = await s.get("/");
    same([page.status, page.type.includes("html"), page.body], [200, true, CLIENT_PAGE], "a fresh install serves the client");
    same((await s.get("/health")).status, 200, "… and is healthy");
    same(await statuses(s, CORE_ROUTES), all(CORE_ROUTES, 200), "the core routes answer");
    for (const [id, urls] of Object.entries(ROUTES)) same(await statuses(s, urls), all(urls, 404), `no route of ${id}: every address answers 404`);
    for (const id of Object.keys(ALL_ROUTES)) await absent(s, id, `fresh install, ${id}`);
    same([await s.probe("GET", "/api/features"), await s.probe("GET", "/api/nope"), await s.probe("POST", "/api/nope")], [401, 404, 404], "(the probe tells a registered route from an unknown address)");
    const cfg = (await s.get("/api/config")).body;
    same(Object.values(cfg.modules as Record<string, { enabled: boolean }>).some((m) => m.enabled), false, "/api/config: every module off");
    same(cfg.moduleUi, { tabs: [], sections: [] }, "/api/config: no module tab");
    same([cfg.packs, cfg.connectors, cfg.meta.exists], [[], {}, false], "/api/config: no pack, no connector, no config file");
    const mods = (await s.get("/api/modules")).body;
    same(mods.modules.map((m: any) => [m.id, m.enabled]), MODULES.map((id) => [id, false]), "/api/modules lists the installed modules, all off");
    if (PACK) {
      same(mods.packs.map((p: any) => [p.name, p.enabled, p.modules]), [[EXAMPLE_PACK, false, ["greeting"]]], "the demo pack is found by itself and listed, not enabled");
      const section = (await s.get("/api/settings/modules")).body;
      same([section.value?.packs, section.meta?.packs], [[], [{ name: EXAMPLE_PACK, modules: ["greeting"], moduleTitles: ["Greeting"], agents: ["greeter", "greeting-reviewer"], description: section.meta?.packs?.[0]?.description, origin: "shipped with the swarm" }]], "Settings → Modules → Packs offers it unticked, with what it brings and where it came from");
      ok(/demo pack/.test(section.meta.packs[0].description), "… and its description");
    }
    ok(/optional module jobs: none/.test(s.output()), "no module job was armed");
    ok(!/\[(greeting|my-prs|reviews|pool)\]/.test(s.output()), "… and no module wrote a log line: none was loaded");
    const rendered = s.rendered();
    ok(rendered.includes("agents/feature-analyst") && rendered.includes("commands/swarm-tick"), "the lifecycle agents and commands are rendered");
    same(rendered.filter((f) => MODULE_FILES.test(f)), [], "no agent or command of a module is rendered");
    for (const a of ["tracker-discovery", "tracker-sync", "pr-manager", "pr-sync", "pr-conflict-monitor"]) ok(rendered.includes(`agents/${a}`), `the lifecycle's ${a} is rendered`);
    ok(!/team-pool|--prune-pool/.test(fs.readFileSync(path.join(copy, ".claude", "agents", "tracker-discovery.md"), "utf8")), "discovery is rendered without the team backlog");
    const jobs: string[] = (await s.get("/api/schedules")).body.jobs.map((j: any) => j.job);
    same(jobs.filter((j) => ["poolFetch", "myPrsSync", "myPrsStatus"].includes(j)), [], "Settings lists no schedule of a module that is off");
    ok(["tick", "prSync", "prConflict"].every((j) => jobs.includes(j)), "… the lifecycle's own jobs are listed");
    same((await s.get("/api/settings/schedules")).body.meta, { pullRequests: false }, "… and the pull-request options are not offered");
    await sleep(300);
    same(s.runs(), 0, "nothing was started: with nothing connected there is nothing to run");
    ok(!/slack/i.test(JSON.stringify(cfg).replace(/"slack":\{"enabled":false\}/, "")), "the fresh config asks for nothing of the Slack bot");
  });

  // --- a2. the team backlog, the pull-request list, the review requests: each alone, then all three ------------
  for (const id of VIEW_MODULES) {
    const def = CORE_MODULES.find((m) => m.id === id)!;
    await withServer(`only-${id}`, { version: 6, modules: { [id]: { enabled: true } } }, async (s) => {
      await present(s, id, `${id} on`);
      for (const other of Object.keys(ALL_ROUTES).filter((k) => k !== id)) await absent(s, other, `${id} on, ${other}`);
      same(await statuses(s, CORE_ROUTES), all(CORE_ROUTES, 200), "… the core routes answer");
      const cfg = (await s.get("/api/config")).body;
      same(cfg.moduleUi.tabs.map((t: any) => [t.id, t.module]), def.tabs!.map((t) => [t.id, id]), `${id} on: /api/config lists its tab, and no other`);
      same((await s.get("/api/modules")).body.modules.filter((m: any) => m.enabled).map((m: any) => m.id), [id], "… /api/modules says it is the one module on");
      const rendered = s.rendered().filter((f) => MODULE_FILES.test(f)).sort();
      same(rendered, [...def.agents!.map((a) => `agents/${a}`), ...(def.commands ?? []).map((c) => `commands/${c}`)].sort(), `${id} on: its agents and commands are rendered, and those of no other module`);
      const armed = /optional module jobs: ([\w, ]+)/.exec(s.output())![1].trim();
      same(armed, typeof (await loadServerModules(REPO, [def]))[0].server.startJobs === "function" ? id : "none", `${id} on: ${armed === "none" ? "it has no timer to arm" : "its timers are armed"}`);
      const jobs: string[] = (await s.get("/api/schedules")).body.jobs.filter((j: any) => j.module).map((j: any) => `${j.module}:${j.job}`);
      same(jobs, (def.schedules ?? []).map((j) => `${id}:${j}`), `${id} on: Settings lists its schedules, and those of no other module`);
      same((await s.get("/api/settings/schedules")).body.meta, { pullRequests: id === "myPullRequests" }, "… the pull-request options are offered with the pull-request list only");
      same(/team-pool/.test(fs.readFileSync(path.join(copy, ".claude", "agents", "tracker-discovery.md"), "utf8")), id === "teamPool", "… discovery lists the team backlog only with the team backlog on");
    });
  }
  await withServer("views-on", { version: 6, modules: Object.fromEntries(VIEW_MODULES.map((id) => [id, { enabled: true }])) }, async (s) => {
    for (const id of VIEW_MODULES) {
      same(await statuses(s, ROUTES[id]), all(ROUTES[id], 200), `all three on: the routes of ${id} answer`);
      await present(s, id, `all three on, ${id}`);
    }
    await absent(s, "greeting", "all three on, the example pack's module");
    same((await s.get("/api/config")).body.moduleUi.tabs.map((t: any) => t.id), ["pool", "prs", "reviews"], "/api/config lists the three tabs");
    ok(/optional module jobs: myPullRequests, reviewRequests"/.test(s.output()), "the timers of the pull-request list and of the review requests are armed");
    const prs = (await s.get("/api/prs")).body;
    same([prs.snapshot.prs, prs.actions], [[], []], "the pull-request list answers, empty");
    same((await s.get("/api/pool/status")).body, { refreshing: false, checkingPrs: false, fetching: [] }, "the team backlog says nothing is running");
  });

  // --- a2b. the team backlog's jobs, from the request to the run -------------------------------------------
  {
    const engine = (root: string, args: string[], input?: unknown) => {
      const r = spawnSync(path.join(REPO, "node_modules", ".bin", "tsx"), ["engine/cli.ts", ...args], { cwd: copy, env: { ...process.env, ...dataDir(root) }, input: input === undefined ? undefined : JSON.stringify(input), encoding: "utf8" });
      same(r.status, 0, `engine ${args[0]} (${r.stderr.trim()})`);
      return r.stdout.trim() ? JSON.parse(r.stdout) : null;
    };
    const stub = (kind: string, capabilities: Record<string, string[]>) => ({ kind, provider: "stub", enabled: true, mcp: { transport: "stdio", command: "true" }, capabilities });
    const tracker = stub("tracker", { "tracker.issue.list": ["list_issues"], "tracker.issue.get": ["get_issue"] });
    const codeHost = stub("codehost", { "codehost.pr.search": ["search_prs"] });
    // No timer starts anything here: every run below is one a request asked for.
    const quiet = { tick: { interval: "0" }, prSync: { interval: "0" }, prConflict: { interval: "0" } };
    const backlogOn = (connectors: Record<string, unknown>) => ({ version: 5, connectors, schedules: quiet, modules: { teamPool: { enabled: true } } });
    const backlogIssue = (key: string) => ({ key, title: `Backlog issue ${key}`, source: "team-pool" });
    const idle = async (s: Booted) => {
      const st = (await s.get("/api/pool/status")).body;
      return !st.refreshing && !st.checkingPrs && !st.fetching.length;
    };

    // Nothing connected: nothing can be started, and the answer says why instead of "already running".
    await withServer("backlog-unconnected", backlogOn({}), async (s) => {
      const refresh = (await s.post("/api/pool/refresh")).body;
      same([refresh.ok, refresh.launched, refresh.alreadyRunning], [true, false, false], "team backlog, no tracker connected: a refresh starts nothing, and is not reported as already running");
      ok(/tracker-discovery cannot run — connect /.test(refresh.reason) && /tracker\.issue\.list/.test(refresh.reason), "… the answer says what to connect");
      const check = (await s.post("/api/pool/check-prs")).body;
      same([check.launched, check.alreadyRunning, /codehost\.pr\.search/.test(check.reason)], [false, false, true], "… and so does the pull-request check");
      same((await s.post("/api/pool/fetch", { key: "not a key" })).status, 400, "… a key that is not one is refused");
      await sleep(200);
      same(s.runs(), 0, "… nothing ran");
    });

    await withServer("backlog-jobs", backlogOn({ tracker, codeHost }), async (s) => {
      // Refresh: discovery by itself, then the pull-request check.
      fs.writeFileSync(stubHold, "");
      const first = (await s.post("/api/pool/refresh")).body;
      same([first.launched, first.alreadyRunning, first.reason], [true, false, undefined], "team backlog, connected: a refresh starts discovery");
      await until(() => s.runs() === 1, "the discovery run to start");
      same((await s.get("/api/pool/status")).body, { refreshing: true, checkingPrs: true, fetching: [] }, "… the status says it is refreshing");
      const again = (await s.post("/api/pool/refresh")).body;
      same([again.launched, again.alreadyRunning, again.reason], [false, true, undefined], "… a second refresh meanwhile is already running: no second run");
      const running = (await s.get("/api/runs")).body.running.map((r: any) => [r.name, r.label, r.agent]);
      same(running, [["discovery", "Refresh From Tracker", "tracker-discovery"]], "… the run is the lifecycle's discovery, labelled as the refresh");
      fs.rmSync(stubHold);
      await until(() => s.runs() === 2, "the pull-request check to follow the refresh");
      same(stubAgents(), ["tracker-discovery", "pool-pr-check"], "when the refresh ends the pull-request check runs, and nothing else");
      await until(() => idle(s), "the backlog jobs to finish");

      // The check by itself.
      same((await s.post("/api/pool/check-prs")).body.launched, true, "the pull-request check can be asked for by itself");
      await until(async () => s.runs() === 3 && (await idle(s)), "the pull-request check to finish");

      // Add by key: one run per key; a key that is already a work item starts nothing.
      const fetched = (await s.post("/api/pool/fetch", { key: "abc-7" })).body;
      same([fetched.key, fetched.launched, fetched.alreadyRunning], ["ABC-7", true, false], "adding an issue by its key starts a fetch for it");
      await until(async () => s.runs() === 4 && (await idle(s)), "the fetch to finish");
      const fetchRun = (await s.get("/api/runs")).body.recent.find((r: any) => r.name === "pool-fetch:ABC-7");
      same([fetchRun?.label, fetchRun?.agent, fetchRun?.target], ["Add To Backlog By ID", "pool-fetch", { type: "pool", key: "ABC-7" }], "… run as the backlog's fetch job, for that key");
      engine(s.root, ["reconcile"], [backlogIssue("ABC-7")]);
      const known = (await s.post("/api/pool/fetch", { key: "ABC-7" })).body;
      same([known.launched, known.exists], [false, { stage: "candidate", dismissed: false }], "an issue that is already in the backlog is not fetched again");

      // A tick's discovery is followed by the pull-request check while a candidate was never checked …
      const before = s.runs();
      same((await s.post("/api/tick")).body.started, true, "a lifecycle tick is started by hand");
      await until(() => stubAgents().slice(before).includes("pool-pr-check"), "the pull-request check to follow the tick's discovery");
      same(stubAgents().slice(before, before + 2), ["tracker-discovery", "pool-pr-check"], "after a tick's discovery the backlog's hook starts the pull-request check: a candidate was never checked");
      await until(async () => (await idle(s)) && !(await s.get("/api/tick")).body.ticking, "the tick to finish");
      // … and not when every candidate was checked within the day.
      engine(s.root, ["link-prs"], [{ key: "ABC-7", prs: [] }]);
      const checked = s.runs();
      same((await s.post("/api/tick", { discover: true })).body.ok, true, "another tick");
      await until(() => s.runs() > checked, "the tick's discovery to run");
      await until(async () => !(await s.get("/api/tick")).body.ticking, "the tick to finish");
      await sleep(300);
      ok(!stubAgents().slice(checked).includes("pool-pr-check"), "with every candidate checked within the day, the tick's discovery is not followed by a check");

      // Claiming is an intent of the module: applied while it is on.
      const claim = await s.post("/api/intents", { kind: "claim", key: "ABC-7" });
      same(claim.status, 200, "team backlog on: a claim is accepted");
      same(engine(s.root, ["feature", "ABC-7"]).stage, "discovered", "… and the candidate enters the lifecycle");
    });

    // The lifecycle without the module: discovery is not followed by a check, no candidate is taken in, and the
    // module's intents are refused — by the server and by the engine.
    await withServer("backlog-off", { version: 5, connectors: { tracker, codeHost }, schedules: quiet }, async (s) => {
      const out = engine(s.root, ["reconcile"], [backlogIssue("ABC-8"), { key: "ABC-9", title: "Mine", source: "assigned" }]);
      same([out.created, out.ignored], [["ABC-9"], ["ABC-8"]], "team backlog off: reconcile takes the assigned issue and leaves the backlog issue out");
      same((await s.post("/api/tick")).body.started, true, "a tick");
      await until(() => s.runs() >= 1, "the tick's discovery to run");
      await until(async () => !(await s.get("/api/tick")).body.ticking, "the tick to finish");
      await sleep(300);
      ok(stubAgents().includes("tracker-discovery") && !stubAgents().includes("pool-pr-check"), "… a tick's discovery runs, and no pull-request check follows it");
      for (const kind of ["claim", "dismiss"]) {
        const res = await s.post("/api/intents", { kind, key: "ABC-9" });
        same([res.status, /belongs to the module 'teamPool'/.test(res.body.error)], [400, true], `… the server refuses '${kind}': it is the module's intent`);
      }
      same((await s.post("/api/intents", { kind: "park", key: "ABC-9" })).status, 200, "… an intent of the lifecycle is accepted");
      // Written to the inbox behind the server's back (the engine CLI is what an agent or a script would use).
      engine(s.root, ["enqueue"], { kind: "claim", key: "ABC-9" });
      const applied = engine(s.root, ["apply-intents"]).applied.filter((a: any) => a.intent === "claim");
      same(applied.map((a: any) => [a.ok, /belongs to the module 'teamPool'.*switched off/.test(a.detail)]), [[false, true]], "… and the engine refuses it too");
    });
  }

  // --- a3. an installation from before the three were modules keeps them ---------------------------------
  await withServer("migrated", { version: 2, app: { name: "Forge", description: "Ours." }, modules: { holograms: { enabled: true } }, holograms: { every: "6h" } }, async (s) => {
    const mods = (await s.get("/api/modules")).body.modules;
    same(mods.filter((m: any) => m.enabled).map((m: any) => m.id), VIEW_MODULES, "a version-2 config boots with the three views on");
    for (const id of VIEW_MODULES) await present(s, id, `migrated install, ${id}`);
    const files = fs.readdirSync(path.join(s.root, ".swarm"));
    ok(files.includes("config.json.v2.bak"), "… its config is kept as a backup");
    const written = JSON.parse(fs.readFileSync(path.join(s.root, ".swarm", "config.json"), "utf8"));
    same(written.version, 6, "… and rewritten as today's version");
    // A module the file has on that no installed pack brings: kept, reported, and the server runs without it.
    same([written.modules.holograms, written.holograms], [{ enabled: true }, { every: "6h" }], "a module that is not installed keeps its switch and its block in the file");
    const sentence = "module holograms is configured but its pack is not installed — install it or remove the block";
    ok(s.output().includes(sentence), "… the server says so when it starts");
    const report = (await s.get("/api/modules")).body;
    same(report.notInstalled, [{ id: "holograms", message: sentence }], "… and so does /api/modules, for Settings → Modules");
    same(report.modules.some((m: any) => m.id === "holograms"), false, "… it is not listed as a module");
  });

  // --- d. a module switched off while the server runs -------------------------------
  // Routes and timers are fixed at boot; the config is read on every launch. With the module off its agent has no
  // definition in use: it must be refused, not started without one (and so without its tool list).
  {
    const codeHost = { kind: "codehost", provider: "stub", enabled: true, mcp: { transport: "stdio", command: "true" }, capabilities: { "codehost.pr.search": ["search_prs"] } };
    const quiet = { tick: { interval: "0" }, prSync: { interval: "0" }, prConflict: { interval: "0" }, poolFetch: { interval: "0" } };
    const config = (enabled: boolean, connectors: Record<string, unknown> = {}) => ({ version: 5, connectors, schedules: quiet, modules: { teamPool: { enabled } } });
    await withServer("switched-off", config(true), async (s) => {
      // The module's own route starts its agent directly.
      const check = async () => (await s.post("/api/pool/check-prs")).body;
      const moduleRow = async () => (await s.get("/api/modules")).body.modules.find((m: any) => m.id === "teamPool");

      const unconnected = await check();
      same([unconnected.launched, /pool-pr-check cannot run — connect /.test(unconnected.reason)], [false, true], "module on, nothing connected: its agent is refused for its missing capability");
      same(s.runs(), 0, "… and nothing is started");

      // Switched off, with what its agent needs connected: the only thing in the way is the module switch.
      s.setConfig(config(false, { codeHost }));
      await until(async () => (await moduleRow()).configured === false, "the server to see the new config");
      same((await moduleRow()).enabled, true, "the module still runs in this process until the restart");
      await present(s, "teamPool", "switched off without a restart");
      const off = await check();
      same([off.launched, /pool-pr-check belongs to the module 'teamPool' \(Team backlog\), which is switched off — set modules\.teamPool\.enabled/.test(off.reason)], [false, true], "its route still takes the request, and its agent is refused because its module is off");
      await sleep(300);
      same(s.runs(), 0, "no agent of the module was started — not with its definition, not without it");

      // Switched on again, the capability connected: the same route starts the agent, from its definition.
      s.setConfig(config(true, { codeHost }));
      await until(async () => (await moduleRow()).configured === true, "the server to see the module on again");
      same((await check()).launched, true, "switched on again, its capability connected: the same route starts the agent");
      await until(() => s.runs() > 0, "the agent to be started");
      const argv: string[] = JSON.parse(fs.readFileSync(path.join(stubOut, fs.readdirSync(stubOut)[0]), "utf8")).argv;
      same(argv[argv.indexOf("--agent") + 1], "pool-pr-check", "… as the agent it is, with its definition");
    });
  }

  if (!PACK) return;

  // --- c. the example pack and a core module ----------------------------------------
  await withServer("pack", { version: 6, packs: [EXAMPLE_PACK], modules: { reviewRequests: { enabled: true }, greeting: { enabled: true } }, greeting: { name: "Ada" } }, async (s) => {
    const mods = (await s.get("/api/modules")).body;
    same(mods.modules.filter((m: any) => m.enabled || m.pack).map((m: any) => [m.id, m.enabled, m.pack ?? null]), [["reviewRequests", true, null], ["greeting", true, EXAMPLE_PACK]], "the core module and the pack's module are on");
    same(mods.packs.map((p: any) => [p.name, p.enabled, p.modules]), [[EXAMPLE_PACK, true, ["greeting"]]], "its pack is enabled");
    for (const id of ["reviewRequests", "greeting"]) same(await statuses(s, ROUTES[id]), all(ROUTES[id], 200), `the routes of ${id} answer`);
    for (const id of ["reviewRequests", "greeting"]) await present(s, id, `pack enabled, ${id}`);
    for (const id of VIEW_MODULES.filter((x) => x !== "reviewRequests")) await absent(s, id, `pack enabled, ${id}`);
    same(await statuses(s, CORE_ROUTES), all(CORE_ROUTES, 200), "… and so do the core routes");
    const greeting = (await s.get("/api/greeting")).body;
    same([greeting.greeting, greeting.name, greeting.note, greeting.running], ["Hello, Ada!", "Ada", null, false], "the pack's route answers from the module's config block");
    const cfg = (await s.get("/api/config")).body;
    same(cfg.moduleUi.tabs.map((t: any) => [t.id, t.module, t.pack ?? null]), [["reviews", "reviewRequests", null], ["greeting", "greeting", EXAMPLE_PACK]], "the client gets the module tabs");
    same(cfg.greeting, { name: "Ada" }, "… and the module's block of the config");
    const rendered = s.rendered();
    for (const a of ["pr-reviewer", "greeter"]) ok(rendered.includes(`agents/${a}`), `${a} is rendered`);
    const greeter = fs.readFileSync(path.join(copy, ".claude", "agents", "greeter.md"), "utf8");
    ok(greeter.includes(`npx tsx packs/${EXAMPLE_PACK}/engine/greeting-cli.ts`), "a pack agent calls the pack's own CLI");
    same((await s.get("/")).status, 200, "the client is served");
  });

  // --- c2. the pack's module alone, and switched off while the server runs -------------------
  const packOnly = (enabled: boolean) => ({ version: 6, packs: [EXAMPLE_PACK], modules: { greeting: { enabled } } });
  await withServer("pack-only", packOnly(true), async (s) => {
    same(await statuses(s, ROUTES.greeting), all(ROUTES.greeting, 200), "the enabled module's routes answer");
    same(await statuses(s, ROUTES.reviewRequests), all(ROUTES.reviewRequests, 404), "the others answer 404");
    await present(s, "greeting", "the pack's module alone");
    await absent(s, "reviewRequests", "the pack's module alone, the review requests");
    const cfg = (await s.get("/api/config")).body;
    same(cfg.moduleUi.tabs.map((t: any) => [t.id, t.enabled]), [["greeting", true]], "only its tab is listed");
    same(s.rendered().filter((f) => MODULE_FILES.test(f)), ["agents/greeter"], "only its agent is rendered");

    // Its route starts its agent: from the definition, through the launch gate like any other run.
    same(s.runs(), 0, "nothing runs yet");
    const asked = await s.post("/api/greeting/ask");
    same([asked.status, asked.body?.launched], [200, true], "the module's route starts its agent (it needs no connector)");
    await until(() => s.runs() === 1, "the greeter to be started");
    const argv: string[] = JSON.parse(fs.readFileSync(path.join(stubOut, fs.readdirSync(stubOut)[0]), "utf8")).argv;
    same(argv[argv.indexOf("--agent") + 1], "greeter", "… as the agent it is, with its definition");
    await until(async () => (await s.get("/api/greeting")).body.running === false, "the greeter's run to end");

    // Switched off while the server runs: the route stays until the restart, the agent is refused.
    s.setConfig(packOnly(false));
    await until(async () => (await s.get("/api/modules")).body.modules.find((m: any) => m.id === "greeting").configured === false, "the server to see the module switched off");
    const off = await s.post("/api/greeting/ask");
    same([off.status, off.body?.launched], [200, false], "module switched off without a restart: its agent is not started");
    await until(() => /greeter belongs to the module 'greeting' \(Greeting\), which is switched off/.test(s.output()), "the refusal for the module being off");
    await sleep(300);
    same(s.runs(), 1, "… and the harness was not started again");
  });

  // --- c3. the flag without the pack -------------------------------------------------
  await withServer("no-pack-flag", { version: 6, modules: { greeting: { enabled: true } } }, async (s) => {
    same(await statuses(s, ROUTES.greeting), all(ROUTES.greeting, 404), "a pack module whose pack is not enabled stays off");
    same((await s.get("/api/modules")).body.modules.find((m: any) => m.id === "greeting").enabled, false, "… and is reported off");
  });
}

main()
  .then(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`modules: ok — ${checks} checks${PACK ? "" : demoPackHere(REPO) ? " (other packs are installed beside the demo pack: core modules only here, the pack parts run in the clone of tests/example-pack.test.ts)" : " (the demo pack is not in this copy: core modules only)"}`);
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    console.error(`(sandbox kept at ${tmp})`);
    process.exit(1);
  });
