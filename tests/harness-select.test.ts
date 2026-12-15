/**
 * Harness selection, fallbacks and the engine-side limits.
 *
 *   1. `selectHarness`: the order (launch, config per agent, definition,
 *      default, then fallbacks), and what is skipped (not in this build, not
 *      installed, lacks what the agent needs);
 *   2. the RunRegistry with FAKE adapters: which harness a run is recorded
 *      with, a fallback run after a transient failure and after a CLI that
 *      cannot be started, none after a task failure, a stop or for a pinned
 *      launch (a resume never changes harness);
 *   3. the watchdog: the pure check, then a run stopped at its computed
 *      budget, one stopped inside a turn on the estimate, and one stopped at
 *      its wall-clock limit;
 *   4. the recovery sweeper's own code (ui/server/recovery.ts), driven with
 *      feature records and interrupted step runs: a resume stays on the
 *      harness that owns the session whatever the default is now, a fresh
 *      recovery run goes to the harness chosen for the agent and carries no
 *      session, and a run stopped at a limit is not recovered at all.
 *
 * The fake adapters start a small Node script ("stub process") instead of an
 * agent CLI: no harness is ever launched. They read and write logs in the
 * documented Codex event format (the Codex adapter's own readers), which is
 * what the budget watchdog computes cost from.
 *
 * Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { dataDir, useDataDir } from "./data-dir.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-select-test-"));
// The engine's state (features, config) and the registry below share this data directory: part 4 runs the recovery sweeper's code on both.
useDataDir(path.join(tmp, "data"));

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
async function until(cond: () => boolean, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const agentSource = (id: string, extra: string): string => `---\nid: ${id}\ndescription: Test agent ${id}.\ntier: fast\njob: test\n${extra}\n---\n\nYou are ${id}.\n`;

async function main(): Promise<void> {
  const harness = await import("../ui/server/harness/index.ts");
  const { selectHarness, harnessChain, missingForAgent, checkLimits, codexAdapter, claudeCodeAdapter, registerHarness } = harness;
  const { RunRegistry, chooseHarness } = await import("../ui/server/runs.ts");
  type RunRecord = import("../ui/server/runs.ts").RunRecord;
  type LaunchOptions = import("../ui/server/runs.ts").LaunchOptions;

  // --- 1. selection (pure) ---------------------------------------------------------
  {
    const caps = (subagents: boolean) => ({ ...codexAdapter.capabilities, subagents });
    const all = (o: Record<string, { available?: boolean; subagents?: boolean }>) => Object.entries(o).map(([id, v]) => ({ id, available: v.available !== false, capabilities: caps(!!v.subagents) }));
    const three = all({ a: {}, b: {}, c: { subagents: true } });
    const pick = (i: Partial<Parameters<typeof selectHarness>[0]>) => selectHarness({ agent: "x", config: { default: "a" }, harnesses: three, ...i });

    same([pick({}).harness, pick({}).fallbacks, pick({}).chain, pick({}).skipped], ["a", [], ["a"], []], "nothing set: the default harness, no fallback");
    same(pick({ config: { default: "a", fallbacks: ["b", "c"] } }).fallbacks, ["b", "c"], "config harness.fallbacks is the fallback order of every agent");
    same(pick({ definition: { harness: "b" } }).harness, "b", "an agent definition's harness wins over the default");
    same(pick({ definition: { harness: "b", fallbacks: ["c"] }, config: { default: "a", fallbacks: ["a"] } }).chain, ["b", "c"], "… and its fallbacks over the config's");
    same(pick({ definition: { harness: "b", fallbacks: ["c"] }, config: { default: "a", agents: { x: { harness: "c", fallbacks: ["a"] } } } }).chain, ["c", "a"], "config harness.agents.<agent> wins over the definition");
    same(pick({ definition: { harness: "b", fallbacks: ["c"] }, config: { default: "a", agents: { x: { harness: "c" } } } }).chain, ["c"], "… and an agent entry without fallbacks keeps the definition's (here: its own first choice, already taken)");
    same(pick({ definition: { harness: "b" }, config: { default: "a", agents: { other: { harness: "c" } } } }).harness, "b", "an entry for another agent does not apply");
    same(pick({ config: { default: "a", fallbacks: ["a", "b", "b"] } }).chain, ["a", "b"], "a harness appears once in the chain");
    same(harnessChain({ agent: "x", config: { default: "a", fallbacks: ["b"] }, pinned: "c" }), ["c"], "a launch that names its harness considers nothing else");

    const notInstalled = selectHarness({ agent: "x", config: { default: "a", fallbacks: ["b"] }, harnesses: all({ a: { available: false }, b: {} }) });
    same([notInstalled.harness, notInstalled.skipped], ["b", [{ harness: "a", reason: "its CLI is not installed" }]], "a harness that is not installed is skipped for the next one");
    const none = selectHarness({ agent: "x", config: { default: "a", fallbacks: ["b"] }, harnesses: all({ a: { available: false }, b: { available: false } }) });
    same([none.harness, none.notInstalled, none.refusal], [undefined, "a", undefined], "nothing installed: no refusal — the first of the chain is launched and fails visibly, as before");
    const unknown = selectHarness({ agent: "x", config: { default: "zz", fallbacks: ["b"] }, harnesses: three });
    same([unknown.harness, unknown.skipped], ["b", [{ harness: "zz", reason: "not a harness of this build" }]], "an id this build does not have is skipped");

    const sub = pick({ definition: { abilities: ["shell", "subagents"] }, config: { default: "a", fallbacks: ["b", "c"] } });
    same([sub.harness, sub.fallbacks], ["c", []], "an agent that needs native sub-agents runs on a harness that has them");
    same(sub.skipped.map((s) => s.harness + ": " + s.reason), ["a: no native sub-agents (the agent has the 'subagents' ability)", "b: no native sub-agents (the agent has the 'subagents' ability)"], "… and the others are skipped with the reason");
    const noSub = pick({ definition: { abilities: ["subagents"] }, config: { default: "a", fallbacks: ["b"] } });
    same(noSub.harness, undefined, "no harness in its chain has them");
    ok(/^blocked: x cannot run on any configured harness \(a: no native sub-agents.*b: no native sub-agents/.test(noSub.refusal ?? "") && /Harnesses in Settings/.test(noSub.refusal ?? ""), "… so the launch is refused, with what to change");
    same(pick({ definition: { abilities: ["shell", "edit", "worktree"] } }).harness, "a", "abilities every harness has need nothing");
    same(pick({ config: { default: "a", fallbacks: ["b", "c"] }, exclude: ["a"] }).harness, "b", "a harness already tried is not chosen again");
    same(pick({ config: { default: "a", fallbacks: ["b"] }, exclude: ["a", "b"] }).harness, undefined, "… and when all were tried there is none left");
    same([missingForAgent(["subagents"], caps(false)), missingForAgent(["subagents"], caps(true)), missingForAgent(undefined, caps(false))], ["no native sub-agents (the agent has the 'subagents' ability)", undefined, undefined], "missingForAgent");

    // The real adapters: Codex has no native sub-agents for this purpose, Claude Code has.
    same([codexAdapter.capabilities.subagents, claudeCodeAdapter.capabilities.subagents], [false, true], "sub-agents: Claude Code yes, Codex no");
    const real = [claudeCodeAdapter, codexAdapter].map((h) => ({ id: h.id, capabilities: h.capabilities, available: true }));
    same(selectHarness({ agent: "x", definition: { abilities: ["subagents"] }, config: { default: "codex", fallbacks: ["claude-code"] }, harnesses: real }).harness, "claude-code", "an agent with sub-agents stays on Claude Code even when Codex is the default");
    ok(/^blocked/.test(selectHarness({ agent: "x", definition: { abilities: ["subagents"] }, config: { default: "codex" }, harnesses: real }).refusal ?? ""), "… and is refused when only Codex is configured for it");
  }

  // --- 2. the registry with fake adapters ---------------------------------------------
  // The stub process: writes Codex-format events according to its mode, then exits or keeps going.
  const stub = path.join(tmp, "stub.cjs");
  write(
    stub,
    [
      'const fs = require("node:fs");',
      "const [mode, outFile, prompt] = process.argv.slice(2);",
      'const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'fs.writeFileSync(outFile, JSON.stringify({ mode, prompt, runId: process.env.SWARM_RUN_ID }));',
      'say({ type: "thread.started", thread_id: "thread-" + process.env.SWARM_RUN_ID });',
      'say({ type: "turn.started" });',
      'const usage = { input_tokens: 1000000, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };',
      'if (mode === "done") { say({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "ok" } }); say({ type: "turn.completed", usage }); }',
      'else if (mode === "transient") { say({ type: "turn.failed", error: { message: "rate limit reached, try again later (429)" } }); process.exitCode = 1; }',
      'else if (mode === "task-error") { say({ type: "turn.failed", error: { message: "the task cannot be done" } }); process.exitCode = 1; }',
      // Reports one turn of usage (1M input tokens) every 100 ms and never ends.
      'else if (mode === "spend") { setInterval(() => { say({ type: "turn.completed", usage }); say({ type: "turn.started" }); }, 100); }',
      'else if (mode === "hang") { setInterval(() => {}, 1000); }',
      // Cut off: a session and a turn that never ends, then the process is gone.
      'else if (mode === "cutoff") { /* nothing more */ }',
      // One turn that never completes (so no usage is ever reported), with a tool call of 400 000 characters of output every 50 ms.
      'else if (mode === "spend-in-turn") { let n = 0; setInterval(() => say({ type: "item.completed", item: { id: "i" + ++n, type: "command_execution", command: "cat big", aggregated_output: "x".repeat(400000), exit_code: 0, status: "completed" } }), 50); }',
    ].join("\n"),
  );
  const stubOut = path.join(tmp, "stub-out");
  fs.mkdirSync(stubOut, { recursive: true });

  /** Per fake harness: what its next run does, and whether it is "installed". */
  const behaviour: Record<string, { mode: string; installed: boolean; command?: string; resumable?: boolean }> = {};
  const started: Array<{ harness: string; prompt: string; resume?: string }> = [];
  function fake(id: string, capabilities: Partial<typeof codexAdapter.capabilities> = {}): void {
    behaviour[id] = { mode: "done", installed: true };
    registerHarness({
      ...codexAdapter,
      id,
      displayName: id,
      capabilities: { ...codexAdapter.capabilities, ...capabilities },
      detect: () => ({ available: behaviour[id].installed, path: behaviour[id].installed ? process.execPath : undefined }),
      canResume: () => !!behaviour[id].resumable,
      buildCommand: (_ctx, spec) => {
        started.push({ harness: id, prompt: spec.prompt, ...(spec.resumeSessionId ? { resume: spec.resumeSessionId } : {}) });
        return {
          command: behaviour[id].command ?? process.execPath,
          args: [stub, behaviour[id].mode, path.join(stubOut, `${id}-${started.length}.json`), spec.prompt],
          env: { ...spec.baseEnv },
          // Price of the fake model: 1 USD per million input tokens.
          logPreamble: JSON.stringify({ type: "swarm.run", harness: id, model: "fake-model", price: { input: 1, output: 1 } }),
        };
      },
    });
  }
  fake("fake-a");
  fake("fake-b");
  fake("fake-sub", { subagents: true });

  const checkout = path.join(tmp, "checkout");
  write(path.join(checkout, "agents", "plain.md"), agentSource("plain", "abilities: shell"));
  write(path.join(checkout, "agents", "pinned.md"), agentSource("pinned", "abilities: shell\nharness: fake-b\nfallbacks: fake-a"));
  write(path.join(checkout, "agents", "delegator.md"), agentSource("delegator", "abilities: shell, subagents"));
  const root = path.join(tmp, "data");
  const swarmDir = path.join(root, ".swarm");
  // Recovery is tried at once and whatever the disk has free: part 4 decides when.
  const setConfig = (harnessCfg: Record<string, unknown>, runs: Record<string, unknown> = {}) => write(path.join(swarmDir, "config.json"), JSON.stringify({ version: 6, harness: harnessCfg, runs, recovery: { minFreeDiskGb: 0 } }));
  setConfig({ default: "fake-a", fallbacks: ["fake-b"] });
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: path.join(tmp, "home"), ...dataDir(root) };
  const registry = new RunRegistry(swarmDir, checkout, env, { watchIntervalMs: 50 });
  const ended: RunRecord[] = [];
  registry.onRunEnd((r) => void ended.push(r));
  const job = (agent: string, extra: Partial<LaunchOptions> = {}): LaunchOptions => ({ name: `job-${agent}`, kind: "job", label: "Test", agent, prompt: `do the ${agent} thing`, ...extra });
  /** Launch and wait for the run that finally carries the task (the caller's onExit). */
  const launchAndWait = (o: LaunchOptions): Promise<{ first: RunRecord | null; last: RunRecord | null; exits: number }> =>
    new Promise((resolve, reject) => {
      let exits = 0;
      const timer = setTimeout(() => reject(new Error(`run '${o.name}' did not end`)), 20_000);
      const first = registry.launch({
        ...o,
        onExit: (last) => {
          exits++;
          // Give a (wrong) second onExit the chance to show up before resolving.
          setTimeout(() => (clearTimeout(timer), resolve({ first, last, exits })), 150);
        },
      });
      if (!first) (clearTimeout(timer), resolve({ first: null, last: null, exits: 0 }));
    });
  const reset = () => {
    for (const b of Object.values(behaviour)) Object.assign(b, { mode: "done", installed: true, command: undefined, resumable: false });
    started.length = 0;
    ended.length = 0;
  };

  {
    // The default harness, and a record that says which one ran it.
    const a = await launchAndWait(job("plain"));
    same([a.first?.harness, a.last?.id === a.first?.id, a.last?.status, a.exits], ["fake-a", true, "done", 1], "a run is recorded with the harness that executed it");
    same([a.first?.harnessSkipped, a.first?.fallbackOf, a.first?.supersededBy], [undefined, undefined, undefined], "… and nothing else when its first choice ran it to the end");
    same(a.last?.sessionId, `thread-${a.last?.id}`, "the session id the harness assigned is read from the log");
    same(chooseHarness(swarmDir, checkout, env, "plain").chain, ["fake-a", "fake-b"], "chooseHarness: the chain of the config");

    // The agent definition's own harness and fallbacks.
    reset();
    const p = await launchAndWait(job("pinned"));
    same([p.last?.harness, started.map((s) => s.harness)], ["fake-b", ["fake-b"]], "an agent that names its harness runs on it");

    // Config per agent wins over the definition.
    setConfig({ default: "fake-a", agents: { pinned: { harness: "fake-a" } } });
    reset();
    same((await launchAndWait(job("pinned"))).last?.harness, "fake-a", "config harness.agents.<agent>.harness wins over the definition");
    setConfig({ default: "fake-a", fallbacks: ["fake-b"] });

    // Not installed: the next one, and the record says what was passed over.
    reset();
    behaviour["fake-a"].installed = false;
    const n = await launchAndWait(job("plain"));
    same([n.last?.harness, n.last?.harnessSkipped, n.last?.fallbackOf], ["fake-b", ["fake-a: its CLI is not installed"], undefined], "a harness that is not installed is skipped at launch (no failed run first)");

    // Transient failure: a fresh, briefed run on the next harness.
    reset();
    behaviour["fake-a"].mode = "transient";
    const t = await launchAndWait(job("plain"));
    ok(t.first && t.last && t.first.id !== t.last.id, "a transient failure starts a second run");
    same([t.first!.harness, t.first!.status, t.first!.endReason, t.first!.supersededBy], ["fake-a", "interrupted", "rate limit reached, try again later (429)", t.last!.id], "the first run is interrupted and names the run that took over");
    same([t.last!.harness, t.last!.status, t.last!.fallbackOf, t.last!.resumedFrom, t.last!.resumed], ["fake-b", "done", t.first!.id, undefined, undefined], "the fallback runs on the next harness, as a fresh run — not a resume");
    ok(t.last!.sessionId !== t.first!.sessionId, "… with a session of its own");
    same(t.exits, 1, "the caller's onExit fires once, for the run that finally carried the task");
    same(ended.map((r) => r.id), [t.first!.id, t.last!.id], "… while run-end listeners hear about both runs");
    same(started.length, 2, "two processes were started");
    ok(started[1].prompt.startsWith("do the plain thing\n\nNOTE — this is a fresh run that takes the task over from run " + t.first!.id + ", which ran on another harness (fake-a) and ended early: rate limit reached"), "the fallback run is briefed: what it takes over and why");
    ok(/none of its context/.test(started[1].prompt) && /never discard uncommitted work/.test(started[1].prompt) && started[1].resume === undefined, "… told to check what was done, and given no session to resume");
    same(registry.latest("job-plain")?.id, t.last!.id, "the task's latest run is the fallback");

    // A caller that fixed the log's name (and reads the task's log there) finds the run that carried the task.
    reset();
    behaviour["fake-a"].mode = "transient";
    const named = await launchAndWait(job("plain", { logName: "fixed-name.log" }));
    same([named.first!.harness, named.last!.harness, named.last!.fallbackOf], ["fake-a", "fake-b", named.first!.id], "a launch with a fixed log name falls back like any other");
    same([path.basename(named.last!.logFile), path.basename(named.first!.logFile)], ["fixed-name.log", `fixed-name.${named.first!.id}.log`], "the fallback writes the log the caller named; the ended run's log moved aside under its id");
    ok(/"turn.completed"/.test(fs.readFileSync(named.last!.logFile, "utf8")) && !/rate limit/.test(fs.readFileSync(named.last!.logFile, "utf8")), "… so the named log is the one of the run that finished the task");
    ok(/rate limit reached/.test(fs.readFileSync(named.first!.logFile, "utf8")), "… and the first run's log is kept, still on its record");

    // Both fail transiently: the chain ends, nothing loops.
    reset();
    behaviour["fake-a"].mode = "transient";
    behaviour["fake-b"].mode = "transient";
    const both = await launchAndWait(job("plain"));
    same([both.last?.harness, both.last?.status, both.last?.supersededBy, started.map((s) => s.harness)], ["fake-b", "interrupted", undefined, ["fake-a", "fake-b"]], "when the fallback fails too the chain ends there: each harness is tried once");

    // A task failure is not a reason to change harness.
    reset();
    behaviour["fake-a"].mode = "task-error";
    const f = await launchAndWait(job("plain"));
    same([f.last?.id === f.first?.id, f.last?.status, f.last?.endReason, started.length], [true, "failed", "the task cannot be done", 1], "a task failure gets no fallback");

    // What the harness said as it failed is stored through the server's redactor: the record is shown as it is.
    registry.redactReasonsWith((text) => text.replaceAll("cannot be done", "[redacted]"));
    await new Promise((r) => setTimeout(r, 300)); // the registry saves a moment after a change
    same([registry.get(f.last!.id)?.endReason, (JSON.parse(fs.readFileSync(path.join(swarmDir, "runs.json"), "utf8")) as RunRecord[]).find((r) => r.id === f.last!.id)?.endReason], ["the task [redacted]", "the task [redacted]"], "a redactor given to the registry is applied to the end reasons already on record, and they are saved so");
    reset();
    behaviour["fake-a"].mode = "task-error";
    const f2 = await launchAndWait(job("plain"));
    same([f2.last?.status, f2.last?.endReason], ["failed", "the task [redacted]"], "… and to the reason of every run that ends from then on");
    registry.redactReasonsWith((text) => text);

    // A CLI that cannot be started (it was there when it was looked up).
    reset();
    behaviour["fake-a"].command = path.join(tmp, "no-such-cli");
    const m = await launchAndWait(job("plain"));
    same([m.first?.harness, m.first?.status, m.first?.supersededBy === m.last?.id, m.last?.harness, m.last?.status], ["fake-a", "failed", true, "fake-b", "done"], "a CLI that cannot be started falls back as well");
    same(started[1].prompt, "do the plain thing", "… without a brief: the first run never did anything");

    // No fallback configured: the run just ends.
    setConfig({ default: "fake-a" });
    reset();
    behaviour["fake-a"].mode = "transient";
    const lone = await launchAndWait(job("plain"));
    same([lone.last?.id === lone.first?.id, lone.last?.status, started.length], [true, "interrupted", 1], "without fallbacks an interrupted run is left to recovery, as before");
    setConfig({ default: "fake-a", fallbacks: ["fake-b"] });

    // A launch that names its harness (a resume): never moved to another harness.
    reset();
    behaviour["fake-a"].mode = "transient";
    const r = await launchAndWait(job("plain", { harness: "fake-a", resumeSessionId: "thread-earlier" }));
    same([r.last?.id === r.first?.id, r.last?.harness, r.last?.resumedFrom, started.map((s) => [s.harness, s.resume])], [true, "fake-a", "thread-earlier", [["fake-a", "thread-earlier"]]], "a resume stays on the harness that owns the session, also when it fails transiently");

    // An agent that needs native sub-agents.
    reset();
    setConfig({ default: "fake-a", fallbacks: ["fake-b", "fake-sub"] });
    const d = await launchAndWait(job("delegator"));
    same([d.last?.harness, d.last?.harnessSkipped], ["fake-sub", ["fake-a: no native sub-agents (the agent has the 'subagents' ability)", "fake-b: no native sub-agents (the agent has the 'subagents' ability)"]], "an agent with the subagents ability runs on the harness that has native sub-agents");
    setConfig({ default: "fake-a", fallbacks: ["fake-b"] });
    reset();
    const refusals: string[] = [];
    registry.onRefused((agent, reason) => void refusals.push(`${agent}: ${reason}`));
    same(registry.launch(job("delegator")), null, "… and is not started when no configured harness has them");
    same(registry.launch(job("delegator")), null, "… nor on a second attempt");
    ok(refusals.length === 1 && /^delegator: blocked: delegator cannot run on any configured harness/.test(refusals[0]) && registry.lastRefusal("delegator") === refusals[0].slice("delegator: ".length), "the refusal is reported once and kept");
    same(started.length, 0, "nothing was started");

    // A stopped run is not taken over either.
    reset();
    behaviour["fake-a"].mode = "hang";
    const hung = registry.launch(job("plain"))!;
    await until(() => fs.existsSync(path.join(stubOut, `fake-a-${started.length}.json`)), "the stub to start");
    same(registry.stop(hung.id).ok, true, "a running run can be stopped");
    await until(() => ended.some((x) => x.id === hung.id), "the stopped run to end");
    await sleep(150);
    same([hung.status, started.length], ["stopped", 1], "a run the user stopped gets no fallback");
  }

  // --- 3. the watchdog -------------------------------------------------------------------
  {
    const t0 = Date.parse("2026-12-13T10:00:00Z");
    const usage = (costUsd: number) => () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costUsd, byModel: {} });
    const run = { startedAt: new Date(t0).toISOString() };
    same(checkLimits(run, t0 + 10 * 3_600_000, usage(999)), null, "a run without limits is never stopped");
    same(checkLimits({ ...run, timeoutMs: 60_000 }, t0 + 59_000, usage(0)), null, "inside its wall-clock limit");
    const late = checkLimits({ ...run, timeoutMs: 60_000 }, t0 + 61_000, usage(0));
    same([late?.kind, /^stopped after 1 min \(wall-clock limit\)/.test(late?.reason ?? ""), /runs\.timeoutMinutes/.test(late?.reason ?? "")], ["timeout", true, true], "past it: stopped, and the reason says which setting to raise");
    same(checkLimits({ ...run, budgetUsd: 1, engineBudget: true }, t0, usage(1)), null, "at its budget");
    const over = checkLimits({ ...run, budgetUsd: 1, engineBudget: true }, t0, usage(1.25));
    same([over?.kind, over?.reason], ["budget", "budget cap reached: computed cost $1.25 exceeds $1.00 — raise runs.budgetsUsd in the config if this run needs more"], "over it: stopped with the computed cost");
    same(checkLimits({ ...run, budgetUsd: 1 }, t0, usage(50)), null, "a budget the harness enforces itself is not the engine's business");
    same(checkLimits({ ...run, budgetUsd: 1, engineBudget: true }, t0, () => undefined), null, "no usage reported yet: nothing to act on");
    let read = 0;
    checkLimits({ ...run, timeoutMs: 60_000 }, t0, () => (read++, undefined));
    same(read, 0, "the log is not read for a run without an engine-side budget");

    // A run that keeps spending: stopped by the registry once the computed cost passes the budget.
    reset();
    setConfig({ default: "fake-a" }, { budgetsUsd: { plain: 3 }, timeoutMinutes: { plain: 0 } });
    behaviour["fake-a"].mode = "spend";
    const spender = registry.launch(job("plain"))!;
    same([spender.budgetUsd, spender.engineBudget, spender.timeoutMs], [3, true, undefined], "the record carries the budget the engine enforces");
    const pid = spender.pid!;
    await until(() => spender.status !== "running" && ended.some((x) => x.id === spender.id), "the budget watchdog to stop the run");
    same([spender.status, spender.limitStop], ["failed", "budget"], "a run over its budget ends as failed and is marked as stopped at a limit");
    ok(/^budget cap reached: computed cost \$\d+\.00 exceeds \$3\.00/.test(spender.endReason ?? ""), `… with the reason (${spender.endReason})`);
    ok((spender.usage?.costUsd ?? 0) > 3 && (spender.usage?.costUsd ?? 0) < 60, "… and the cost it had reached, computed from tokens × the price recorded in its log");
    await until(() => !alive(pid), "the stub process to die");
    ok(!alive(pid), "the process is gone");
    same(started.length, 1, "… and nothing takes a run over that hit its budget");
    same(spender.usage?.estimated, undefined, "its cost is what the harness reported, not an estimate");

    // One long turn — what a Codex exec run is: no usage is reported before the end, so the cap works on the adapter's estimate.
    reset();
    behaviour["fake-a"].mode = "spend-in-turn";
    const inTurn = registry.launch(job("plain"))!;
    const inTurnPid = inTurn.pid!;
    await until(() => inTurn.status !== "running" && ended.some((x) => x.id === inTurn.id), "the budget watchdog to stop the run inside its turn");
    const inTurnLog = fs.readFileSync(inTurn.logFile, "utf8");
    ok(!inTurnLog.includes('"turn.completed"') && codexAdapter.readUsage(inTurn.logFile) === undefined, "the run never completed a turn: the harness reported no usage at all");
    same([inTurn.status, inTurn.limitStop], ["failed", "budget"], "… and it was stopped at its budget all the same");
    ok(/^budget cap reached: estimated cost \$\d+\.\d\d exceeds \$3\.00/.test(inTurn.endReason ?? ""), `… on the estimate, and the reason says so (${inTurn.endReason})`);
    await until(() => !alive(inTurnPid), "the stub process to die");
    await sleep(150);
    ok(inTurn.usage?.estimated === true && (inTurn.usage?.costUsd ?? 0) > 3, "the record keeps the estimate it was stopped on, marked as one");
    same(started.length, 1, "… and nothing takes it over");

    // A run that hangs: stopped at its wall-clock limit.
    reset();
    setConfig({ default: "fake-a", fallbacks: ["fake-b"] }, { budgetsUsd: { plain: 0 }, timeoutMinutes: { plain: 0.01 } });
    behaviour["fake-a"].mode = "hang";
    const hung = registry.launch(job("plain"))!;
    same([hung.timeoutMs, hung.engineBudget, hung.budgetUsd], [600, undefined, undefined], "the record carries the wall-clock limit");
    const hungPid = hung.pid!;
    await until(() => hung.status !== "running" && ended.some((x) => x.id === hung.id), "the timeout to stop the run");
    same([hung.status, hung.limitStop, /^stopped after 0 min \(wall-clock limit\)/.test(hung.endReason ?? "")], ["failed", "timeout", true], "a run past its wall-clock limit is stopped and failed, with the reason");
    await until(() => !alive(hungPid), "the hung process to die");
    await sleep(150);
    same(started.length, 1, "… and a timeout is not a transient failure: no fallback");

    // The default limit: only for a harness without a cost cap of its own.
    setConfig({ default: "fake-a" });
    same(harness.getHarness("fake-a").launchPolicy({ swarmDir, repoDir: checkout }, { agent: "plain" }).timeoutMs, 120 * 60_000, "a harness without a cost cap gets a 120-minute wall-clock limit by default");
    same(claudeCodeAdapter.launchPolicy({ swarmDir, repoDir: checkout }, { agent: "plain" }).timeoutMs, undefined, "Claude Code, which caps cost itself, gets none");
    setConfig({ default: "fake-a" }, { defaultTimeoutMinutes: 45 });
    same([harness.getHarness("fake-a").launchPolicy({ swarmDir, repoDir: checkout }, { agent: "plain" }).timeoutMs, claudeCodeAdapter.launchPolicy({ swarmDir, repoDir: checkout }, { agent: "plain" }).timeoutMs], [45 * 60_000, 45 * 60_000], "runs.defaultTimeoutMinutes applies to every harness");
  }

  // --- 4. recovery: the sweeper's own code on interrupted step runs ------------------------
  {
    const state = await import("../engine/state.ts");
    const { startRecovery, recoverNow } = await import("../ui/server/recovery.ts");
    same(state.SWARM_DIR, swarmDir, "the engine's state and the registry share one data directory");
    const recoveryLog: string[] = [];
    // Whether a run is resumed without a person is the automation rule `recovery`: the sweeper asks the runtime.
    const { AutomationRuntime } = await import("../ui/server/automation.ts");
    const { buildCatalog, DEFAULT_AUTOMATION } = await import("../engine/automation.ts");
    const catalog = buildCatalog({ agents: [], stages: [], modules: [], moduleOn: () => false });
    const autoCfg = structuredClone(DEFAULT_AUTOMATION);
    const automation = new AutomationRuntime({ swarmDir, automation: () => autoCfg, catalog: () => catalog, stageIds: () => [], log: () => {} });
    startRecovery({ runs: registry, repoDir: checkout, stageAgent: () => "plain", parseRunLogFile: () => [], log: (m) => void recoveryLog.push(m), automation });

    const stepRun = async (key: string): Promise<RunRecord> => {
      const { last } = await launchAndWait({ name: `step:${key}`, kind: "step", label: "Implement", agent: "plain", prompt: `implement ${key}`, stage: "implementing", target: { type: "feature", key } });
      return last!;
    };
    /** A feature in `implementing` whose lease is held by `run`. */
    const leased = async (key: string, run: RunRecord): Promise<void> => {
      const now = new Date().toISOString();
      await state.saveFeature({
        key,
        title: `Feature ${key}`,
        stage: "implementing",
        source: "local",
        questions: [],
        gates: [],
        repos: [],
        work: [],
        testRuns: [],
        logs: [],
        history: [],
        createdAt: now,
        updatedAt: now,
        lease: { agent: "plain", stage: "implementing", runId: run.id, sessionId: run.sessionId, startedAt: now, heartbeatAt: now },
      });
      await sleep(250); // the registry writes runs.json a moment after a run ends; the lease is judged against it
    };
    const waitEnded = (id: string) => until(() => ended.some((x) => x.id === id), `run ${id} to end`);

    // An interrupted run of harness fake-b; since then the default harness has become fake-a.
    setConfig({ default: "fake-b", fallbacks: ["fake-a"] }, { timeoutMinutes: { plain: 0 }, budgetsUsd: { plain: 0 } });
    reset();
    behaviour["fake-b"].mode = "cutoff";
    const cut = await stepRun("DEMO-1");
    same([cut.harness, cut.status, cut.endReason, cut.sessionId, cut.supersededBy], ["fake-b", "interrupted", "no final result (killed, crashed or cut off)", `thread-${cut.id}`, undefined], "a step run of harness fake-b is cut off (not a transient failure: no fallback)");
    await leased("DEMO-1", cut);
    setConfig({ default: "fake-a", fallbacks: ["fake-b"] }, { timeoutMinutes: { plain: 0 }, budgetsUsd: { plain: 0 } });
    same(chooseHarness(swarmDir, checkout, env, "plain").harness, "fake-a", "a new run of the agent would now go to fake-a");
    reset();
    behaviour["fake-b"].resumable = true;
    const r1 = await recoverNow("DEMO-1");
    ok(r1.ok && r1.runId, `the interrupted step is recovered (${r1.error ?? "ok"})`);
    await waitEnded(r1.runId!);
    const resumedRun = registry.get(r1.runId!)!;
    same(started, [{ harness: "fake-b", prompt: started[0]?.prompt, resume: cut.sessionId }], "the session is resumed by the harness that owns it — fake-b — although the default is now fake-a");
    ok(/^You were interrupted .* working swarm feature DEMO-1/.test(started[0].prompt), "… with the resume prompt");
    same([resumedRun.harness, resumedRun.resumedFrom, resumedRun.resumed, resumedRun.recoveryOf, resumedRun.fallbackOf], ["fake-b", cut.sessionId, true, cut.id, undefined], "… and the record says so: same harness, resumed from that session");
    same((await state.getFeature("DEMO-1"))?.recovery?.mode, "resume", "the feature records a resume");

    // The resumed run ended without finishing the step either. A resume that died is not resumed again:
    // the next attempt is a fresh, briefed run — and a fresh run goes to the harness chosen for the agent.
    await sleep(250);
    reset();
    behaviour["fake-b"].resumable = true;
    const r2 = await recoverNow("DEMO-1");
    ok(r2.ok && r2.runId, `a second attempt is made (${r2.error ?? "ok"})`);
    await waitEnded(r2.runId!);
    const freshRun = registry.get(r2.runId!)!;
    same([started.length, started[0].harness, started[0].resume], [1, "fake-a", undefined], "the fresh recovery run is on fake-a and is given no session of fake-b");
    ok(started[0].prompt.startsWith("RECOVERY RUN for swarm feature DEMO-1 (stage implementing)"), "… but a recovery brief");
    same([freshRun.harness, freshRun.resumedFrom, freshRun.resumed, freshRun.recoveryOf], ["fake-a", undefined, undefined, resumedRun.id], "… and its record carries no resume");
    ok(freshRun.sessionId !== cut.sessionId && freshRun.sessionId !== resumedRun.sessionId, "… and a session of its own");

    // A session its harness can no longer resume: fresh, on the agent's harness — never the old session on another one.
    setConfig({ default: "fake-b", fallbacks: ["fake-a"] }, { timeoutMinutes: { plain: 0 }, budgetsUsd: { plain: 0 } });
    reset();
    behaviour["fake-b"].mode = "cutoff";
    const cut2 = await stepRun("DEMO-2");
    await leased("DEMO-2", cut2);
    setConfig({ default: "fake-a", fallbacks: ["fake-b"] }, { timeoutMinutes: { plain: 0 }, budgetsUsd: { plain: 0 } });
    reset();
    const r3 = await recoverNow("DEMO-2");
    ok(r3.ok && r3.runId, `it is recovered (${r3.error ?? "ok"})`);
    await waitEnded(r3.runId!);
    same([started.map((x) => [x.harness, x.resume]), registry.get(r3.runId!)!.harness, (await state.getFeature("DEMO-2"))?.recovery?.mode], [[["fake-a", undefined]], "fake-a", "fresh"], "a session that cannot be resumed is not handed to another harness: the recovery run is fresh");

    // A run the watchdog stopped at its budget still holds the lease. It is not recovered: the feature fails with the reason.
    setConfig({ default: "fake-a" }, { budgetsUsd: { plain: 3 }, timeoutMinutes: { plain: 0 } });
    reset();
    behaviour["fake-a"].mode = "spend";
    const capped = await stepRun("DEMO-3");
    same([capped.status, capped.limitStop], ["failed", "budget"], "a step run is stopped at its budget");
    await leased("DEMO-3", capped);
    reset();
    behaviour["fake-a"].resumable = true;
    const r4 = await recoverNow("DEMO-3");
    same([r4.ok, r4.runId], [false, undefined], "recovery does not take over a run stopped at a limit");
    await sleep(200);
    same(started.length, 0, "… nothing is started: no resume and no fresh run with a new budget");
    const failedFeature = (await state.getFeature("DEMO-3"))!;
    same([failedFeature.stage, failedFeature.recovery?.status], ["failed", "exhausted"], "… and the feature is failed, for a person to look at");
    ok(/was stopped at its cost cap and is not resumed: budget cap reached: computed cost/.test(failedFeature.error ?? ""), `… with the reason (${failedFeature.error})`);
    same((await recoverNow("DEMO-3")).ok, false, "… and stays so when asked again");

    // The same for the wall clock.
    setConfig({ default: "fake-a" }, { budgetsUsd: { plain: 0 }, timeoutMinutes: { plain: 0.01 } });
    reset();
    behaviour["fake-a"].mode = "hang";
    const slow = await stepRun("DEMO-4");
    same([slow.status, slow.limitStop], ["failed", "timeout"], "a step run is stopped at its wall-clock limit");
    await leased("DEMO-4", slow);
    reset();
    behaviour["fake-a"].resumable = true;
    same([(await recoverNow("DEMO-4")).ok, started.length], [false, 0], "… and is not recovered either");
    ok(/was stopped at its wall-clock limit and is not resumed/.test((await state.getFeature("DEMO-4"))?.error ?? ""), "… the feature fails with that reason");

    // An ordinary task failure that still holds the lease is recovered as before (only a limit stop is not).
    setConfig({ default: "fake-a" }, { budgetsUsd: { plain: 0 }, timeoutMinutes: { plain: 0 } });
    reset();
    behaviour["fake-a"].mode = "task-error";
    const broke = await stepRun("DEMO-5");
    same([broke.status, broke.limitStop], ["failed", undefined], "a run that failed by itself is not marked");
    await leased("DEMO-5", broke);
    reset();
    const r5 = await recoverNow("DEMO-5");
    ok(r5.ok && r5.runId, "… and recovery still picks it up");
    await waitEnded(r5.runId!);

    // The sweeper resumes by the automation rule `recovery`, and only by it.
    const { sweepOnce } = await import("../ui/server/recovery.ts");
    const { readRecords } = await import("../engine/automation-store.ts");
    await sleep(300);
    for (const f of fs.readdirSync(state.FEATURES_DIR)) fs.rmSync(path.join(state.FEATURES_DIR, f), { recursive: true, force: true });
    write(path.join(swarmDir, "config.json"), JSON.stringify({ version: 6, harness: { default: "fake-a" }, runs: { timeoutMinutes: { plain: 0 }, budgetsUsd: { plain: 0 } }, recovery: { minFreeDiskGb: 0, backoffMinutes: [0] } }));
    const setRule = (rule: Record<string, unknown>) => {
      autoCfg.rules.recovery = rule as any;
      automation.invalidate();
    };
    const mine = () => started.filter((x) => /DEMO-6/.test(x.prompt));
    const records = () => readRecords(swarmDir).filter((r) => r.rule === "recovery" && r.item?.key === "DEMO-6");
    reset();
    behaviour["fake-a"].mode = "cutoff";
    const cut6 = await stepRun("DEMO-6");
    await leased("DEMO-6", cut6);
    reset();
    setRule({ enabled: true, target: "recovery", trigger: { kind: "manual" } });
    await sweepOnce();
    await sweepOnce();
    await sleep(200);
    const manual = (await state.getFeature("DEMO-6"))!;
    same([mine().length, manual.recovery?.status, manual.recovery?.nextAt, records().length], [0, "interrupted", undefined, 0], "the rule `recovery` set to manual: the sweeper notes the interruption and resumes nothing — the Resume button is the only way");
    setRule({ ...DEFAULT_AUTOMATION.rules.recovery, dryRun: true });
    await sweepOnce();
    await sweepOnce();
    await sleep(200);
    same([mine().length, records().map((r) => r.outcome), /dry run/.test((await state.getFeature("DEMO-6"))?.recovery?.held ?? "")], [0, ["dry-run"], true], "… a dry run: recorded once as what it would have resumed, nothing is started, and the work item says why it waits");
    setRule({ ...DEFAULT_AUTOMATION.rules.recovery, ask: true });
    await sweepOnce();
    await sweepOnce();
    same([mine().length, automation.inbox().asked.filter((r) => r.rule === "recovery").map((r) => r.item?.key)], [0, ["DEMO-6"]], "… ask first: one Inbox item, nothing is started");
    autoCfg.paused = true;
    setRule({ ...DEFAULT_AUTOMATION.rules.recovery });
    await sweepOnce();
    same(mine().length, 0, "… automation paused: nothing is resumed");
    autoCfg.paused = false;
    automation.invalidate();
    automation.pauseRule("recovery");
    await sweepOnce();
    same(mine().length, 0, "… the rule paused: nothing is resumed");
    automation.resumeRule("recovery");
    await sweepOnce();
    await until(() => mine().length === 1, "the sweeper to resume the run once the rule acts again");
    const auto = records().filter((r) => r.outcome === "started");
    same([auto.length, auto[0]?.by.kind, auto[0]?.by.detail, typeof auto[0]?.runId, (await state.getFeature("DEMO-6"))?.recovery?.held], [1, "event", "run.interrupted", "string", undefined], "the rule in effect: the sweeper resumes the run through the runtime — the start is in the automation log, by the rule, on the event run.interrupted");
    same(registry.get(auto[0].runId!)?.recoveryOf, cut6.id, "… and that run is the recovery of the interrupted one");
    await waitEnded(auto[0].runId!);
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`harness-select.test: ${checks} checks passed`);
  // The registry's timer is unref'ed; nothing else keeps the process alive.
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
