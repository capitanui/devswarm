/**
 * The missing-capability policy on every path that starts an agent
 * (review round):
 *
 *   1. `capabilityGate`: capabilities that do not apply to the work at hand
 *      are not required (the tracker's, for a feature with no tracker issue);
 *      a definition that does not parse never runs;
 *   2. an invalid source: reported by `findAgent`, never rendered to a file,
 *      and its tier never maps to "no model";
 *   3. `RunRegistry.launch` — the one place every run goes through — refuses
 *      a run the policy does not allow: jobs, steps, recoveries alike;
 *   4. the engine CLI: `next` and `gate` record the reason on the feature
 *      (`hold`, one log line per reason) and clear it; a local task is
 *      analysed without a tracker;
 *   5. the server: the Trigger button and a new local task ask the engine
 *      (`gate`) before they start a step, and say why nothing started;
 *   6. Agent Settings: launch overrides and version history under an agent's
 *      earlier id.
 *
 * A stub `claude` is first on PATH: the real CLI is never started. The server
 * of part 5 runs from a copy of the checkout, on a free port that is never
 * 7717 or 5173, with a throwaway data directory. Run: npm test.
 */
import assert from "node:assert/strict";
import { dataDir } from "./data-dir.ts";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { capabilityGate, findAgent, parseAgentDefinition, trackerCapability } from "../engine/agents.ts";
import { DEFAULT_CONFIG, loadConfig, type ConnectorConfig, type SwarmConfig } from "../engine/config.ts";
import { renderAll, renderClaudeAgentFile } from "../engine/render.ts";
import { inTracker } from "../engine/state.ts";
import { registerAgentSettings } from "../ui/server/agent-settings.ts";
import { claudeCodeAdapter } from "../ui/server/harness/claude-code.ts";
import { RunRegistry, launchRefusal, type RunRecord } from "../ui/server/runs.ts";

/** An earlier id of an agent that was renamed (engine/migrations/agent-aliases.ts). */
const OLD_ID = "task-linear-creator";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "launch-gate-test-"));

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

const connector = (capabilities: Record<string, string[]>): ConnectorConfig =>
  ({ kind: "tracker", provider: "stub", enabled: true, mcp: { transport: "stdio", command: "true" }, capabilities }) as ConnectorConfig;
const agentSource = (id: string, extra: string): string => `---\nid: ${id}\ndescription: Test agent ${id}.\n${extra}\n---\n\nYou are ${id}.\n`;

// Stub CLIs: record how they were started and play back a finished log.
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
    'fs.writeFileSync(path.join(e.STUB_OUT, e.SWARM_RUN_ID + ".json"), JSON.stringify({ argv: process.argv.slice(2) }));',
    'process.stdout.write(fs.readFileSync(path.join(e.STUB_FIXTURES, "done.log")));',
  ].join("\n"),
);
for (const cli of ["claude", "codex"]) fs.writeFileSync(path.join(stubBin, cli), `#!/bin/sh\nexec "${process.execPath}" "${path.join(stubBin, "stub.cjs")}" "$@"\n`, { mode: 0o755 });
/** What the stub was started with, per run: the agent it was given and its prompt. */
const stubRuns = (): Array<{ agent: string | undefined; prompt: string }> =>
  fs.readdirSync(stubOut).map((f) => {
    const { argv } = JSON.parse(fs.readFileSync(path.join(stubOut, f), "utf8")) as { argv: string[] };
    return { agent: argv.includes("--agent") ? argv[argv.indexOf("--agent") + 1] : undefined, prompt: argv[argv.indexOf("-p") + 1] ?? "" };
  });
const stubEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: [stubBin, process.env.PATH].join(path.delimiter), STUB_OUT: stubOut, STUB_FIXTURES: path.join(HERE, "fixtures"), ...extra };
  delete env.SWARM_RUN_ID;
  return env;
};

async function main(): Promise<void> {
  // --- 1. the gate ------------------------------------------------------------
  {
    const blank = { connectors: {} };
    const { def } = parseAgentDefinition(agentSource("needs", "tier: fast\ncapabilities:\n  required: tracker.issue.get, codehost.pr.read|codehost.pr.search\nonMissing: block"), "");
    const all = capabilityGate(def, blank);
    same([all.action, (all as any).missing], ["block", ["tracker.issue.get", "codehost.pr.read|codehost.pr.search"]], "everything required is missing");
    const local = capabilityGate(def, blank, [], { exempt: trackerCapability });
    same([local.action, (local as any).missing], ["block", ["codehost.pr.read|codehost.pr.search"]], "an exempt capability is not required; the others still are");
    const onlyTracker = parseAgentDefinition(agentSource("needs", "tier: fast\ncapabilities:\n  required: tracker.issue.get\nonMissing: block"), "").def;
    same(capabilityGate(onlyTracker, blank, [], { exempt: trackerCapability }), { action: "run" }, "with only exempt requirements the agent runs");
    same(capabilityGate(onlyTracker, blank).action, "block", "… and without the exemption it does not");

    same(inTracker({ key: "A-1", source: "assigned" }), true, "an assigned issue is in the tracker");
    same(inTracker({ key: "LOCAL-3", source: "local" }), false, "a local task is not");
    same(inTracker({ key: "OLD-1", legacyKey: "OLD-1", source: "assigned" }), false, "a legacy record without an issue is not");
    same(inTracker({ key: "A-2", legacyKey: "LOCAL-1", source: "assigned", issueUrl: "https://x/A-2" }), true, "a local task that got its issue is");

    const broken = parseAgentDefinition(agentSource("broken", "tier: sonnet"), path.join("x", "agents", "broken.md"));
    ok(broken.problems.some((p) => /"tier" must be one of/.test(p)) && broken.def.problems?.length, "a model name where a tier belongs is a problem, carried on the definition");
    const gate = capabilityGate(broken.def, { connectors: { t: connector({ "tracker.issue.get": ["get"] }) } });
    same(gate.action, "block", "an invalid definition never runs, whatever is connected and whatever its policy");
    ok(gate.action === "block" && /agents\/broken\.md is not a valid definition \(frontmatter: "tier" must be one of/.test(gate.reason), "… and the reason names the file and the problem");
    same(capabilityGate({ ...broken.def, onMissing: "degrade" }, blank).action, "block", "… `degrade` does not let it through either");
  }

  // --- 2. an invalid source ------------------------------------------------------
  const checkout = path.join(tmp, "checkout");
  {
    write(path.join(checkout, "agents", "needs-tracker.md"), agentSource("needs-tracker", "tier: fast\njob: test\nabilities: shell\ncapabilities:\n  required: tracker.issue.get\nonMissing: block"));
    write(path.join(checkout, "agents", "needs-tracker-skip.md"), agentSource("needs-tracker-skip", "tier: fast\njob: test\ncapabilities:\n  required: tracker.issue.get\nonMissing: skip-stage"));
    write(path.join(checkout, "agents", "soft.md"), agentSource("soft", "tier: fast\njob: test\ncapabilities:\n  required: tracker.issue.get\nonMissing: degrade"));
    write(path.join(checkout, "agents", "free.md"), agentSource("free", "tier: fast\njob: test\nabilities: shell"));
    write(path.join(checkout, "agents", "broken.md"), agentSource("broken", "tier: sonnet\njob: test"));
    const cfg: SwarmConfig = { ...DEFAULT_CONFIG };
    const def = findAgent(checkout, cfg, "broken");
    ok(def && def.problems?.length, "findAgent returns an invalid source with its problems");
    same(findAgent(checkout, cfg, "free")?.problems, undefined, "… and a valid one without");
    const file = renderClaudeAgentFile(def!, { root: checkout, config: cfg });
    ok(typeof file.model === "string" && file.model.length > 0 && !/undefined/.test(file.content), "an unknown tier never renders as `model: undefined`");
    ok(file.problems.some((p) => /"tier" must be one of/.test(p)), "… and the file carries the source's problems");
    const out = path.join(tmp, "render-out");
    write(path.join(out, ".claude", "agents", "broken.md"), "---\nname: broken\n# Generated from agents/broken.md (version 0). Do not edit.\n---\nold\n");
    const r = renderAll({ root: checkout, config: cfg, outDir: out, harness: "claude-code" });
    ok(r.problems.some((p) => /agents\/broken\.md: frontmatter: "tier"/.test(p)), "renderAll reports the invalid source");
    same(fs.existsSync(path.join(out, ".claude", "agents", "broken.md")), false, "… writes no file for it, and removes the one rendered from an earlier version");
    same(fs.existsSync(path.join(out, ".claude", "agents", "free.md")), true, "… while the valid ones are written");
  }

  // --- 3. RunRegistry.launch ----------------------------------------------------
  {
    const root = path.join(tmp, "registry");
    const swarmDir = path.join(root, ".swarm");
    const setConfig = (connectors: Record<string, ConnectorConfig>) => write(path.join(swarmDir, "config.json"), JSON.stringify({ version: 6, connectors }));
    setConfig({});
    const registry = new RunRegistry(swarmDir, checkout, stubEnv({ ...dataDir(root) }));
    const refusals: string[] = [];
    registry.onRefused((agent, reason, o) => void refusals.push(`${o.name}: ${agent}: ${reason}`));
    const job = (agent: string, name = agent) => ({ name, kind: "job" as const, label: "Test", agent, prompt: `run ${agent}` });
    const launchAndWait = (o: Parameters<RunRegistry["launch"]>[0]): Promise<RunRecord | null> =>
      new Promise((resolve) => {
        const run = registry.launch({ ...o, onExit: (r) => resolve(r) });
        if (!run) resolve(null);
      });

    same(registry.launch(job("needs-tracker")), null, "a job whose agent requires a capability nothing provides is not started");
    same(registry.launch(job("needs-tracker")), null, "… nor on a second attempt");
    same(refusals, ["needs-tracker: needs-tracker: blocked: needs-tracker cannot run — connect tracker.issue.get in Settings (Connectors)"], "the refusal is reported once, with what to connect");
    same(registry.lastRefusal("needs-tracker"), "blocked: needs-tracker cannot run — connect tracker.issue.get in Settings (Connectors)", "… and kept for whoever asks");
    same(registry.launch(job("needs-tracker-skip")), null, "a `skip-stage` agent is not started either");
    same(registry.launch(job("broken")), null, "an invalid definition is not started");
    ok(/agents\/broken\.md is not a valid definition/.test(registry.lastRefusal("broken") ?? ""), "… and the reason says so");
    same(registry.all().length, 0, "a refused launch records no run");
    same(fs.existsSync(path.join(checkout, ".claude", "agents", "broken.md")), false, "… and writes no agent file");

    same((await launchAndWait(job("soft")))?.status, "done", "a `degrade` agent runs without the capability");
    same((await launchAndWait(job("free")))?.status, "done", "an agent that requires nothing runs");
    same((await launchAndWait(job("no-such-agent")))?.status, "done", "an agent without a canonical definition is not judged");

    // A step for a feature that has no tracker issue does not need the tracker.
    write(path.join(swarmDir, "features", "LOCAL-1.json"), JSON.stringify({ key: "LOCAL-1", source: "local", stage: "analyzing" }));
    write(path.join(swarmDir, "features", "T-1.json"), JSON.stringify({ key: "T-1", source: "assigned", stage: "analyzing" }));
    const step = (key: string) => ({ ...job("needs-tracker", `step:${key}`), kind: "step" as const, target: { type: "feature" as const, key } });
    same(launchRefusal(swarmDir, checkout, "needs-tracker", { type: "feature", key: "LOCAL-1" }), null, "the tracker is not required for a local task");
    ok(launchRefusal(swarmDir, checkout, "needs-tracker", { type: "feature", key: "T-1" }), "… and is for a tracker issue");
    ok(launchRefusal(swarmDir, checkout, "needs-tracker", { type: "feature", key: "../../etc/passwd" }), "… a key that is no file name is judged as a tracker issue");
    same(registry.launch(step("T-1")), null, "the step of a tracker issue is refused");
    same((await launchAndWait(step("LOCAL-1")))?.status, "done", "the step of a local task runs");

    setConfig({ t: connector({ "tracker.issue.get": ["get_issue"] }) });
    same((await launchAndWait(job("needs-tracker")))?.status, "done", "once the capability is connected the agent runs");
    same(registry.lastRefusal("needs-tracker"), undefined, "… and the refusal is forgotten");
    same(
      stubRuns().map((r) => r.agent).sort(),
      ["free", "needs-tracker", "needs-tracker", "soft", undefined].sort(),
      "the CLI was started for exactly the runs that were allowed",
    );
    ok(!claudeCodeAdapter.launchPolicy({ swarmDir, repoDir: checkout }, { agent: "broken" }).args.includes("undefined"), "the launch policy of an invalid definition names no undefined model");
    for (const f of fs.readdirSync(stubOut)) fs.rmSync(path.join(stubOut, f));

    // An agent of an optional module: the module's routes and timers are fixed at boot, the config is not. Switched
    // off without a restart, its agent has no definition in use — and must be refused, not run as "no definition".
    write(path.join(checkout, "agents", "pr-doctor.md"), agentSource("pr-doctor", "tier: fast\njob: test\ncapabilities:\n  required: tracker.issue.get\nonMissing: block"));
    const setModule = (enabled: boolean, connectors: Record<string, ConnectorConfig> = {}) => write(path.join(swarmDir, "config.json"), JSON.stringify({ version: 6, connectors, modules: { myPullRequests: { enabled } } }));
    setModule(true);
    same(registry.launch(job("pr-doctor")), null, "module on, nothing connected: its agent is blocked by the capability policy");
    ok(/connect tracker\.issue\.get/.test(registry.lastRefusal("pr-doctor") ?? ""), "… for the missing capability");
    setModule(false);
    same(findAgent(checkout, loadConfig({ root }), "pr-doctor"), null, "module switched off: the agent has no definition in use");
    same(registry.launch(job("pr-doctor")), null, "… and is refused, not started without a definition");
    ok(/belongs to the module 'myPullRequests' \(My pull requests\), which is switched off — set modules\.myPullRequests\.enabled/.test(registry.lastRefusal("pr-doctor") ?? ""), "… the reason names the module and its switch");
    same(registry.launch({ ...job("pr-doctor", "pr-doctor-X1"), agent: undefined }), null, "… also when the agent is inferred from the run's name");
    setModule(false, { t: connector({ "tracker.issue.get": ["get_issue"] }) });
    same(registry.launch(job("pr-doctor")), null, "… and whatever is connected");
    ok(/which is switched off/.test(launchRefusal(swarmDir, checkout, "pr-doctor") ?? ""), "launchRefusal says the same");
    same(stubRuns().length, 0, "the CLI was not started for an agent of a module that is off");
    setModule(true, { t: connector({ "tracker.issue.get": ["get_issue"] }) });
    same((await launchAndWait(job("pr-doctor")))?.status, "done", "module on again and the capability connected: it runs");
    same(stubRuns().map((r) => r.agent), ["pr-doctor"], "… with its definition");
    for (const f of fs.readdirSync(stubOut)) fs.rmSync(path.join(stubOut, f));
  }

  // --- 4. the engine CLI: hold, gate, local tasks -----------------------------------
  {
    const swarm = path.join(tmp, "engine-swarm");
    write(path.join(swarm, ".swarm", "config.json"), JSON.stringify({ version: 6 }));
    const engine = (args: string[], input = "") => {
      const r = spawnSync("npx", ["tsx", "engine/cli.ts", ...args], { cwd: REPO, env: { ...process.env, ...dataDir(swarm) }, input, encoding: "utf8" });
      assert.equal(r.status, 0, `engine ${args.join(" ")}: ${r.stderr}`);
      return JSON.parse(r.stdout);
    };
    engine(["reconcile"], JSON.stringify([{ key: "HH-1", title: "HH-1", source: "assigned" }]));
    const local = engine(["create-task"], JSON.stringify({ title: "A local task", description: "Something regressed.", taskKind: "task" })) as { key: string };
    const holdLogs = (f: any): number => f.logs.filter((l: any) => /connect tracker\.issue\.get in Settings/.test(l.msg)).length;

    const next = engine(["next"]) as Array<{ key: string; nextAgent: string | null; reason: string; missing?: string[] }>;
    const row = (key: string) => next.find((r) => r.key === key)!;
    same([row("HH-1").nextAgent, row("HH-1").missing], [null, ["tracker.issue.get"]], "next: a tracker issue is not analysed without a tracker");
    same(row(local.key).nextAgent, "feature-analyst", "next: a local task is — there is no issue to fetch");
    let held = engine(["feature", "HH-1"]);
    same([held.hold.agent, held.hold.missing, held.hold.reason], ["feature-analyst", ["tracker.issue.get"], row("HH-1").reason], "the blocked feature carries the reason (`hold`)");
    same(holdLogs(held), 1, "… and a log line saying what to connect");
    same(engine(["feature", local.key]).hold, undefined, "a feature that can run carries none");

    const gate = engine(["gate", "HH-1"]);
    same([gate.key, gate.nextAgent, gate.missing], ["HH-1", null, ["tracker.issue.get"]], "gate: the same decision for one feature");
    same(engine(["gate", local.key]).nextAgent, "feature-analyst", "gate: the local task may start");
    engine(["next"]);
    held = engine(["feature", "HH-1"]);
    same(holdLogs(held), 1, "the reason is logged once, not on every `next` or `gate`");
    const failed = spawnSync("npx", ["tsx", "engine/cli.ts", "gate", "NOPE-1"], { cwd: REPO, env: { ...process.env, ...dataDir(swarm) }, encoding: "utf8" });
    ok(failed.status !== 0 && /feature not found/.test(failed.stderr), "gate: an unknown key fails");

    write(
      path.join(swarm, ".swarm", "config.json"),
      JSON.stringify({ version: 6, connectors: { t: { kind: "tracker", provider: "stub", enabled: true, mcp: { transport: "stdio", command: "true" }, capabilities: { "tracker.issue.get": ["get_issue"] } } } }),
    );
    same((engine(["next"]) as any[]).find((r) => r.key === "HH-1").nextAgent, "feature-analyst", "once the tracker is connected the feature is dispatched");
    held = engine(["feature", "HH-1"]);
    same(held.hold, undefined, "… and the hold is cleared");
    ok(held.logs.some((l: any) => /feature-analyst can run again/.test(l.msg)), "… with a log line");
  }

  // --- 5. the server: Trigger and new local tasks ------------------------------------
  {
    // A copy of the checkout: the server renders agent files into its checkout, and this one must not touch the real one.
    const copy = path.join(tmp, "server-checkout");
    for (const dir of ["engine", "agents", "commands", "packs", "scripts"]) fs.cpSync(path.join(REPO, dir), path.join(copy, dir), { recursive: true });
    fs.cpSync(path.join(REPO, "ui", "server"), path.join(copy, "ui", "server"), { recursive: true, filter: (src) => path.basename(src) !== "node_modules" });
    // The server's Slack settings routes read slack/ (never a settings file someone left there).
    fs.cpSync(path.join(REPO, "slack"), path.join(copy, "slack"), { recursive: true, filter: (src) => path.basename(src) !== ".env" });
    for (const f of ["package.json", "tsconfig.json"]) fs.cpSync(path.join(REPO, f), path.join(copy, f));
    fs.symlinkSync(path.join(REPO, "node_modules"), path.join(copy, "node_modules"), "dir");
    fs.symlinkSync(path.join(REPO, "ui", "server", "node_modules"), path.join(copy, "ui", "server", "node_modules"), "dir");

    const root = path.join(tmp, "server-swarm");
    write(path.join(root, ".swarm", "config.json"), JSON.stringify({ version: 6 }));
    const freePort = (): Promise<number> =>
      new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once("error", reject);
        s.listen(0, "127.0.0.1", () => {
          const { port } = s.address() as net.AddressInfo;
          s.close(() => resolve(port));
        });
      });
    let port = await freePort();
    while (port === 7717 || port === 5173) port = await freePort();
    const env = stubEnv({ ...dataDir(root), PORT: String(port), HOST: "127.0.0.1" });
    delete env.SWARM_API;
    const engine = (args: string[], input = "") => {
      const r = spawnSync("npx", ["tsx", "engine/cli.ts", ...args], { cwd: copy, env, input, encoding: "utf8" });
      assert.equal(r.status, 0, `engine ${args.join(" ")}: ${r.stderr}`);
      return JSON.parse(r.stdout);
    };
    engine(["reconcile"], JSON.stringify([{ key: "SS-1", title: "SS-1", source: "assigned" }]));

    let output = "";
    const server: ChildProcess = spawn(path.join(REPO, "node_modules", ".bin", "tsx"), ["ui/server/index.ts"], { cwd: copy, env, stdio: ["ignore", "pipe", "pipe"] });
    server.stdout!.on("data", (d) => (output += d));
    server.stderr!.on("data", (d) => (output += d));
    try {
      const tokenPath = path.join(root, ".swarm", "server-token");
      const base = `http://127.0.0.1:${port}`;
      let token = "";
      await until(async () => {
        if (server.exitCode !== null) throw new Error(`the server exited:\n${output.slice(-2000)}`);
        if (!token) {
          const f = fs.readdirSync(path.join(root, ".swarm")).find((n) => /token/.test(n) && !n.endsWith(".tmp"));
          if (!f) return false;
          token = fs.readFileSync(path.join(root, ".swarm", f), "utf8").trim();
        }
        try {
          return (await fetch(`${base}/api/features`, { headers: { authorization: `Bearer ${token}` } })).ok;
        } catch {
          return false;
        }
      }, `the server on port ${port} (token ${tokenPath})`, 60_000);
      const post = async (url: string, body: unknown) => {
        const res = await fetch(`${base}${url}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: res.status, body: (await res.json()) as any };
      };

      const trigger = await post("/api/intents", { kind: "trigger", key: "SS-1" });
      same([trigger.status, trigger.body.launched], [200, false], "Trigger: the analyst of a tracker issue is not started without a tracker");
      ok(/connect tracker\.issue\.get in Settings \(Connectors\)/.test(trigger.body.reason ?? ""), "… and the answer says what to connect");
      const held = engine(["feature", "SS-1"]);
      ok(held.hold && /connect tracker\.issue\.get/.test(held.hold.reason), "… the feature carries the reason");
      ok(held.logs.some((l: any) => /connect tracker\.issue\.get in Settings/.test(l.msg)), "… and so does its log");

      const task = await post("/api/tasks", { title: "Local", description: "A local task with nothing connected.", taskKind: "task" });
      same([task.status, task.body.analyzing], [200, true], "a new local task is analysed: it has no issue to fetch");
      await until(() => stubRuns().some((r) => r.agent === "feature-analyst"), "the analyst run of the local task");
      await sleep(500); // anything else the two requests started would have reached the stub by now
      const started = stubRuns();
      same(started.filter((r) => r.agent === "feature-analyst").length, 1, "exactly one analyst run was started");
      ok(started.every((r) => !r.prompt.includes("SS-1")), "no run was started for the held feature");
      ok(started.every((r) => r.agent !== "tracker-sync" && !/tracker-sync/.test(r.prompt)), "no tracker write-back was started with no tracker connected");
      ok(/not started — blocked: tracker-sync cannot run/.test(output), "… the server log says why");
      same(fs.existsSync(path.join(copy, ".claude", "agents", "feature-analyst.md")), true, "the server rendered the agent files into its own checkout");
    } finally {
      server.kill("SIGTERM");
      await until(() => server.exitCode !== null || server.signalCode !== null, "the server to stop", 10_000).catch(() => server.kill("SIGKILL"));
    }
    for (const f of fs.readdirSync(stubOut)) fs.rmSync(path.join(stubOut, f));
  }

  // --- 6. Agent Settings: an agent's earlier id ---------------------------------------
  {
    const root = path.join(tmp, "settings");
    const swarmDir = path.join(root, ".swarm");
    const repoDir = path.join(tmp, "settings-checkout");
    for (const dir of ["agents", "commands", "packs"]) fs.cpSync(path.join(REPO, dir), path.join(repoDir, dir), { recursive: true });
    write(path.join(swarmDir, "config.json"), JSON.stringify({ version: 6, runs: { budgetsUsd: { [OLD_ID]: 3 }, effort: { [OLD_ID]: "low" } } }));
    // A version saved before the rename.
    write(path.join(swarmDir, "agent-versions", OLD_ID, "abcdef123456.md"), "old content\n");
    write(path.join(swarmDir, "agent-versions", OLD_ID, "index.json"), JSON.stringify([{ version: "abcdef123456", savedAt: "2026-01-01T00:00:00.000Z", source: "saved", note: "before the rename" }]));

    const routes = new Map<string, (req: any, reply: any) => Promise<any>>();
    const fake = Object.fromEntries(["get", "put", "post", "patch"].map((m) => [m, (url: string, h: any) => void routes.set(`${m} ${url}`, h)]));
    await registerAgentSettings(fake as any, { swarmDir, repoDir, runs: () => [], log: () => {} } as any);
    const call = async (route: string, params: Record<string, string>, body?: unknown) => {
      let code = 200;
      const res = await routes.get(route)!({ params, body }, { code: (c: number) => void (code = c) });
      return { code, res };
    };
    const runsOf = () => loadConfig({ root }).runs ?? {};

    const detail = await call("get /api/agent-settings/:name", { name: OLD_ID });
    same([detail.code, detail.res.name], [200, "task-tracker-creator"], "the earlier id opens the agent");
    ok(detail.res.versions.some((v: any) => v.version === "abcdef123456"), "versions saved under the earlier id are in its history");
    const old = await call("get /api/agent-settings/:name/versions/:v", { name: "task-tracker-creator", v: "abcdef123456" });
    same([old.code, old.res.content], [200, "old content\n"], "… and can be read under the new id");

    const cleared = await call("patch /api/agent-settings/:name/launch", { name: "task-tracker-creator" }, { budgetUsd: null });
    same(cleared.code, 200, "clearing the budget under the new id");
    same(runsOf().budgetsUsd, undefined, "… removes the override that was set under the earlier id");
    const set = await call("patch /api/agent-settings/:name/launch", { name: OLD_ID }, { effort: "high" });
    same([set.code, runsOf().effort], [200, { "task-tracker-creator": "high" }], "an override set through the earlier id is stored under the canonical id, replacing the earlier one");
    same(set.res.policy.effort.value, "high", "… and is what the launch policy uses");
  }
}

// Runs are detached and unref'd: keep the event loop alive while the test waits for them.
const keepAlive = setInterval(() => {}, 1000);
main()
  .then(() => {
    clearInterval(keepAlive);
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`ok — ${checks} checks`);
  })
  .catch((err) => {
    console.error(err);
    console.error(`(sandbox kept at ${tmp})`);
    clearInterval(keepAlive);
    process.exit(1);
  });
