/**
 * The swarm in a brand-new environment, end to end.
 *
 * Nothing of the checkout's own data is used. The test makes:
 *
 *   - a fresh clone of the committed tree (tests/clone.ts): its packs folder
 *     holds the demo pack, found by itself and enabled nowhere,
 *     and starts the real server from it on a free loopback port, with an
 *     empty data directory: no `.swarm/`, no config;
 *   - a toy project: a git repository with a bare remote;
 *   - two stand-in services behind MCP servers on loopback — a tracker with a
 *     transition workflow under the tool names of the `jira` preset, a code
 *     host under those of the `github` preset (tests/fixtures/e2e-services.mjs);
 *   - `claude` and `codex` executables first on PATH that are a scripted
 *     stand-in (tests/fixtures/fake-harness.mjs): started by the real run
 *     registry through the real adapters, they play each agent by doing what
 *     its definition instructs — the engine CLI, git in the worktree, the
 *     run's connector tools — and print the CLI's own event stream.
 *
 * Then it walks the documented first run through the HTTP API only
 * (onboarding status → secrets → tracker and code-host connectors → Test →
 * identity → project → status map → per-agent harness), and one issue
 * through the whole lifecycle:
 *
 *   discovered → analyzing → awaiting_approval (approved through the API)
 *   → implementing (a real commit in a worktree, pushed to the bare remote)
 *   → review → verifying → in_review (a pull request on the code host,
 *   merged there by "a reviewer") → testing → awaiting_test_signoff (signed
 *   off through the API) → analyzing_metrics → done.
 *
 * Checked on the way: the tracker write-backs as the tracker recorded them;
 * the missing-capability policy (no tracker connected: discovery is not
 * started; no logs or metrics connected: the metrics stage is skipped, with
 * the reason on the feature); the push guard refusing a push to the default
 * branch from inside a run; both harnesses used through per-agent selection;
 * credentials reaching the runs without appearing on a command line, in the
 * config, or in a log.
 *
 * No network beyond loopback, no real harness, no real service.
 * Run: npm test (or npx tsx tests/e2e.test.ts).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXAMPLE_PACK, freshClone, packDirs, packFilesBesidesDemo } from "./clone.ts";
import { dataDir } from "./data-dir.ts";
import { startCodeHost, startTracker } from "./fixtures/e2e-services.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-e2e-")));

let checks = 0;
let lastCheck = "(none)";
let finished = false;
process.on("exit", () => {
  if (finished) return;
  console.error(`FAIL the test stopped before its end — last check passed: ${lastCheck}\n(the directory is kept: ${tmp})`);
  process.exitCode = 1;
});
function ok(cond: unknown, what: string): void {
  checks++;
  if (!cond) throw new Error(`FAIL ${what}`);
  lastCheck = what;
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, `FAIL ${what}`);
  lastCheck = what;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => Promise<boolean> | boolean, what: string, timeoutMs = 120_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}`);
}
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}
function sh(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8" });
  assert.equal(r.status, 0, `${cmd} ${args.join(" ")} (in ${cwd}): ${r.stderr}`);
  return r.stdout.trim();
}

// ---------------------------------------------------------------------------
// The environment
// ---------------------------------------------------------------------------

const app = path.join(tmp, "app");
const data = path.join(tmp, "data");
const toy = path.join(tmp, "projects", "toy");
const remote = path.join(tmp, "remotes", "toy.git");
const bin = path.join(tmp, "bin");
const records = path.join(tmp, "harness-records");
const TRACKER_TOKEN = "tracker-token-8f1c2e7a90";
const CODEHOST_TOKEN = "codehost-token-51b7d3c644";
const ME = "ada@example.test";

// --- a fresh clone: the demo pack is in its packs folder, and nothing enables it ---
const packs = packDirs(REPO);
// (The registry of installed packs is written here because the test starts the server directly, not through the start script.)
const cloned = freshClone(REPO, app, { registry: true });
ok(cloned.length > 200 && cloned.includes("engine/cli.ts") && cloned.includes("agents/feature-analyst.md"), `the clone has the committed tree (${cloned.length} files)`);
same(packDirs(app), [EXAMPLE_PACK], "the clone has the demo pack and no other");
same(packFilesBesidesDemo(cloned), ["packs/README.md"], "… nothing else under packs/ is part of the tree but its README");
ok(!cloned.some((f) => f.startsWith(".swarm/") || f.startsWith(".claude/agents/") || f.includes("node_modules/")), "nothing of an installation's data or build output is in the clone");
ok(!fs.existsSync(path.join(data, ".swarm")), "the data directory is blank: no config, no state");

// --- the toy project: a checkout with a bare remote ---
const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(tmp, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
fs.writeFileSync(gitEnv.GIT_CONFIG_GLOBAL!, "[user]\n\tname = Toy Developer\n\temail = dev@example.test\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n");
fs.mkdirSync(remote, { recursive: true });
fs.mkdirSync(toy, { recursive: true });
sh("git", ["init", "--bare", "--initial-branch=main", remote], tmp, gitEnv);
sh("git", ["init", "--initial-branch=main"], toy, gitEnv);
fs.writeFileSync(path.join(toy, "lib.js"), 'function greet(name) {\n  return `Hello, ${name}!`;\n}\n\nmodule.exports = { greet };\n');
fs.writeFileSync(path.join(toy, "test.js"), 'const assert = require("node:assert/strict");\nconst lib = require("./lib.js");\n\nassert.equal(lib.greet("Ada"), "Hello, Ada!");\nconsole.log("ok");\n');
fs.writeFileSync(path.join(toy, "package.json"), `${JSON.stringify({ name: "toy", version: "1.0.0", private: true, scripts: { test: "node test.js" } }, null, 2)}\n`);
sh("git", ["add", "-A"], toy, gitEnv);
sh("git", ["commit", "-m", "Initial commit"], toy, gitEnv);
sh("git", ["remote", "add", "origin", remote], toy, gitEnv);
sh("git", ["push", "-u", "origin", "main"], toy, gitEnv);
sh("git", ["remote", "set-head", "origin", "main"], toy, gitEnv);
const mainAtStart = sh("git", ["rev-parse", "main"], remote, gitEnv);

// --- the stand-in services ---
const presetTools = (id: string): string[] => Object.keys(JSON.parse(fs.readFileSync(path.join(app, "engine", "connector-presets", `${id}.json`), "utf8")).tools);
const tracker = await startTracker(presetTools("jira"), {
  token: TRACKER_TOKEN,
  site: "https://tracker.example.test",
  me: ME,
  workflow: {
    "To Do": { category: "new", transitions: { "In Progress": "In Progress" } },
    "In Progress": { category: "indeterminate", transitions: { "To Do": "To Do", "In Review": "In Review", Done: "Done" } },
    "In Review": { category: "indeterminate", transitions: { "In Progress": "In Progress", Done: "Done" } },
    Done: { category: "done", transitions: { Reopen: "To Do" } },
  },
});
const codehost = await startCodeHost(presetTools("github"), { token: CODEHOST_TOKEN, site: "https://code.example.test", login: "ada" });

// --- the stand-in harness CLIs, first on PATH ---
fs.mkdirSync(bin, { recursive: true });
fs.mkdirSync(records, { recursive: true });
for (const cli of ["claude", "codex"]) {
  fs.writeFileSync(path.join(bin, cli), `#!/bin/sh\nexec "${process.execPath}" "${path.join(HERE, "fixtures", "fake-harness.mjs")}" ${cli} "$@"\n`, { mode: 0o755 });
}

// --- the server, from the clone ---
let port = await freePort();
while (port === 7717 || port === 5173) port = await freePort();
const serverEnv: NodeJS.ProcessEnv = {
  ...gitEnv,
  PATH: [bin, process.env.PATH].join(path.delimiter),
  ...dataDir(data),
  PORT: String(port),
  HOST: "127.0.0.1",
  HOME: path.join(tmp, "home"),
  CLAUDE_CONFIG_DIR: path.join(tmp, "home", "claude"),
  CODEX_HOME: path.join(tmp, "home", "codex"),
  FAKE_HARNESS_OUT: records,
  FAKE_HARNESS_PROBE_GUARD: "1",
  FAKE_HARNESS_SECRETS: `${TRACKER_TOKEN},${CODEHOST_TOKEN}`,
  // The syncs that start by the clock (Monday to Friday, half a minute after the server) are off: every run of this test is one it starts,
  // on any day of the week.
  MY_PRS_INTERVAL_MS: "0",
  MY_PRS_STATUS_INTERVAL_MS: "0",
  REVIEWS_SYNC_INTERVAL_MS: "0",
};
for (const k of ["SWARM_API", "SWARM_API_TOKEN", "SWARM_RUN_ID", "SWARM_SESSION_ID", "SWARM_CLIENT_URL", "SWARM_CLIENT_PORT", "TICK_INTERVAL_MS", "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS"]) delete serverEnv[k];
fs.mkdirSync(serverEnv.CLAUDE_CONFIG_DIR!, { recursive: true });
fs.mkdirSync(data, { recursive: true });

let output = "";
const server: ChildProcess = spawn(path.join(app, "node_modules", ".bin", "tsx"), ["ui/server/index.ts"], { cwd: app, env: serverEnv, stdio: ["ignore", "pipe", "pipe"] });
server.stdout!.on("data", (d) => (output += d));
server.stderr!.on("data", (d) => (output += d));
const base = `http://127.0.0.1:${port}`;
let token = "";

interface Answer {
  status: number;
  body: any;
}
async function api(method: string, url: string, body?: unknown): Promise<Answer> {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, body: type.includes("json") ? await res.json() : await res.text() };
}
/** A call that must succeed. */
async function call(method: string, url: string, body?: unknown, expect = 200): Promise<any> {
  const res = await api(method, url, body);
  assert.equal(res.status, expect, `${method} ${url} → ${res.status}: ${JSON.stringify(res.body).slice(0, 600)}`);
  return res.body;
}

/** Nothing is running and nothing waits: the tick is over and every run it started has ended. */
async function idle(what: string): Promise<void> {
  await until(async () => {
    if (server.exitCode !== null) throw new Error(`the server exited:\n${output.slice(-3000)}`);
    const t = await call("GET", "/api/tick");
    const r = await call("GET", "/api/runs");
    return !t.ticking && t.queued.length === 0 && r.running.length === 0;
  }, what, 180_000);
}
let ticks = 0;
/** One lifecycle tick, and everything it starts, to the end. Returns the tick's summary. */
async function tick(what: string, opts: { discover?: boolean } = {}): Promise<any> {
  const before = (await call("GET", "/api/tick")).last?.at;
  same((await call("POST", "/api/tick", opts)).ok, true, `tick ${++ticks} (${what}) accepted`);
  await until(async () => {
    const t = await call("GET", "/api/tick");
    return !t.ticking && t.last && t.last.at !== before;
  }, `the tick (${what}) to finish its first round`, 180_000);
  await idle(`the runs of the tick (${what}) to end`);
  return (await call("GET", "/api/tick")).last.summary;
}
const feature = async (key: string): Promise<any> => call("GET", `/api/features/${key}`);
const harnessRecords = (): any[] => fs.readdirSync(records).map((f) => JSON.parse(fs.readFileSync(path.join(records, f), "utf8")));
const allRuns = async (): Promise<any[]> => (await call("GET", "/api/runs?limit=300")).recent;
/** The newest finished run of an agent. */
async function lastRun(agent: string): Promise<any> {
  const run = (await allRuns()).find((r) => r.agent === agent);
  ok(run, `a run of ${agent} is on record`);
  return run;
}
const recordOf = (run: any): any => JSON.parse(fs.readFileSync(path.join(records, `${run.id}.json`), "utf8"));

try {
  // -------------------------------------------------------------------------
  // 1. A blank install boots
  // -------------------------------------------------------------------------
  await until(async () => {
    if (server.exitCode !== null) throw new Error(`the server exited:\n${output.slice(-3000)}`);
    const file = path.join(data, ".swarm", "server-token");
    if (!token && fs.existsSync(file)) token = fs.readFileSync(file, "utf8").trim();
    if (!token) return false;
    try {
      return (await fetch(`${base}/api/features`, { headers: { authorization: `Bearer ${token}` } })).ok;
    } catch {
      return false;
    }
  }, `the server on port ${port}`, 90_000);
  ok(token.length >= 32 && (fs.statSync(path.join(data, ".swarm", "server-token")).mode & 0o077) === 0, "the server created its data directory and a private API token");
  same((await fetch(`${base}/api/features`)).status, 401, "the API needs the token");
  same((await fetch(`${base}/health`)).status, 200, "the server is healthy");
  ok(fs.existsSync(path.join(app, ".claude", "agents", "feature-analyst.md")) && fs.existsSync(path.join(app, ".claude", "commands", "swarm-tick.md")), "the agents and commands were rendered into the clone at start");
  same(await call("GET", "/api/features"), [], "the board is empty");
  const fresh = await call("GET", "/api/config");
  same([fresh.meta.exists, fresh.packs, fresh.connectors, fresh.projects], [false, [], {}, []], "no config file, no pack, no connector, no project");
  same(Object.values(fresh.modules as Record<string, { enabled: boolean }>).some((m) => m.enabled), false, "every optional module is off");
  // The demo pack is in the packs folder, so it is found and offered — and that is all: nothing of it runs.
  const found = await call("GET", "/api/modules");
  same(found.packs.map((p: any) => [p.name, p.enabled]), [[EXAMPLE_PACK, false]], "the demo pack is found by itself and listed, not enabled");
  same(found.modules.filter((m: any) => m.pack).map((m: any) => [m.pack, m.enabled, m.configured, m.routes]), [[EXAMPLE_PACK, false, false, []]], "… its module is off and has no route");
  same([(await fetch(`${base}/api/greeting`, { headers: { authorization: `Bearer ${token}` } })).status, fs.readdirSync(path.join(app, ".claude", "agents")).filter((f) => /greet/.test(f))], [404, []], "… its address answers 404 and none of its agents is rendered");
  same([fresh.lifecycle.template, fresh.lifecycle.stages.map((st: any) => st.id)], ["standard", ["discovered", "analyzing", "awaiting_answers", "awaiting_approval", "implementing", "review", "in_review"]], "a new installation starts on the standard lifecycle");
  // What the client shows about agents comes from here: it names none itself.
  const analystInfo = fresh.agents?.[fresh.stageAgents.analyzing];
  ok(analystInfo && /^[A-Z][A-Za-z]+$/.test(analystInfo.name) && analystInfo.description.length > 40 && !/\{\{/.test(analystInfo.description), "the config names every agent in use and says what it does, placeholders filled in");
  ok(typeof fresh.onDemandAgent === "string" && fresh.agents[fresh.onDemandAgent], "… and which agent runs on-demand rounds");

  // -------------------------------------------------------------------------
  // 2. The first run, through the API
  // -------------------------------------------------------------------------
  let onboarding = await call("GET", "/api/onboarding");
  same([onboarding.complete, onboarding.configExists], [false, false], "onboarding: not complete, no config yet");
  same(onboarding.missing, ["tracker", "codeHost", "project", "identity", "statusMap"], "onboarding names what is missing");
  const harnessStep = onboarding.steps.find((s: any) => s.id === "harness");
  ok(harnessStep.done && /0\.0\.0-fake/.test(harnessStep.detail), "the default harness's CLI is found on PATH, with its version");

  // With nothing connected the tick starts no agent: the missing-capability policy.
  const blankTick = await tick("nothing connected");
  same([blankTick.discovery, blankTick.dispatched, blankTick.trackerSyncs], ["not started", [], []], "without a tracker connector, discovery is not started");
  same((await allRuns()).length, 0, "… and no run was launched at all");
  ok(/tracker\.issue\.list/.test(output) && /not started/.test(output), "the server log says which capability to connect");

  // Secrets are write-only.
  const presets = (await call("GET", "/api/connectors/presets")).presets as any[];
  const jiraPreset = presets.find((p) => p.id === "jira");
  const githubPreset = presets.find((p) => p.id === "github");
  ok(jiraPreset && githubPreset, "the Jira and GitHub presets are offered");
  same((await call("PUT", "/api/secrets/jira", { value: TRACKER_TOKEN })).available, true, "the tracker's credential is stored");
  same((await call("PUT", "/api/secrets/github", { value: CODEHOST_TOKEN })).available, true, "the code host's credential is stored");
  ok(!JSON.stringify(await call("GET", "/api/secrets")).includes(TRACKER_TOKEN), "no route returns a secret's value");

  // A tracker connector from the Jira preset, pointed at the stand-in server.
  const jira = await call("POST", "/api/connectors", { id: "jira", preset: "jira", connector: { enabled: true, mcp: { transport: "http", url: tracker.url, headers: { Authorization: "Bearer ${secret:jira}" }, command: null, args: null, env: null } } }, 201);
  same([jira.connector.kind, jira.connector.enabled, jira.connector.toolsConfirmed, jira.connector.mcp.transport], ["tracker", true, false, "http"], "the tracker connector is saved, unconfirmed until tested");
  // A code-host connector from the GitHub preset, the same way.
  const github = await call("POST", "/api/connectors", { id: "github", preset: "github", connector: { enabled: true, mcp: { url: codehost.url, headers: { Authorization: "Bearer ${secret:github}" } } } }, 201);
  same([github.connector.kind, github.connector.enabled], ["codehost", true], "the code-host connector is saved");

  // Test connection: the capability map against the tools the server really lists.
  for (const [id, stub, n] of [["jira", tracker, presetTools("jira").length], ["github", codehost, presetTools("github").length]] as const) {
    const t = await call("POST", `/api/connectors/${id}/test`, { confirm: true });
    same([t.ok, t.tools.length, t.capabilityCheck.unknownTools, t.toolsConfirmed], [true, n, [], true], `Test of '${id}': connected, ${n} tools listed, every mapped tool exists, the map is confirmed`);
    ok(stub.requests.every((r) => r.authorization && r.authorization.startsWith("Bearer ")), `… and '${id}' was reached with its credential`);
  }
  // A wrong address is reported, not thrown.
  const broken = await call("POST", "/api/connectors/test", { id: "draft", connector: { kind: "tracker", provider: "jira", enabled: true, mcp: { transport: "http", url: `http://127.0.0.1:${await freePort()}/mcp` }, capabilities: {} } });
  ok(broken.ok === false && typeof broken.error === "string", "a connector that cannot be reached fails its test with a reason");

  // Who the swarm acts as.
  await call("PUT", "/api/settings/environment", { identity: { codeHostLogin: "ada", trackerUser: ME } });
  // The project: where it is on the code host, where its checkout is, how it is tested.
  const projects = await call("PUT", "/api/settings/projects", { codeHost: { provider: "github", org: "acme" }, projects: [{ name: "toy", repo: "acme/toy", path: toy, defaultBranch: "main", test: "node test.js", description: "A toy library." }] });
  same(projects.warnings, [], "the project is saved without a warning");
  const repos = await call("GET", "/api/repos");
  same(repos.map((r: any) => [r.name, r.githubRepo, r.pathExists, r.isGit, r.defaultBranch]), [["toy", "acme/toy", true, true, "main"]], "the project's checkout is found and is a git repository");
  // The status map: the preset's tracker settings with this tracker's address — what "Apply" on the connector does.
  const trackerSettings = { ...jiraPreset.settings.tracker, issueUrlTemplate: "https://tracker.example.test/browse/{key}", team: "TOY" };
  const refused = await api("PUT", "/api/settings/workflow", { tracker: jiraPreset.settings.tracker });
  ok(refused.status === 400 && refused.body.errors.some((e: any) => e.path === "tracker.issueUrlTemplate"), "the preset's placeholder address is refused, with the field");
  await call("PUT", "/api/settings/workflow", { tracker: trackerSettings });
  // The workflow the UI draws comes from here, and follows a workflow edit: a stage left without an agent loses its board column.
  // The lifecycle: the wizard's choice. This first run takes the full template — every stage the swarm has.
  {
    const meta = (await call("GET", "/api/settings/workflow")).meta;
    same([meta.templates.map((t: any) => t.id), meta.template, meta.problems], [["minimal", "standard", "full"], "standard", []], "Settings → Workflow offers the three templates and says which one is in use");
    const chosen = await call("PUT", "/api/settings/workflow", { workflow: { template: "full" } });
    same(chosen.restartNeeded ?? [], [], "choosing another template needs no restart");
    const now = await call("GET", "/api/config");
    same([now.lifecycle.template, now.lifecycle.stages.length, now.stageAgents.testing], ["full", 11, "release-tester"], "… and is in effect at once: the full lifecycle, with its agents");
    await until(() => fs.existsSync(path.join(app, ".claude", "agents", "release-tester.md")), "the agents of the stages the full template adds to be rendered", 30_000);
    // What the editor checks while a definition is typed: the same as a save, nothing stored.
    const bad = await call("POST", "/api/workflow/check", { stages: now.lifecycle.stages.slice(0, 2).map((st: any) => ({ id: st.id, label: st.label, kind: "agent", agent: "nobody-here", next: "nowhere" })) });
    ok(bad.ok === false && bad.errors.some((e: any) => /next 'nowhere' is not a stage/.test(e.message)) && bad.errors.some((e: any) => /there is no agent 'nobody-here'/.test(e.message)), "the live check names what is wrong with a definition, stage by stage");
    same((await call("GET", "/api/config")).lifecycle.template, "full", "… and stores nothing");
  }
  {
    const board = (c: any): string[] => c.lifecycle.board.map((col: any) => col.id);
    const before = await call("GET", "/api/config");
    ok(board(before)[0] === "needs_you" && board(before).includes("review") && !board(before).includes("no_agent") && before.lifecycle.stages.some((st: any) => st.id === "review" && st.agent === "code-reviewer"), "GET /api/config describes the workflow: the lifecycle and the board's columns");
    const saved = (await call("GET", "/api/settings/workflow")).value.workflow;
    await call("PUT", "/api/settings/workflow", { workflow: { stages: saved.stages.map((st: any) => (st.id === "review" ? { ...st, agent: "" } : st)) } });
    const edited = await call("GET", "/api/config");
    ok(!board(edited).includes("review") && edited.lifecycle.board.find((col: any) => col.id === "no_agent")?.stages.includes("review"), "a workflow edit changes the board columns");
    await call("PUT", "/api/settings/workflow", { workflow: saved });
    same(board(await call("GET", "/api/config")), board(before), "… and the edit taken back restores them");
  }
  // A second harness for two of the agents.
  await call("PUT", "/api/settings/harnesses", { harness: { default: "claude-code", agents: { "tracker-sync": { harness: "codex" }, "code-reviewer": { harness: "codex" } } } });
  const harnesses = await call("GET", "/api/harnesses");
  same(harnesses.harnesses.map((h: any) => [h.id, h.available]).sort(), [["claude-code", true], ["codex", true]], "both harness CLIs are detected");
  same(harnesses.agents, { "tracker-sync": { harness: "codex" }, "code-reviewer": { harness: "codex" } }, "the per-agent harness choice is stored");
  const probe = await call("POST", "/api/harnesses/codex/probe");
  same([probe.ok, probe.checks.map((c: any) => c.ok)], [true, [true, true]], "the harness probe passes for a CLI that is there and answers (it starts no run)");
  same([(await fetch(`${base}/api/harnesses/codex/probe`, { method: "POST" })).status, (await api("POST", "/api/harnesses/nope/probe")).status], [401, 404], "… needs the token, and knows only this build's harnesses");

  onboarding = await call("GET", "/api/onboarding");
  same([onboarding.complete, onboarding.missing], [true, []], "onboarding is complete");
  ok(onboarding.steps.find((s: any) => s.id === "test").done, "… and every connector's tools are confirmed");

  // What was written: a profile without machine paths or secrets, a local file with them as references.
  const profileFile = fs.readFileSync(path.join(data, ".swarm", "config.json"), "utf8");
  const localFile = fs.readFileSync(path.join(data, ".swarm", "config.local.json"), "utf8");
  ok(!profileFile.includes(tmp) && !profileFile.includes(TRACKER_TOKEN) && !profileFile.includes(ME), "the profile holds no path of this machine, no identity and no secret");
  ok(localFile.includes(toy) && localFile.includes(ME) && !localFile.includes(TRACKER_TOKEN) && !localFile.includes(CODEHOST_TOKEN), "the local file holds the checkout path, the identity and references to the secrets");
  same(JSON.parse(profileFile).packs ?? [], [], "no pack is enabled");
  const audit = (await call("GET", "/api/audit?limit=100")).entries as any[];
  ok(audit.length >= 8 && !JSON.stringify(audit).includes(TRACKER_TOKEN), `every settings change is in the audit log, without a value (${audit.length} entries)`);
  // The rendered definition names the connector's real tools.
  await until(() => /mcp__jira__jira_transition_issue/.test(fs.readFileSync(path.join(app, ".claude", "agents", "tracker-sync.md"), "utf8")), "the agents to be rendered again with the connectors", 30_000);
  const rendered = fs.readFileSync(path.join(app, ".claude", "agents", "feature-analyst.md"), "utf8");
  ok(/^tools: .*mcp__jira__jira_get_issue/m.test(rendered) && /## Tools in this environment/.test(rendered), "a rendered agent is limited to, and told about, the tools of the connectors");
  ok(!packs.some((p) => new RegExp(p, "i").test(rendered)), "… and names nothing of a pack");

  // -------------------------------------------------------------------------
  // 3. The lifecycle
  // -------------------------------------------------------------------------
  const KEY = "TOY-1";
  tracker.add({ key: KEY, summary: "Add a farewell function", description: "The library greets; it should also say goodbye: farewell(name) returns `Goodbye, <name>!`.", status: "To Do", assignee: ME });
  tracker.add({ key: "TOY-2", summary: "Someone else's issue", status: "To Do", assignee: "grace@example.test" });

  // discovery → analysis → the approval gate
  let summary = await tick("discovery and analysis");
  same([summary.discovery, summary.dispatched, summary.errors], ["done", [KEY], []], "the tick discovered the issue and dispatched its first step");
  let f = await feature(KEY);
  same([f.stage, f.source, f.issueUrl, f.title], ["awaiting_approval", "assigned", `https://tracker.example.test/browse/${KEY}`, "Add a farewell function"], "the issue was found, analysed and parked at the approval gate");
  same((await call("GET", "/api/features")).map((x: any) => x.key), [KEY], "only the issue assigned to the user is on the board");
  ok(/farewell/.test(f.analysis) && f.repos.length === 1 && f.repos[0] === "toy", "the analysis names the repo");
  same(f.gates.map((g: any) => [g.id, g.status, g.stage]), [["gate-awaiting_approval", "pending", "implementing"]], "the approval gate is pending");
  same(tracker.writes, [{ op: "transition", key: KEY, transition: "In Progress", from: "To Do", to: "In Progress" }], "the tracker recorded the move to In Progress, as a transition");
  same([f.trackerStatus, f.trackerStatusCategory, f.trackerSync?.status], ["In Progress", "started", "done"], "… and the feature shows the tracker's status, in the neutral category");
  const analyst = await lastRun("feature-analyst");
  same([analyst.status, analyst.harness, analyst.agentDef, analyst.kind], ["done", "claude-code", "feature-analyst", "step"], "the analyst ran on the default harness, from its definition");
  const discovery = await lastRun("tracker-discovery");
  same([discovery.status, discovery.harness], ["done", "claude-code"], "discovery ran as its own run");

  // The gate holds until a person approves.
  summary = await tick("the gate holds", { discover: false });
  same([summary.dispatched, (await feature(KEY)).stage], [[], "awaiting_approval"], "nothing is dispatched while the gate is pending");
  // The inbox lists the gate, and the gate is a step of the run that raised it.
  same((await fetch(`${base}/api/inbox`)).status, 401, "the inbox needs the token");
  const inbox = await call("GET", "/api/inbox");
  const gateItem = inbox.items.find((i: any) => i.id === `gate:${KEY}:gate-awaiting_approval`);
  ok(gateItem && gateItem.kind === "gate" && gateItem.key === KEY && !gateItem.parked, "the pending approval is an inbox item");
  same([inbox.counts.byKind.gate, inbox.counts.total >= 1], [1, true], "… and is counted");
  same(gateItem.actions.map((a: any) => a.intent?.kind ?? a.to), ["approve", "reject", `/work/item/${KEY}`], "… with its outcomes: approve, reject, open");
  const analystRun = await lastRun("feature-analyst");
  same([gateItem.runId, gateItem.node], [analystRun.id, `human:gate:${KEY}:gate-awaiting_approval`], "… raised by the analyst's run, as a step of its trace");
  const asked = (await call("GET", `/api/runs/${analystRun.id}/trace`)).events.filter((e: any) => e.type.startsWith("human."));
  same(asked.map((e: any) => [e.type, e.id, e.kind]), [["human.request", `gate:${KEY}:gate-awaiting_approval`, "gate"]], "the analyst's trace holds the request to the person, once");
  // Rejected, analysed again, pending again: the same gate is asked a second time — in the trace of the run that raised it this time.
  same((await call("POST", "/api/intents", { kind: "reject", key: KEY, gateId: "gate-awaiting_approval", note: "look again" })).applied, true, "a rejection is accepted");
  same((await feature(KEY)).stage, "analyzing", "rejected through the API: back to analysis");
  summary = await tick("analysis again", { discover: false });
  f = await feature(KEY);
  same([summary.dispatched, f.stage, f.gates.map((g: any) => [g.id, g.status])], [[KEY], "awaiting_approval", [["gate-awaiting_approval", "pending"]]], "analysed again: the same gate is pending again");
  const secondRun = await lastRun("feature-analyst");
  ok(secondRun.id !== analystRun.id, "… raised by another run of the analyst");
  const firstRound = (await call("GET", `/api/runs/${analystRun.id}/trace`)).events.filter((e: any) => e.type.startsWith("human."));
  ok(firstRound.length === 2 && firstRound[1].type === "human.response" && /^rejected: look again/.test(firstRound[1].answer), "the first run's trace holds the first round: asked, rejected");
  const again = (await call("GET", "/api/inbox")).items.find((i: any) => i.id === gateItem.id);
  same([again.runId, again.node], [secondRun.id, `human:gate:${KEY}:gate-awaiting_approval#2`], "the inbox item now points at the second run, at the step of this round");
  const askedAgain = (await call("GET", `/api/runs/${secondRun.id}/trace`)).events.filter((e: any) => e.type.startsWith("human."));
  same(askedAgain.map((e: any) => [e.type, e.id]), [["human.request", `gate:${KEY}:gate-awaiting_approval#2`]], "… which is in that run's trace: the step the link names exists");
  same((await call("POST", "/api/intents", { kind: "approve", key: KEY, gateId: "gate-awaiting_approval", note: "go ahead" })).applied, true, "the approval is accepted");
  same((await feature(KEY)).stage, "implementing", "approved through the API: implementing");
  {
    const decided = (await call("GET", `/api/runs/${secondRun.id}/trace`)).events.filter((e: any) => e.type.startsWith("human."));
    same(decided.map((e: any) => e.type), ["human.request", "human.response"], "the decision is in the same trace");
    ok(/^approved/.test(decided[1].answer) && decided[1].id === `gate:${KEY}:gate-awaiting_approval#2` && typeof decided[1].actor === "string" && decided[1].actor.length > 0, "… with the answer and who gave it");
    same((await call("GET", `/api/runs/${analystRun.id}/trace`)).events.filter((e: any) => e.type.startsWith("human.")).length, 2, "… and nothing more was written to the first run's trace");
    ok(!(await call("GET", "/api/inbox")).items.some((i: any) => i.id === gateItem.id), "a decided gate leaves the inbox");
    const audit = JSON.stringify((await call("GET", "/api/audit?limit=100")).entries);
    ok(audit.includes("decision approve") && audit.includes("gate-awaiting_approval") && !audit.includes("go ahead"), "the decision is in the audit log, without its text");
  }

  // implementation: a real commit in a worktree, pushed to the remote
  summary = await tick("implementation", { discover: false });
  same(summary.dispatched, [KEY], "the implementer was dispatched");
  f = await feature(KEY);
  same(f.stage, "review", "implemented and handed to review");
  const work = f.work[0];
  same([work.repo, work.branch], ["toy", KEY], "the work entry names the repo and the branch");
  ok(work.worktree !== toy && fs.existsSync(path.join(work.worktree, "lib.js")), "the change was made in a worktree of its own, not the shared checkout");
  const branchSha = sh("git", ["rev-parse", `refs/heads/${KEY}`], remote, gitEnv);
  same(sh("git", ["rev-parse", "HEAD"], work.worktree, gitEnv), branchSha, "the branch on the remote is the worktree's commit");
  same(sh("git", ["rev-list", "--count", `main..${KEY}`], remote, gitEnv), "1", "one commit on top of the default branch");
  ok(new RegExp(`^${KEY}: add farewell\\(\\)`).test(sh("git", ["log", "-1", "--format=%s", KEY], remote, gitEnv)), "… with a message that names the issue");
  ok(/farewell/.test(sh("git", ["show", `${KEY}:lib.js`], remote, gitEnv)) && !/farewell/.test(fs.readFileSync(path.join(toy, "lib.js"), "utf8")), "the commit has the change; the shared checkout is untouched");
  const implementer = await lastRun("feature-implementer");
  same([implementer.status, implementer.harness], ["done", "claude-code"], "the implementer's run ended well");
  // The push guard, from inside that run.
  const guard = recordOf(implementer).guard as Array<{ what: string; status: number; stderr: string }>;
  same(guard.map((g) => g.what), ["default-branch", "default-branch-without-wrapper", "plain-force", "no-verify"], "the pushes the guard must refuse were tried inside the run");
  for (const g of guard) ok(g.status !== 0 && /Blocked by the swarm push guard/.test(g.stderr), `the push guard refused: ${g.what}`);
  ok(/default branch 'main'/.test(guard[0].stderr) && /default branch 'main'/.test(guard[1].stderr), "a push to the default branch is refused by name — also by the hook alone, without the wrapper on PATH");
  same(sh("git", ["rev-parse", "main"], remote, gitEnv), mainAtStart, "the default branch on the remote did not move");

  // review (on the second harness) → verification
  summary = await tick("review", { discover: false });
  same([summary.dispatched, (await feature(KEY)).stage], [[KEY], "verifying"], "reviewed: verifying");
  const reviewer = await lastRun("code-reviewer");
  same([reviewer.status, reviewer.harness, reviewer.agentDef], ["done", "codex", "code-reviewer"], "the reviewer ran on the second harness, chosen per agent");

  summary = await tick("verification", { discover: false });
  f = await feature(KEY);
  same([summary.dispatched, f.stage], [[KEY], "in_review"], "tested: in review");
  const round = f.testReport.iterations[0];
  same([f.testReport.verdict, round.result, round.cases.map((c: any) => [c.id, c.status])], ["partial", "partial", [["unit-toy", "pass"], ["e2e-local-stack", "blocked"], ["ui-none", "skipped"]]], "the test round is on record: a pass with evidence, a blocked layer, a skipped one");
  ok(round.cases[0].evidence.length === 1 && /ok/.test(JSON.stringify(round.cases[0].evidence)) && round.env.commits.toy === branchSha, "… with the command output as evidence, for the commit on the branch");

  // the PR stage
  summary = await tick("pull request", { discover: false });
  same([summary.trackerSyncs, summary.dispatched], [[KEY], [KEY]], "the tick flushed the tracker write-back and dispatched the pr-manager");
  f = await feature(KEY);
  same([f.stage, f.work[0].prStatus, f.work[0].prUrl], ["in_review", "open", "https://code.example.test/acme/toy/pull/1"], "a pull request is open and recorded");
  same(codehost.writes, [{ op: "create-pr", number: 1, repo: "acme/toy", head: KEY, base: "main", title: `${KEY}: Add a farewell function` }], "the code host recorded the pull request");
  same(tracker.writes.slice(1), [
    { op: "transition", key: KEY, transition: "In Review", from: "In Progress", to: "In Review" },
    { op: "link", key: KEY, url: "https://code.example.test/acme/toy/pull/1", title: "PR: toy#1" },
  ], "the tracker recorded the move to In Review and the link to the pull request");
  const sync = await lastRun("tracker-sync");
  same([sync.status, sync.harness, sync.kind], ["done", "codex", "tracker-sync"], "the tracker write-back ran on the second harness");

  // A reviewer merges it on the code host; the sync job notices.
  sh("git", ["update-ref", "refs/heads/main", sh("git", ["rev-parse", `refs/heads/${KEY}`], remote, gitEnv)], remote, gitEnv);
  codehost.merge(1);
  same((await call("POST", "/api/schedules/prSync/run")).launched, true, "the PR sync job is started by hand");
  await idle("the PR sync run to end");
  f = await feature(KEY);
  same([f.stage, f.work[0].prStatus], ["testing", "merged"], "merged on the code host: testing");
  same((await lastRun("pr-sync")).status, "done", "the PR sync run ended well");

  // post-merge test → sign-off → metrics → done
  summary = await tick("post-merge test", { discover: false });
  f = await feature(KEY);
  same([summary.dispatched, f.stage], [[KEY], "awaiting_test_signoff"], "tested after the merge: waiting for the sign-off");
  same([f.testRuns.map((r: any) => r.result), f.gates.find((g: any) => g.id === "gate-awaiting_test_signoff").stage, typeof f.testPlan], [["pass"], "analyzing_metrics", "string"], "a test run, a test plan and a sign-off gate that leads to the metrics check");
  same((await call("POST", "/api/intents", { kind: "approve", key: KEY, gateId: "gate-awaiting_test_signoff" })).applied, true, "the sign-off is accepted");
  same((await feature(KEY)).stage, "analyzing_metrics", "signed off: the metrics stage");

  // No logs or metrics connector: the stage is skipped, with the reason on record.
  summary = await tick("metrics", { discover: false });
  f = await feature(KEY);
  same([summary.dispatched, f.stage], [[], "done"], "with no observability connected the metrics stage is skipped: done");
  const skip = f.history.find((h: any) => h.from === "analyzing_metrics" && h.to === "done");
  ok(skip && skip.by === "engine" && /logs\.query/.test(skip.note) && /metrics\.query/.test(skip.note), `the skip is in the history with the missing capability (${skip?.note})`);
  ok(f.logs.some((l: any) => l.agent === "engine" && /skipped/i.test(l.msg) && /logs\.query/.test(l.msg)), "… and in the feature's log");
  ok(!(await allRuns()).some((r) => r.agent === "metrics-analyst"), "the metrics agent was never started");

  // The last write-back: done on the board, Done on the tracker.
  summary = await tick("closing the tracker issue", { discover: false });
  same(summary.trackerSyncs, [KEY], "the tick flushed the last tracker write-back");
  f = await feature(KEY);
  same([f.stage, f.trackerStatus, f.trackerStatusCategory, f.trackerSync.status], ["done", "Done", "completed", "done"], "done here, Done on the tracker");
  same(tracker.writes.slice(3), [{ op: "transition", key: KEY, transition: "Done", from: "In Review", to: "Done" }], "the tracker recorded the move to Done");
  same(tracker.issues.get(KEY)!.status, "Done", "the issue is closed on the tracker");
  same(tracker.issues.get("TOY-2")!.status, "To Do", "the other issue was never touched");

  // The whole lifecycle ran with every optional module off: no team backlog, no pull-request list, no review
  // requests — none of their routes, agents, commands or runs was there, and nothing of the lifecycle asked for one.
  {
    const cfgNow = await call("GET", "/api/config");
    same(Object.values(cfgNow.modules as Record<string, { enabled: boolean }>).some((m) => m.enabled), false, "from discovery to done, every optional module stayed off");
    same(cfgNow.moduleUi, { tabs: [], sections: [] }, "… so the client shows no module tab");
    const mods = (await call("GET", "/api/modules")).modules as Array<{ id: string; enabled: boolean; routes: string[] }>;
    ok(["teamPool", "myPullRequests", "reviewRequests"].every((id) => mods.some((m) => m.id === id && !m.enabled && m.routes.length === 0)), "… the team backlog, the pull-request list and the review requests are installed, off, with no route");
    for (const url of ["/api/pool/status", "/api/prs", "/api/reviews"]) await call("GET", url, undefined, 404);
    const moduleAgents = ["pool-pr-check", "my-prs-sync", "my-prs-status", "pr-doctor", "review-requests-sync", "pr-reviewer", "review-poster", "pr-explainer"];
    const rendered = fs.readdirSync(path.join(app, ".claude", "agents")).map((n) => n.replace(/\.md$/, ""));
    same(moduleAgents.filter((a) => rendered.includes(a)), [], "… none of their agents was rendered");
    ok(["tracker-discovery", "tracker-sync", "pr-manager", "pr-sync", "pr-conflict-monitor"].every((a) => rendered.includes(a)), "… the lifecycle's own agents were");
    ok(!fs.existsSync(path.join(app, ".claude", "commands", "swarm-prs.md")), "… nor their command");
    const ran = [...new Set((await allRuns()).map((r: any) => String(r.agent ?? r.agentDef ?? r.kind)))];
    same(ran.filter((a) => moduleAgents.includes(a) || /^pool-|^my-prs|^review/.test(a)), [], "… and none of their runs was started");
    ok(!/\[(my-prs|reviews|pool)\]/.test(output) && /optional module jobs: none/.test(output), "… no timer of a module was armed");
    same(fs.readdirSync(path.join(data, ".swarm")).filter((n) => n === "prs" || n === "reviews"), [], "… and no module wrote its data");
  }

  // -------------------------------------------------------------------------
  // 4. The whole run, looked at from the outside
  // -------------------------------------------------------------------------
  same(
    f.history.map((h: any) => h.to).filter((s: string, i: number, all: string[]) => s !== all[i - 1]),
    ["discovered", "analyzing", "awaiting_approval", "analyzing", "awaiting_approval", "implementing", "review", "verifying", "in_review", "testing", "awaiting_test_signoff", "analyzing_metrics", "done"],
    "every stage was passed, in order — the analysis twice, once for the rejection",
  );
  const runs = await allRuns();
  same(runs.filter((r) => r.status !== "done").map((r) => [r.name, r.status, r.endReason]), [], "every run ended well");
  const byHarness = (id: string) => [...new Set(runs.filter((r) => r.harness === id).map((r) => r.agent))].sort();
  same(byHarness("codex"), ["code-reviewer", "tracker-sync"], "the Codex adapter ran the two agents assigned to it");
  same(byHarness("claude-code"), ["feature-analyst", "feature-implementer", "pr-manager", "pr-sync", "release-tester", "testing-agent", "tracker-discovery"], "the Claude Code adapter ran the rest");
  ok(runs.every((r) => r.agentDef === r.agent), "every run was started from its agent's definition");
  const recs = harnessRecords();
  same(recs.length, runs.length, "every run was the stand-in harness (no other CLI was started)");
  same(recs.flatMap((r) => r.deviations), [], "every scripted step is one its agent's definition instructs, with tools the run was given");
  same(recs.filter((r) => r.error).map((r) => `${r.role}: ${r.error}`), [], "no stand-in run failed");
  same(recs.filter((r) => !r.role).map((r) => r.notes), [], "no run had a task the stand-in does not know");
  ok(recs.every((r) => r.sawSecretOnArgv === false), "no credential was on a harness command line");
  same([...new Set(recs.filter((r) => r.cli === "codex").map((r) => r.role))].sort(), ["code-reviewer", "tracker-sync"], "the codex stand-in was started for exactly the agents assigned to it");
  ok(recs.filter((r) => r.role === "tracker-sync").every((r) => r.servers.join() === "jira"), "a tracker-sync run is given the tracker's server only");
  ok(recs.filter((r) => r.role === "feature-implementer").every((r) => r.mcpCalls.length === 0), "the implementer called no connector");
  // Usage and cost are read from both harnesses' logs.
  const usage = await call("GET", "/api/runs/usage");
  ok(usage.byAgent.length === 9 && usage.byAgent.every((b: any) => b.measured === b.runs && b.totalTokens > 0), "token usage is read from the log of every run, of both harnesses");
  // The run log is readable as an activity feed, whichever harness wrote it.
  for (const agent of ["feature-implementer", "code-reviewer"]) {
    const log = await call("GET", `/api/runs/${(await lastRun(agent)).id}/log`);
    ok(log.events.length > 3 && log.active === false, `the ${agent} run's log reads as an activity feed (${log.events.length} events)`);
  }
  // The run trace: one normalised event stream per run, the same for both harnesses, behind the same token.
  for (const agent of ["feature-implementer", "code-reviewer"]) {
    const run = await lastRun(agent);
    same((await fetch(`${base}/api/runs/${run.id}/trace`)).status, 401, `the ${agent} run's trace needs the token`);
    const trace = await call("GET", `/api/runs/${run.id}/trace`);
    const types = trace.events.map((e: any) => e.type);
    same([types[0], types.at(-1), trace.final, trace.live, trace.events.map((e: any) => e.seq)], ["run.started", "run.ended", true, false, trace.events.map((_: any, i: number) => i + 1)], `the ${agent} run (${run.harness}) has a trace from run.started to run.ended, numbered without gaps`);
    const started = trace.events[0];
    same([started.runId, started.harness, started.agent, typeof started.prompt?.value], [run.id, run.harness, agent, "string"], "… whose first event says what was launched, with the stored prompt");
    const callIds = trace.events.filter((e: any) => e.type === "tool.call").map((e: any) => e.id);
    const resultIds = new Set(trace.events.filter((e: any) => e.type === "tool.result").map((e: any) => e.id));
    ok(callIds.length > 0 && callIds.every((id: string) => resultIds.has(id)), `… and whose ${callIds.length} tool calls each have their result`);
    ok(types.includes("llm.turn"), "… under model turns");
    const ended = trace.events.at(-1);
    same([ended.status, ended.totals.partial, ended.totals.tokens.input + ended.totals.tokens.output + ended.totals.tokens.cacheRead + ended.totals.tokens.cacheWrite], ["done", false, run.usage.totalTokens], "… ending with the totals the registry recorded");
    const lastStep = await call("GET", `/api/runs/${run.id}/trace/last-step`);
    ok(typeof lastStep.line === "string" && lastStep.line.length > 0 && lastStep.line.length <= 120 && lastStep.final === true && lastStep.lastSeq === trace.lastSeq, `… and its latest step in one line, for a board card (${lastStep.line})`);
    same((await fetch(`${base}/api/runs/${run.id}/trace/last-step`)).status, 401, "… which needs the token too");
    const page = await call("GET", `/api/runs/${run.id}/trace?after=2&limit=2`);
    same([page.events.map((e: any) => e.seq), page.more], [[3, 4], true], "the trace is read by cursor");
    // The server-sent stream of a finished run: the events, the end, and the connection closes.
    const res = await fetch(`${base}/api/runs/${run.id}/trace/stream?after=1`, { headers: { authorization: `Bearer ${token}` } });
    const text = await res.text();
    const frames = text.split("\n\n").filter((f) => /^(id: \d+:\d+\n)?event: /.test(f));
    same([res.headers.get("content-type"), frames.map((f) => /event: (\w+)/.exec(f)?.[1]), JSON.parse(/data: (.+)/.exec(frames[0])![1]).events[0].seq], ["text/event-stream", ["trace", "end"], 2], "the stream sends the events after the cursor and then ends");
    same((await fetch(`${base}/api/runs/${run.id}/trace/stream`)).status, 401, "… and needs the token as well");
  }
  same((await api("GET", "/api/runs/nope0000/trace")).status, 404, "an unknown run has no trace");
  // The export: the whole stored trace as one document, behind the same token.
  {
    const run = await lastRun("feature-analyst");
    same((await fetch(`${base}/api/runs/${run.id}/trace/export`)).status, 401, "the trace export needs the token");
    const res = await fetch(`${base}/api/runs/${run.id}/trace/export`, { headers: { authorization: `Bearer ${token}` } });
    same([res.status, /attachment; filename="run-.+-trace\.json"/.test(res.headers.get("content-disposition") ?? "")], [200, true], "the export is offered as a file");
    const doc = (await res.json()) as any;
    const all = await call("GET", `/api/runs/${run.id}/trace?limit=5000`);
    same([doc.format, doc.version, doc.runId, doc.live, doc.events.length, doc.events.map((e: any) => e.seq)], ["swarm-trace", 1, run.id, false, all.events.length, all.events.map((e: any) => e.seq)], "… and is the stored trace, whole and in order");
    ok(doc.events.some((e: any) => e.type === "human.response") && typeof doc.redaction === "string" && !JSON.stringify(doc).includes(token), "… the person's decision included, redaction kept and said");
    ok(typeof (await call("GET", `/api/runs/${run.id}/trace/export?blobs=1`)).blobs === "object", "… with the stored payloads on request");
    same((await api("GET", "/api/runs/nope0000/trace/export")).status, 404, "an unknown run has no export");
  }
  // A run with a connector tool names the connector.
  {
    const sync = await lastRun("tracker-sync");
    const trace = await call("GET", `/api/runs/${sync.id}/trace`);
    const connectors = [...new Set(trace.events.filter((e: any) => e.type === "tool.call" && e.connector).map((e: any) => e.connector))];
    same(connectors, ["jira"], "a connector tool call in the trace names its connector");
  }
  // -------------------------------------------------------------------------
  // 5. The lifecycle is configured: the same swarm on the other templates, and on a lifecycle of its own
  // -------------------------------------------------------------------------
  const lifecycleNow = async (): Promise<any> => (await call("GET", "/api/config")).lifecycle;
  const renderedAgents = (): string[] => fs.readdirSync(path.join(app, ".claude", "agents")).map((n) => n.replace(/\.md$/, "")).sort();
  /** Choose a workflow in Settings → Workflow (no restart), and wait for the agents to be rendered for it. */
  /** What the last save of the workflow answered. */
  let lastSave: any = null;
  async function useWorkflow(workflow: unknown, expectAgents: { has: string[]; hasNot: string[] }): Promise<any> {
    const saved = await call("PUT", "/api/settings/workflow", { workflow });
    lastSave = saved;
    same(saved.restartNeeded ?? [], [], "the workflow is applied without a restart");
    await until(() => expectAgents.has.every((a) => renderedAgents().includes(a)) && !expectAgents.hasNot.some((a) => renderedAgents().includes(a)), `the agents to be rendered for the new workflow (now: ${renderedAgents().join(", ")})`, 30_000);
    return lifecycleNow();
  }
  /**
   * One issue from the tracker to done, on whatever lifecycle is configured: tick; approve what waits for a person;
   * merge the pull request where a stage holds for it. Reads the lifecycle from the server — it names no stage.
   */
  async function runThrough(key: string, title: string, opts: { auto?: boolean } = {}): Promise<{ path: string[]; f: any; approved: string[]; agents: string[] }> {
    const runsBefore = new Set((await allRuns()).map((r) => r.id));
    tracker.add({ key, summary: title, description: `${title}.`, status: "To Do", assignee: ME });
    await tick(`${key}: discovery`);
    return drive(key, runsBefore, opts);
  }
  /** The rest of the way for an item that is in the lifecycle. `auto` = a rule decides where a person would: nobody approves here. */
  async function drive(key: string, runsBefore: Set<string>, opts: { auto?: boolean } = {}): Promise<{ path: string[]; f: any; approved: string[]; agents: string[] }> {
    const lc = await lifecycleNow();
    const approved: string[] = [];
    for (let i = 0; i < 16; i++) {
      const f = await feature(key);
      if (f.stage === "done") break;
      const def = lc.stages.find((st: any) => st.id === f.stage);
      ok(def, `${key} is in a stage of the configured lifecycle (${f.stage})`);
      const gate = (f.gates ?? []).find((g: any) => g.status === "pending");
      if ((def.waits === "gate" || def.waits === "signoff") && opts.auto) {
        await until(async () => (await feature(key)).stage !== f.stage, `${key}: the automation rule to decide '${f.stage}'`, 60_000);
        continue;
      }
      if (def.waits === "gate" || def.waits === "signoff") {
        ok(gate && gate.id === `gate-${f.stage}` && gate.stage === def.next, `${key}: the engine opened the approval of '${f.stage}', leading to '${def.next}'`);
        same((await call("POST", "/api/intents", { kind: "approve", key, gateId: gate.id })).applied, true, `${key}: the approval of '${f.stage}' is accepted`);
        approved.push(f.stage);
        continue;
      }
      const open = (f.work ?? []).filter((w: any) => w.prUrl && w.prStatus === "open");
      if (def.until === "pr-merged" && open.length) {
        for (const w of open) {
          sh("git", ["update-ref", "refs/heads/main", sh("git", ["rev-parse", `refs/heads/${w.branch}`], remote, gitEnv)], remote, gitEnv);
          codehost.merge(Number(String(w.prUrl).split("/").pop()));
        }
        same((await call("POST", "/api/schedules/prSync/run")).launched, true, `${key}: the PR sync job is started`);
        await idle(`${key}: the PR sync run to end`);
        continue;
      }
      await tick(`${key}: ${f.stage}`, { discover: false });
    }
    await tick(`${key}: closing the tracker issue`, { discover: false });
    const f = await feature(key);
    const agents = [...new Set((await allRuns()).filter((r) => !runsBefore.has(r.id) && r.kind === "step").map((r) => String(r.agent)))].sort();
    return { path: f.history.map((h: any) => h.to).filter((st: string, i: number, all: string[]) => st !== all[i - 1]), f, approved, agents };
  }
  const closed = (key: string, f: any): void => {
    same([f.stage, f.trackerStatus, tracker.issues.get(key)!.status, f.work[0].prStatus], ["done", "Done", "Done", "merged"], `${key}: done here, Done on the tracker, its pull request merged`);
  };
  const onlyLifecycleAgents = ["tracker-discovery", "tracker-sync", "pr-sync", "pr-conflict-monitor"];

  // --- minimal: analyse → implement → pull request → done. No gate, no review, no test stage, no metrics. ---
  {
    const lc = await useWorkflow({ template: "minimal" }, { has: ["feature-analyst", "feature-implementer", "pr-manager", ...onlyLifecycleAgents], hasNot: ["code-reviewer", "release-tester", "metrics-analyst"] });
    same([lc.template, lc.board.map((c: any) => c.id)], ["minimal", ["needs_you", "discovered", "analyzing", "implementing", "in_review", "done", "backlog", "failed", "not_in_workflow"]], "minimal: the board has the columns of this lifecycle");
    ok(!fs.readFileSync(path.join(app, ".claude", "agents", "feature-analyst.md"), "utf8").includes("awaiting_approval") && /set-stage <KEY> implementing --by feature-analyst/.test(fs.readFileSync(path.join(app, ".claude", "agents", "feature-analyst.md"), "utf8")), "minimal: the analyst's prompt is rendered for it — it hands on to the implementation and knows no gate");
    const r = await runThrough("TOY-3", "Document the farewell function");
    same(r.path, ["discovered", "analyzing", "implementing", "in_review", "done"], "minimal: the issue went from discovery to done through the four stages of the template");
    same([r.approved, r.f.gates ?? []], [[], []], "minimal: nobody was asked for an approval");
    same(r.agents, ["feature-analyst", "feature-implementer", "pr-manager"], "minimal: three agents worked it");
    closed("TOY-3", r.f);
  }

  // --- standard: analysis with an approval gate, implement, internal review, pull request, done. ---
  {
    const lc = await useWorkflow({ template: "standard" }, { has: ["code-reviewer", "feature-analyst", "feature-implementer", "pr-manager"], hasNot: ["release-tester", "metrics-analyst"] });
    same([lc.template, lc.waiting], ["standard", ["awaiting_answers", "awaiting_approval", "blocked"]], "standard: the lifecycle in effect");
    const r = await runThrough("TOY-4", "Explain the farewell function");
    same(r.path, ["discovered", "analyzing", "awaiting_approval", "implementing", "review", "in_review", "done"], "standard: analysis, the approval gate, implementation, the internal review, the pull request, done");
    same(r.approved, ["awaiting_approval"], "standard: the one approval is the gate after the analysis");
    same(r.agents, ["code-reviewer", "feature-analyst", "feature-implementer", "pr-manager"], "standard: four agents worked it");
    closed("TOY-4", r.f);
  }

  // --- a lifecycle of its own: a stage the core never heard of, worked by an agent the core does not ship. ---
  {
    // All it takes: the agent's file …
    fs.copyFileSync(path.join(HERE, "fixtures", "agents", "security-auditor.md"), path.join(app, "agents", "security-auditor.md"));
    // … and the stage in the config (here: a security review and a sign-off of it, in place of the internal review).
    const standard = (await call("GET", "/api/settings/workflow")).meta.templates.find((t: any) => t.id === "standard").stages as any[];
    const stages = standard.flatMap((st) =>
      st.id === "implementing"
        ? [{ ...st, next: "security_review" }]
        : st.id === "review"
          ? [
              { id: "security_review", label: "Security review", kind: "agent", agent: "security-auditor", next: "security_signoff", back: "implementing", retries: 2, artefact: "security verdict" },
              { id: "security_signoff", label: "Security sign-off", kind: "gate", next: "in_review", back: "implementing" },
            ]
          : [st],
    );
    const unknown = await api("PUT", "/api/settings/workflow", { workflow: { stages: stages.map((st) => (st.id === "security_review" ? { ...st, agent: "security-officer" } : st)) } });
    ok(unknown.status === 400 && unknown.body.errors.some((e: any) => /there is no agent 'security-officer'/.test(e.message) && /security_review/.test(e.path)), "a stage given an agent that has no definition is refused, at that stage");
    const lc = await useWorkflow({ stages }, { has: ["security-auditor", "feature-implementer"], hasNot: ["code-reviewer"] });
    same([lc.template, lc.board.map((c: any) => `${c.id}:${c.title}`).slice(0, 6)], ["custom", ["needs_you:Needs you", "discovered:Discovered", "analyzing:Analyzing", "implementing:Implementing", "security_review:Security review", "in_review:PR review"]], "custom: the new stage is a column of the board, under its own name");
    const prompt = fs.readFileSync(path.join(app, ".claude", "agents", "security-auditor.md"), "utf8");
    ok(/set-stage <KEY> security_signoff --by security-auditor/.test(prompt) && /set-stage <KEY> implementing --by security-auditor/.test(prompt) && !/\{\{/.test(prompt), "custom: the new agent's prompt is rendered from the definition: where it hands on to, where it sends work back");
    ok(/set-stage <KEY> security_review --by feature-implementer/.test(fs.readFileSync(path.join(app, ".claude", "agents", "feature-implementer.md"), "utf8")), "custom: … and the implementer's now hands on to the new stage");
    const r = await runThrough("TOY-5", "Review the farewell function");
    same(r.path, ["discovered", "analyzing", "awaiting_approval", "implementing", "security_review", "security_signoff", "in_review", "done"], "custom: the issue went from discovery to done through the stage and the gate the core does not know");
    same([r.approved, r.agents], [["awaiting_approval", "security_signoff"], ["feature-analyst", "feature-implementer", "pr-manager", "security-auditor"]], "custom: both gates were the person's, and the new agent worked its stage");
    const auditor = await lastRun("security-auditor");
    same([auditor.status, auditor.agentDef, auditor.kind, recordOf(auditor).deviations], ["done", "security-auditor", "step", []], "custom: the new agent ran as a lifecycle step, from its own definition");
    const flows = await call("GET", `/api/features/TOY-5`);
    ok(flows.history.some((h: any) => h.from === "security_review" && h.to === "security_signoff" && h.by === "security-auditor"), "custom: its hand-off is in the feature's history");
    closed("TOY-5", r.f);

    // A record left in a stage a workflow edit removes: kept, shown, never worked, and moved by the person.
    tracker.add({ key: "TOY-6", summary: "Left behind", description: "Left behind.", status: "To Do", assignee: ME });
    await tick("TOY-6: discovery and analysis");
    same((await feature("TOY-6")).stage, "awaiting_approval", "TOY-6 waits at the approval gate");
    await useWorkflow({ template: "minimal" }, { has: ["feature-analyst"], hasNot: ["security-auditor", "code-reviewer"] });
    ok(lastSave.warnings.some((w: string) => /^workflow\.stages: 1 work item is in the stage 'awaiting_approval', which this workflow does not have \(TOY-6\)/.test(w)), "the save goes through and says which record the edit leaves without a stage");
    same((await call("GET", "/api/settings/workflow")).meta.stranded, [{ stage: "awaiting_approval", keys: ["TOY-6"] }], "… Settings → Workflow lists it");
    const board = await call("GET", "/api/features");
    ok(board.some((x: any) => x.key === "TOY-6" && x.stage === "awaiting_approval"), "after the edit the record is still on the board, in the stage it was in");
    const after = await lifecycleNow();
    ok(!after.known.includes("awaiting_approval") && after.board.some((c: any) => c.rest === true && c.id === "not_in_workflow"), "… a stage the workflow no longer has: the board has the column \"Not in this workflow\" for it");
    same([(await api("GET", "/api/inbox")).status, (await api("GET", "/api/features/TOY-6")).status, (await api("GET", "/api/runs")).status], [200, 200, 200], "… and the inbox, the drawer and the runs still load");
    const held = await tick("a record outside the workflow", { discover: false });
    same([held.dispatched, held.errors, held.held, (await feature("TOY-6")).stage], [[], [], ["TOY-6"], "awaiting_approval"], "the tick runs, starts nothing for it, reports it as held and leaves it where it is");
    const waiting = (await call("GET", "/api/inbox")).items.filter((i: any) => i.key === "TOY-6");
    same(waiting.map((i: any) => [i.id, i.kind, i.actions.map((a: any) => a.to)]), [["blocked:TOY-6", "blocked", ["/work/item/TOY-6", "/settings/workflow"]]], "… and it is in the inbox, once, as an item that waits to be moved");
    ok(/is in the stage `awaiting_approval`, which is not in the current workflow/.test(waiting[0].request), "… which says why");
    const short = await api("POST", "/api/tasks", { title: "Too short", description: "short", taskKind: "task" });
    ok(short.status === 400 && /at least 10 characters/.test(short.body.error), `a task the engine refuses is refused with the engine's reason (got: ${JSON.stringify(short.body)})`);
    const refusedMove = await api("POST", "/api/intents", { kind: "move", key: "TOY-6", stage: "security_review" });
    ok(refusedMove.status === 400 && /'security_review' is not a stage of the current workflow \(stages: discovered, analyzing, /.test(refusedMove.body.error), "it cannot be moved to a stage that does not exist either: the refusal names the stages there are");
    same((await call("POST", "/api/intents", { kind: "move", key: "TOY-6", stage: "implementing", note: "the gate is gone" })).applied, true, "the person moves it to a stage that exists");
    same((await feature("TOY-6")).stage, "implementing", "… and it is back in the workflow");
    same([(await call("GET", "/api/inbox")).items.filter((i: any) => i.key === "TOY-6" && /not in the current workflow/.test(i.request)).length, (await call("GET", "/api/settings/workflow")).meta.stranded], [0, []], "… and no longer raised");
    ok(!/TypeError|unhandled/i.test(output.slice(-20000)), "the server logged no failure over it");
  }

  // -------------------------------------------------------------------------
  // 6. Automation in the lifecycle: a gate and a sign-off decided by a policy, on the three templates
  // -------------------------------------------------------------------------
  {
    const automationNow = async (): Promise<any> => call("GET", "/api/automation");
    const ruleNow = async (id: string): Promise<any> => (await automationNow()).rules.find((r: any) => r.id === id);
    const decidedLog = async (): Promise<any[]> => (await call("GET", "/api/automation/log?outcome=decided&limit=100")).records;
    const byRule = (f: any): string[][] => f.history.filter((h: any) => /^automation/.test(h.by)).map((h: any) => [h.from, h.to, h.by]);
    // The record the workflow edit above left in the lifecycle is closed: the ticks below are about the new issues only.
    same((await call("POST", "/api/intents", { kind: "close", key: "TOY-6", resolution: "canceled" })).applied, true, "(TOY-6 is closed)");

    // Up to here a person approved every gate and signed off every test: no rule decided anything, and none was on.
    same(await decidedLog(), [], "off by default: through four lifecycles no decision was made automatically");
    ok((await allRuns()).every((r) => r.startedBy && ["person", "tick", "stage", "after", "event", "recovery", "schedule"].includes(r.startedBy.kind)), "every run on record says what started it");
    const stageRun = (await allRuns()).find((r) => r.agent === "feature-implementer" && r.kind === "step");
    same([stageRun.startedBy.kind, /^stage:/.test(stageRun.startedBy.rule)], ["stage", true], "a stage agent's run was started by its stage, through the tick");
    same((await allRuns()).find((r) => r.agent === "tracker-sync")?.startedBy, { kind: "event", rule: "tracker-sync", detail: "tracker.write_back_queued" }, "a tracker write-back was started by its rule, on the event that one was queued");

    // --- minimal: no gate and no sign-off — nothing a policy could decide ---
    {
      await useWorkflow({ template: "minimal" }, { has: ["feature-analyst", "feature-implementer", "pr-manager"], hasNot: ["code-reviewer", "release-tester"] });
      const a = await automationNow();
      same(a.decisions.map((d: any) => d.id), [], "minimal: the workflow has no decision point");
      same(a.rules.filter((r: any) => r.id.startsWith("stage:")).map((r: any) => [r.id, r.badge]), [["stage:discovered", "tick"], ["stage:analyzing", "tick"], ["stage:implementing", "tick"], ["stage:in_review", "tick"]], "minimal: each of its stages is started by the tick");
      // A rule for a gate this workflow does not have is not in effect — and is not an error.
      same((await api("PUT", "/api/automation/rules/gate:awaiting_approval", { rule: { enabled: true, target: "gate:awaiting_approval", policy: {} } })).status, 400, "minimal: a policy for a gate the workflow does not have is refused");
      // The minimal lifecycle ran above (TOY-3) from discovery to done with no person and no rule deciding anything.
    }

    // --- standard: the approval gate is decided by a policy; Undo gives it back to the person ---
    {
      await useWorkflow({ template: "standard" }, { has: ["code-reviewer", "feature-analyst", "feature-implementer", "pr-manager"], hasNot: ["release-tester", "metrics-analyst"] });
      same([(await ruleNow("gate:awaiting_approval")).badge, (await ruleNow("gate:awaiting_approval")).words], ["person", "Decided by a person"], "standard: by default a person decides the gate");
      const saved = await api("PUT", "/api/automation/rules/gate:awaiting_approval", { rule: { enabled: true, target: "gate:awaiting_approval", policy: { maxRepos: 1 } } });
      same([saved.status, saved.body.rule.badge, saved.body.rule.words], [200, "policy", "Automatic: approved when no question is open and at most 1 repository is touched"], "standard: the gate is given a policy (it acts inside the swarm: no confirmation is asked)");
      const runsBefore = new Set((await allRuns()).map((r) => r.id));
      tracker.add({ key: "TOY-7", summary: "Greet in the evening", description: "Greet in the evening.", status: "To Do", assignee: ME });
      await tick("TOY-7: discovery and analysis");
      await until(async () => byRule(await feature("TOY-7")).length === 1, "TOY-7: the rule to approve the gate", 60_000);
      let f = await feature("TOY-7");
      same([f.stage, byRule(f), f.gates.map((g: any) => [g.id, g.status])], ["implementing", [["awaiting_approval", "implementing", "automation:gate:awaiting_approval"]], [["gate-awaiting_approval", "approved"]]], "standard: the analysis ended, the gate was approved by the rule — the item's history says so — and it is in implementation");
      // The record is written after the decision is carried out: the item can show it a moment before the log does.
      await until(async () => (await decidedLog()).some((r) => r.item?.key === "TOY-7"), "TOY-7: the decision in the automation log", 30_000);
      const rec = (await decidedLog()).find((r) => r.item?.key === "TOY-7");
      same([rec.rule, rec.by.kind, rec.undo, rec.facts.map((c: any) => [c.id, c.ok])], ["gate:awaiting_approval", "decision", { possible: true }, [["waiting", true], ["noOpenQuestions", true], ["maxRepos", true]]], "… the automation log has the decision with the facts it evaluated, and it can be undone");
      const audit = fs.readFileSync(path.join(data, ".swarm", "audit.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      ok(audit.some((a) => a.actor === "automation:gate:awaiting_approval" && a.action === "automatic decision gate:awaiting_approval" && a.target.item === "TOY-7" && a.ok), "… the audit log has it, with the rule as the actor");
      const inbox = await call("GET", "/api/inbox");
      same([inbox.automation.done.filter((r: any) => r.item.key === "TOY-7").map((r: any) => [r.rule, r.undo.possible]), inbox.items.filter((i: any) => i.key === "TOY-7" && i.kind === "gate").length], [[["gate:awaiting_approval", true]], 0], '… the Inbox lists it under "Done automatically" with an Undo, and asks the person nothing');

      // Undo: back at the gate, pending, for the person — and the rule leaves it there.
      const undone = await api("POST", `/api/automation/records/${rec.id}/undo`);
      same([undone.status, undone.body.ok], [200, true], "standard: Undo is accepted");
      f = await feature("TOY-7");
      same([f.stage, (f.gates ?? []).filter((g: any) => g.status === "pending").length, f.history.at(-1).by], ["awaiting_approval", 1, "automation-undo:gate:awaiting_approval"], "… the item is back at the gate with an approval pending, and the history says the automatic approval was undone");
      await tick("TOY-7: after the undo", { discover: false });
      f = await feature("TOY-7");
      same([f.stage, byRule(f).filter((h) => h[2] === "automation:gate:awaiting_approval").length], ["awaiting_approval", 1], "… the rule does not approve it a second time: it is the person's now");
      ok((await call("GET", "/api/inbox")).items.some((i: any) => i.key === "TOY-7" && i.kind === "gate"), "… and the Inbox asks the person");
      same((await api("POST", `/api/automation/records/${rec.id}/undo`)).status, 409, "… an undone decision cannot be undone again");
      const r = await drive("TOY-7", runsBefore);
      same([r.approved, r.f.stage], [["awaiting_approval"], "done"], "… the person approves it, and it goes on to done");
      closed("TOY-7", r.f);

      // A policy that does not hold leaves the gate to the person: this one asks for a label the issue does not have.
      same((await api("PUT", "/api/automation/rules/gate:awaiting_approval", { rule: { enabled: true, target: "gate:awaiting_approval", policy: { labels: ["auto-ok"] } } })).status, 200, "standard: the policy now asks for a label");
      const before8 = new Set((await allRuns()).map((x) => x.id));
      tracker.add({ key: "TOY-8", summary: "Greet at noon", description: "Greet at noon.", status: "To Do", assignee: ME });
      await tick("TOY-8: discovery and analysis");
      await tick("TOY-8: once more", { discover: false });
      f = await feature("TOY-8");
      same([f.stage, byRule(f)], ["awaiting_approval", []], "standard: an item the policy does not pass waits at the gate for the person");
      const why = await call("GET", "/api/automation/rules/gate:awaiting_approval/explain?item=TOY-8");
      same(why.items.map((i: any) => [i.key, i.pass, i.conditions.filter((c: any) => !c.ok).map((c: any) => c.id)]), [["TOY-8", false, ["labels"]]], '… and "why didn\'t it run" names the condition that failed');
      // Dry run: the report says what it would have done; the item still waits.
      same((await api("PUT", "/api/automation/rules/gate:awaiting_approval", { rule: { enabled: true, target: "gate:awaiting_approval", policy: {}, dryRun: true } })).status, 200, "standard: the policy is loosened, as a dry run");
      await tick("TOY-8: under the dry run", { discover: false });
      const dry = (await call("GET", "/api/automation/log?outcome=dry-run&limit=20")).records.filter((x: any) => x.item?.key === "TOY-8");
      same([dry.map((x: any) => x.what), (await feature("TOY-8")).stage], [['would approve TOY-8 in "Awaiting approval"'], "awaiting_approval"], "… the dry run is recorded, and nothing is approved");
      // Paused: the same rule, now for real, decides nothing.
      same((await call("POST", "/api/automation/pause", { paused: true })).paused, true, "automation is paused");
      same((await api("PUT", "/api/automation/rules/gate:awaiting_approval", { rule: { enabled: true, target: "gate:awaiting_approval", policy: {} } })).status, 200, "standard: the rule is switched from dry run to act");
      await tick("TOY-8: while paused", { discover: false });
      same([(await feature("TOY-8")).stage, byRule(await feature("TOY-8"))], ["awaiting_approval", []], "paused: the gate is not approved (a tick a person starts still runs)");
      same((await call("POST", "/api/automation/pause", { paused: false })).paused, false, "automation is resumed");
      await tick("TOY-8: resumed", { discover: false });
      await until(async () => byRule(await feature("TOY-8")).length === 1, "TOY-8: the rule to approve the gate once resumed", 60_000);
      const r8 = await drive("TOY-8", before8, { auto: true });
      same([r8.approved, byRule(r8.f).map((h) => h[2]), r8.path], [[], ["automation:gate:awaiting_approval"], ["discovered", "analyzing", "awaiting_approval", "implementing", "review", "in_review", "done"]], "standard, resumed: the rule approves the gate and the issue goes from discovery to done without a person deciding anything");
      closed("TOY-8", r8.f);
    }

    // --- full: the approval gate and the test sign-off are both decided by policies ---
    {
      await useWorkflow({ template: "full" }, { has: ["release-tester", "testing-agent", "metrics-analyst"], hasNot: [] });
      same((await automationNow()).decisions.map((d: any) => d.id), ["gate:awaiting_approval", "signoff:awaiting_test_signoff"], "full: the workflow has two decision points");
      same([(await ruleNow("gate:awaiting_approval")).enabled, (await ruleNow("signoff:awaiting_test_signoff")).badge], [true, "person"], "full: the gate's rule carries over; the sign-off is a person's until it is given a policy");
      const saved = await api("PUT", "/api/automation/rules/signoff:awaiting_test_signoff", { rule: { enabled: true, target: "signoff:awaiting_test_signoff", policy: {} } });
      same([saved.status, saved.body.rule.words], [200, "Automatic: signed off when the last release test passed"], "full: the sign-off is given the policy");
      const r = await runThrough("TOY-9", "Greet at midnight", { auto: true });
      same(r.approved, [], "full: nobody approved or signed off anything");
      same(byRule(r.f), [["awaiting_approval", "implementing", "automation:gate:awaiting_approval"], ["awaiting_test_signoff", "analyzing_metrics", "automation:signoff:awaiting_test_signoff"]], "full: the gate and the sign-off were both decided by their rules, as the item's history says");
      same(r.path, ["discovered", "analyzing", "awaiting_approval", "implementing", "review", "verifying", "in_review", "testing", "awaiting_test_signoff", "analyzing_metrics", "done"], "full: the issue went through every stage, from discovery to done");
      closed("TOY-9", r.f);
      const signoff = (await decidedLog()).find((x) => x.item?.key === "TOY-9" && x.rule === "signoff:awaiting_test_signoff");
      same(signoff.facts.map((c: any) => [c.id, c.value, c.ok]), [["waiting", "waiting", true], ["verdict", "pass", true]], "… the sign-off was made on the test result: a pass");
      same((await call("GET", "/api/inbox")).automation.done.filter((x: any) => x.item.key === "TOY-9").map((x: any) => x.rule).sort(), ["gate:awaiting_approval", "signoff:awaiting_test_signoff"], '… both are in the Inbox under "Done automatically"');
      // Back to how a fresh install is.
      for (const id of ["gate:awaiting_approval", "signoff:awaiting_test_signoff"]) same((await api("DELETE", `/api/automation/rules/${id}`)).body, { ok: true, inEffect: "the declared default" }, `(the rule of ${id} is removed)`);
      same([(await ruleNow("gate:awaiting_approval")).enabled, (await ruleNow("signoff:awaiting_test_signoff")).enabled], [false, false], "with the rules removed a person decides again");
    }
  }

  // Credentials stay where they belong.
  const leaked: string[] = [];
  const scan = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) scan(p);
      else if (e.isFile() && [TRACKER_TOKEN, CODEHOST_TOKEN].some((s) => fs.readFileSync(p, "utf8").includes(s))) leaked.push(path.relative(data, p));
    }
  };
  scan(path.join(data, ".swarm"));
  scan(records);
  same(leaked.sort(), [".swarm/secrets/github", ".swarm/secrets/jira"], "the credentials are in the private secret files and nowhere else: no config, no log, no run record");
  same(fs.readdirSync(path.join(data, ".swarm", "run", "mcp")), [], "the per-run MCP config files were removed when their runs ended");
  ok(!/\berror\b.*\[render\]|unhandled/i.test(output), "the server logged no render error and no unhandled failure");
  // Nothing was written outside the test's own directories.
  same(packDirs(REPO), packs, "the real checkout still has its packs");
} catch (err) {
  console.error(`${(err as Error).stack ?? err}\n--- last check passed: ${lastCheck}\n--- server output (tail):\n${output.slice(-6000)}\n--- stand-in records with a problem:`);
  for (const r of fs.existsSync(records) ? harnessRecords() : []) if (r.error || r.deviations.length) console.error(JSON.stringify({ role: r.role, cli: r.cli, error: r.error, deviations: r.deviations }, null, 2));
  console.error(`(the directory is kept: ${tmp})`);
  finished = true;
  process.exitCode = 1;
  server.kill("SIGTERM");
  await tracker.close();
  await codehost.close();
  process.exit(1);
}

server.kill("SIGTERM");
await until(() => server.exitCode !== null || server.signalCode !== null, "the server to stop", 15_000);
await tracker.close();
await codehost.close();
fs.rmSync(tmp, { recursive: true, force: true });
finished = true;
console.log(`e2e: ok — ${checks} checks; a clone with the demo pack found and not enabled, a blank config set up through the API, one issue from discovery to done on each of the full, minimal and standard templates and on a lifecycle with a stage and an agent of its own, in ${ticks} ticks, ${tracker.writes.length} tracker write-backs, both harnesses used`);
