/**
 * Server-side dispatch.
 *
 *   1. The lifecycle tick with a fake harness launcher and fake engine output:
 *      order of the steps, concurrency cap, single-flight per feature, no
 *      dispatch for gated / blocked / leased features, and a failed run, a
 *      failed launch, a failed engine command or a hung discovery not stalling
 *      the loop.
 *   2. The parts a module's pass is built from, with the same fakes: the
 *      rows of one agent, steps run in order, a failing step.
 *   3. The stage → agent map from config (`workflow.stages`): defaults equal
 *      the map that used to be hard-coded, overrides, validation, and
 *      `engine/cli.ts next` reading it.
 *   4. End to end with the real RunRegistry, the real engine CLI and a stub
 *      `claude` first on PATH (the real CLI is never started): one run per
 *      feature, started with the agent's definition, with the push guard's
 *      `git` wrapper first on PATH and no agent-teams flag.
 *
 * Run: npm test.
 */
import assert from "node:assert/strict";
import { dataDir, useDataDir } from "./data-dir.ts";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { LaunchOptions, RunRecord, RunStatus } from "../ui/server/runs.ts";
import type { Launcher, NextRow, PassDeps, StepResult, StepSpec } from "../ui/server/dispatch.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-test-"));
// The engine modules resolve the state dir when they are imported: keep them off the real one.
useDataDir(path.join(tmp, "import-root"));
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude-config");
fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });

let checks = 0;
let lastCheck = "(none)";
let finished = false;
// A promise that never settles lets Node exit quietly with code 0: make that a failure.
process.on("exit", () => {
  if (finished) return;
  console.error(`FAIL the test stopped before its end (something never settled) — last check passed: ${lastCheck}`);
  process.exitCode = 1;
});
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  lastCheck = what;
  try {
    assert.deepStrictEqual(actual, expected);
  } catch (err: any) {
    console.error(`FAIL ${what}\n${err.message}`);
    throw err;
  }
}
function ok(cond: unknown, what: string): void {
  checks++;
  lastCheck = what;
  if (!cond) {
    console.error(`FAIL ${what}`);
    throw new Error(what);
  }
}

/** Let queued promise callbacks and timers of the dispatcher run. */
const flush = async (rounds = 5) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** A harness launcher that starts nothing: runs end when the test says so (or at once, with `auto`). */
class FakeLauncher implements Launcher {
  records: RunRecord[] = [];
  launched: LaunchOptions[] = [];
  /** Highest number of step runs alive at the same time. */
  maxSteps = 0;
  /** Names whose launch is refused (returns null), and names whose launch throws. */
  refuse = new Set<string>();
  explode = new Set<string>();
  /** End every run right after it starts, with this status per name (default done). */
  auto: boolean | ((name: string) => RunStatus | null) = false;
  /** Ids of runs whose process died without the registry having noticed yet (still "running" on record). */
  dead = new Set<string>();
  private exits = new Map<string, (r: RunRecord) => void>();
  private listeners: ((r: RunRecord) => void)[] = [];
  private seq = 0;

  onRunEnd(fn: (r: RunRecord) => void): void {
    this.listeners.push(fn);
  }
  isLive(run: RunRecord): boolean {
    return run.status === "running" && !this.dead.has(run.id);
  }

  launch(o: LaunchOptions): RunRecord | null {
    if (this.explode.has(o.name)) throw new Error("spawn EACCES");
    if (this.isRunning(o.name) || this.refuse.has(o.name)) return null;
    const rec = { id: `r${++this.seq}`, name: o.name, kind: o.kind, label: o.label, agent: o.agent, target: o.target, stage: o.stage, status: "running", startedAt: new Date().toISOString(), logFile: "" } as RunRecord;
    this.records.push(rec);
    this.launched.push(o);
    this.exits.set(rec.id, (r) => o.onExit?.(r));
    this.maxSteps = Math.max(this.maxSteps, this.running().filter((r) => r.kind === "step" && this.isLive(r)).length);
    if (this.auto) {
      const status = typeof this.auto === "function" ? this.auto(o.name) : "done";
      if (status) setImmediate(() => this.finish(o.name, status));
    }
    return rec;
  }
  isRunning(name: string): boolean {
    return this.records.some((r) => r.name === name && this.isLive(r));
  }
  running(): RunRecord[] {
    return this.records.filter((r) => r.status === "running");
  }
  /** End the running run called `name`. */
  finish(name: string, status: RunStatus = "done"): void {
    const rec = this.records.find((r) => r.name === name && this.isLive(r));
    assert.ok(rec, `no running run named ${name}`);
    rec.status = status;
    if (status !== "done") rec.endReason = "boom";
    // As the registry does: the launch's own callback, then everyone who listens for run ends.
    this.exits.get(rec.id)?.(rec);
    for (const fn of this.listeners) fn(rec);
  }
  names(): string[] {
    return this.launched.map((o) => o.name);
  }
  steps(): string[] {
    return this.names().filter((n) => n.startsWith("step:"));
  }
}

/** Fake engine output: a board of rows, plus a record of the commands asked. */
class FakeEngine {
  rows: NextRow[] = [];
  calls: string[] = [];
  pending: { key: string }[] = [];
  creates: { key: string; ready: boolean }[] = [];
  fail = new Set<string>();
  cli = async (args: string[]): Promise<unknown> => {
    this.calls.push(args[0]);
    if (this.fail.has(args[0])) throw new Error(`${args[0]} exploded`);
    switch (args[0]) {
      case "apply-intents":
        return { applied: [{ intent: "approve", key: "A-1", ok: true }] };
      case "tracker-pending":
        return this.pending;
      case "next":
        return this.rows.map((r) => ({ ...r }));
      case "issue-creates":
        return this.creates;
      default:
        throw new Error(`unexpected engine command ${args[0]}`);
    }
  };
  set(key: string, stage: string, nextAgent: string | null, reason = ""): void {
    const row = { key, stage, nextAgent, reason: reason || (nextAgent ? `${stage} -> ${nextAgent}` : "waiting on the human") };
    const i = this.rows.findIndex((r) => r.key === key);
    if (i >= 0) this.rows[i] = row;
    else this.rows.push(row);
  }
}

const spec = (row: NextRow): StepSpec => ({ name: `step:${row.key}`, kind: "step", label: "Lifecycle Step", agent: row.nextAgent as string, target: { type: "feature", key: row.key }, stage: row.stage, prompt: `step ${row.key}` });
const DISCOVERY: StepSpec = { name: "discovery", kind: "job", label: "Discover", agent: "tracker-discovery", prompt: "discover" };

async function main(): Promise<void> {
  // The dispatcher's own timers are unref'd (the server keeps the loop alive); here the test has to.
  setInterval(() => {}, 1000);
  const { LifecycleDispatcher, runAndWait, runEach, stepRows, singleFlight, engineCli, cliFailure } = await import("../ui/server/dispatch.ts");
  same(
    [cliFailure("description must say what happened (at least 10 characters)\nnpm notice\nnpm notice New minor version of npm available!\nnpm notice\n"), cliFailure("first\nthe reason\n"), cliFailure("npm warn something\n"), cliFailure("")],
    ["description must say what happened (at least 10 characters)", "the reason", "npm warn something", undefined],
    "a failed engine command's reason is its own last line, not what the package runner printed after it",
  );
  const logs: string[] = [];
  const log = (m: string) => void logs.push(m);

  function setup(cap = 2, over: Partial<ConstructorParameters<typeof LifecycleDispatcher>[0]> = {}) {
    const launcher = new FakeLauncher();
    const engine = new FakeEngine();
    const synced: string[] = [];
    const created: string[] = [];
    let capNow = cap;
    const dispatcher = new LifecycleDispatcher({
      cli: engine.cli,
      launcher,
      maxConcurrent: () => capNow,
      discovery: () => null,
      step: spec,
      trackerSync: (key) => (synced.push(key), true),
      issueCreate: (key) => (created.push(key), true),
      log,
      ...over,
    });
    return { launcher, engine, dispatcher, synced, created, setCap: (n: number) => void (capNow = n) };
  }

  // --- 1a. order of a tick, gated and blocked features ------------------------
  {
    const { launcher, engine, dispatcher, synced, created } = setup(5, { discovery: () => DISCOVERY });
    launcher.auto = (name) => (name === "discovery" ? "done" : null);
    engine.set("A-1", "analyzing", "feature-analyst");
    engine.set("A-2", "awaiting_approval", null, "waiting on the human to approve the analysis gate");
    engine.set("A-3", "blocked", null, "blocked by the human");
    engine.set("A-4", "implementing", null, "in progress: feature-implementer (run abc)");
    engine.set("A-5", "candidate", null);
    engine.set("A-6", "done", null);
    engine.set("A-7", "in_review", "pr-manager");
    engine.pending = [{ key: "A-7" }];
    engine.creates = [{ key: "LOCAL-1", ready: true }, { key: "LOCAL-2", ready: false }, { key: "A-1", ready: true }];
    const summary = await dispatcher.tick();
    same(engine.calls, ["apply-intents", "tracker-pending", "next", "issue-creates"], "engine commands, in order");
    same(launcher.names(), ["discovery", "step:A-1", "step:A-7"], "discovery first, then one run per feature with a next agent");
    same(launcher.launched[1].agent, "feature-analyst", "the step run names the agent the engine chose");
    same(launcher.launched[2].agent, "pr-manager", "…for each feature");
    same(launcher.launched[1].kind, "step", "a feature step is a step run");
    same(summary, { discovery: "done", applied: 1, trackerSyncs: ["A-7"], dispatched: ["A-1", "A-7"], queued: [], issueCreates: ["LOCAL-1"], held: [], errors: [] }, "tick summary");
    same(synced, ["A-7"], "pending tracker write-backs are flushed");
    same(created, ["LOCAL-1"], "issue creation only for ready rows that no step holds");
    launcher.finish("step:A-1");
    launcher.finish("step:A-7", "failed");
    await dispatcher.idle();
    same(launcher.steps(), ["step:A-1", "step:A-7"], "gated, blocked, leased, candidate and done features are never dispatched");
  }

  // --- 1b. concurrency cap, queue, one dispatch per feature per tick ----------
  {
    const { launcher, engine, dispatcher } = setup(2);
    for (const k of ["B-1", "B-2", "B-3", "B-4", "B-5"]) engine.set(k, "implementing", "feature-implementer");
    const summary = await dispatcher.tick();
    same(summary.dispatched, ["B-1", "B-2"], "the cap limits the first round");
    same(summary.queued, ["B-3", "B-4", "B-5"], "the rest wait");
    same(dispatcher.queued(), ["B-3", "B-4", "B-5"], "queue");
    let idle = false;
    void dispatcher.idle().then(() => (idle = true));
    launcher.finish("step:B-1");
    await flush();
    same(launcher.steps(), ["step:B-1", "step:B-2", "step:B-3"], "a finished run frees a slot for the next queued feature");
    launcher.finish("step:B-2", "failed");
    await flush();
    same(launcher.steps().length, 4, "a failed run frees its slot too");
    launcher.finish("step:B-3", "interrupted");
    launcher.finish("step:B-4", "stopped");
    await flush();
    same(launcher.steps(), ["step:B-1", "step:B-2", "step:B-3", "step:B-4", "step:B-5"], "interrupted and stopped runs do not stall the queue");
    ok(!idle, "not idle while a step is running");
    launcher.finish("step:B-5");
    await flush();
    ok(idle, "idle once the queue is drained and every step ended");
    same(launcher.maxSteps, 2, "never more step runs at once than the cap");
    // B-1's stage did not change (its row still names an agent): it is not started again within the tick.
    same(launcher.steps().filter((n) => n === "step:B-1").length, 1, "one dispatch per feature per tick");
    // The next tick does pick it up again.
    await dispatcher.tick();
    same(launcher.steps().slice(5), ["step:B-1", "step:B-2"], "the next tick dispatches again, within the cap");
  }

  // --- 1c. the cap counts step runs started elsewhere; it is read live --------
  {
    const { launcher, engine, dispatcher, setCap } = setup(2);
    launcher.launch({ name: "step:M-1", kind: "step", label: "manual", prompt: "" }); // a manual trigger
    launcher.launch({ name: "pr-sync", kind: "job", label: "job", prompt: "" }); // not a step: does not count
    for (const k of ["C-1", "C-2", "C-3"]) engine.set(k, "review", "code-reviewer");
    const summary = await dispatcher.tick();
    same(summary.dispatched, ["C-1"], "a step run started elsewhere takes a slot; other jobs do not");
    setCap(4);
    launcher.finish("pr-sync");
    await flush();
    same(launcher.steps().length, 2, "a job ending is not a step ending");
    launcher.finish("step:M-1"); // not started by the dispatcher: its end still moves the queue
    await flush();
    same(launcher.steps(), ["step:M-1", "step:C-1", "step:C-2", "step:C-3"], "a step run started elsewhere frees its slot when it ends; a raised cap is used at the next dispatch");
    launcher.finish("step:C-1");
    await flush();
    launcher.finish("step:C-2");
    launcher.finish("step:C-3");
    await dispatcher.idle();
    same(launcher.maxSteps, 3, "three at once after the cap was raised to four — never more than the cap in force");
  }

  // --- 1c2. the cap is held only by step runs the dispatcher did not start ------
  {
    const { launcher, engine, dispatcher } = setup(1);
    launcher.launch({ name: "step:M-1", kind: "step", label: "manual trigger", prompt: "" });
    for (const k of ["H-1", "H-2", "H-3"]) engine.set(k, "review", "code-reviewer");
    const summary = await dispatcher.tick();
    same(summary.dispatched, [], "the cap is full with a run started elsewhere: nothing is dispatched");
    same(summary.queued, ["H-1", "H-2", "H-3"], "…and everything waits");
    let idle = false;
    void dispatcher.idle().then(() => (idle = true));
    await flush();
    ok(!idle, "not idle while features wait");
    launcher.finish("step:M-1", "failed"); // no tick follows: the queue must drain on its own
    await flush();
    same(launcher.steps(), ["step:M-1", "step:H-1"], "the foreign run's end starts the first queued feature without another tick");
    launcher.finish("step:H-1");
    await flush();
    launcher.finish("step:H-2");
    await flush();
    same(launcher.steps(), ["step:M-1", "step:H-1", "step:H-2", "step:H-3"], "…and the queue drains");
    launcher.finish("step:H-3");
    await dispatcher.idle();
    same(launcher.maxSteps, 1, "cap of one respected throughout");
  }

  // --- 1c3. a dead run that is still "running" on record holds no slot ---------
  {
    const { launcher, engine, dispatcher } = setup(1);
    const zombie = launcher.launch({ name: "step:Z-0", kind: "step", label: "adopted", prompt: "" })!;
    launcher.dead.add(zombie.id); // its process is gone; the registry's sweep has not run yet
    engine.set("Z-1", "review", "code-reviewer");
    engine.set("Z-0", "review", "code-reviewer");
    const summary = await dispatcher.tick();
    same(summary.dispatched, ["Z-1"], "a dead run does not count against the cap");
    same(summary.queued, ["Z-0"], "the rest waits for the slot");
    launcher.finish("step:Z-1");
    await flush();
    ok(launcher.steps().filter((n) => n === "step:Z-0").length === 2, "the dead run's feature can be started again (single-flight looks at live runs too)");
    launcher.finish("step:Z-0");
    await dispatcher.idle();
  }

  // --- 1c4. a tick that arrives while a queue round is going still reports its dispatches
  {
    const { launcher, engine, dispatcher } = setup(1);
    engine.set("T-1", "review", "code-reviewer");
    engine.set("T-2", "review", "code-reviewer");
    await dispatcher.tick();
    same(dispatcher.queued(), ["T-2"], "one waits");
    // Hold the queue round's `next` so a tick arrives in the middle of it.
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const realCli = engine.cli;
    let held = false;
    (dispatcher as any).d.cli = async (args: string[]) => {
      if (args[0] === "next" && !held) {
        held = true;
        await gate;
      }
      return realCli(args);
    };
    launcher.finish("step:T-1"); // starts a round, which now waits in `next`
    await flush();
    ok(held, "a queue round is in progress");
    engine.set("T-3", "review", "code-reviewer");
    const pending = dispatcher.tick();
    await flush();
    release();
    const summary = await pending;
    same(launcher.steps(), ["step:T-1", "step:T-1"], "one step at a time; T-1 is first in the tick's fresh rows");
    same(summary.dispatched, ["T-1"], "the tick's summary has the dispatch, although a round was running when it asked");
    same(summary.queued, ["T-2", "T-3"], "…and its fresh rows are the queue, the new feature included");
    for (const n of ["step:T-1", "step:T-2", "step:T-3"]) {
      launcher.finish(n);
      await flush();
    }
    await dispatcher.idle();
  }

  // --- 1c5. a step the server refuses (its agent has no definition) is skipped --
  {
    const { launcher, engine, dispatcher } = setup(2, { step: (row) => (row.nextAgent === "ghost" ? null : spec(row)) });
    engine.set("R-1", "implementing", "ghost");
    engine.set("R-2", "review", "code-reviewer");
    engine.set("R-3", "implementing", "ghost");
    engine.set("R-4", "review", "code-reviewer");
    const summary = await dispatcher.tick();
    same(summary.dispatched, ["R-2", "R-4"], "refused steps are not started and do not take a slot");
    same(summary.queued, [], "…nor do they wait in the queue");
    launcher.finish("step:R-2");
    launcher.finish("step:R-4");
    await dispatcher.idle();
    same(launcher.steps(), ["step:R-2", "step:R-4"], "no run for an agent without a definition");
  }

  // --- 1d. single-flight per feature and per tick ------------------------------
  {
    const { launcher, engine, dispatcher } = setup(5, { discovery: () => DISCOVERY });
    engine.set("D-1", "analyzing", "feature-analyst");
    engine.set("D-2", "analyzing", "feature-analyst");
    launcher.launch({ name: "step:D-1", kind: "step", label: "manual trigger", prompt: "" });
    const first = dispatcher.tick();
    const second = dispatcher.tick();
    ok(first === second, "a tick requested while one is going joins it");
    ok(dispatcher.ticking, "ticking while the discovery runs");
    await flush();
    same(launcher.names().filter((n) => n === "discovery").length, 1, "one discovery run");
    launcher.finish("discovery");
    const summary = await first;
    same(summary.dispatched, ["D-2"], "a feature whose step is already running is not dispatched again");
    same(launcher.steps(), ["step:D-1", "step:D-2"], "no second run for D-1");
    ok(!dispatcher.ticking, "the tick is over after the first round of dispatches");
    // While D-2 runs, another tick must not start it again either.
    const again = await dispatcher.tick({ discover: false });
    same(again.dispatched, [], "a second tick while the steps run starts nothing");
    same(again.discovery, "skipped", "discovery can be skipped");
    launcher.finish("step:D-1");
    launcher.finish("step:D-2");
    await dispatcher.idle();
  }

  // --- 1e. a feature gated while it waited in the queue is dropped ------------
  {
    const { launcher, engine, dispatcher } = setup(1);
    engine.set("E-1", "implementing", "feature-implementer");
    engine.set("E-2", "analyzing", "feature-analyst");
    engine.set("E-3", "analyzing", "feature-analyst");
    engine.set("E-4", "analyzing", "feature-analyst");
    await dispatcher.tick();
    same(dispatcher.queued(), ["E-2", "E-3", "E-4"], "three wait");
    engine.set("E-2", "awaiting_answers", null); // the human was asked something meanwhile
    engine.set("E-3", "analyzing", null, "in progress: feature-analyst (run interactive)"); // someone took the lease
    engine.rows = engine.rows.filter((r) => r.key !== "E-1"); // and E-1 was deleted
    launcher.finish("step:E-1");
    await flush();
    same(launcher.steps(), ["step:E-1", "step:E-4"], "queued features that are now gated or leased are skipped");
    launcher.finish("step:E-4");
    await dispatcher.idle();
  }

  // --- 1f. failures do not stall the loop -------------------------------------
  {
    const { launcher, engine, dispatcher } = setup(2, { discovery: () => DISCOVERY });
    launcher.auto = (name) => (name === "discovery" ? "failed" : null);
    launcher.refuse.add("step:F-2"); // e.g. its log file could not be opened
    launcher.explode.add("step:F-3"); // the harness CLI could not be spawned
    engine.fail.add("apply-intents");
    engine.fail.add("tracker-pending");
    for (const k of ["F-1", "F-2", "F-3", "F-4", "F-5"]) engine.set(k, "implementing", "feature-implementer");
    const summary = await dispatcher.tick();
    same(summary.discovery, "failed", "a failed discovery is reported");
    same(summary.errors.length, 2, "failed engine commands are reported");
    same(summary.dispatched, ["F-1", "F-4"], "a refused launch and a throwing launch are skipped, the slots go to the next features");
    same(summary.queued, ["F-5"], "the rest waits");
    launcher.finish("step:F-1", "failed");
    await flush();
    same(launcher.steps(), ["step:F-1", "step:F-4", "step:F-5"], "the queue goes on after a failed run");
    engine.fail.add("next");
    launcher.finish("step:F-4", "failed");
    launcher.finish("step:F-5", "failed");
    await dispatcher.idle();
    const broken = await dispatcher.tick({ discover: false });
    same(broken.dispatched, [], "a failing `next` dispatches nothing");
    ok(broken.errors.some((e) => /next failed/.test(e)), "…and says so");
    engine.fail.clear();
    launcher.refuse.clear();
    launcher.explode.clear();
    const healed = await dispatcher.tick({ discover: false });
    same(healed.dispatched, ["F-1", "F-2"], "the tick after a broken one works again");
    launcher.finish("step:F-1");
    launcher.finish("step:F-2");
    await flush();
    for (const n of ["step:F-3", "step:F-4", "step:F-5"]) {
      launcher.finish(n);
      await flush();
    }
    await dispatcher.idle();
  }

  // --- 1g. a hung discovery does not hold the tick; one already running is not doubled
  {
    const { launcher, engine, dispatcher } = setup(2, { discovery: () => DISCOVERY, discoveryTimeoutMs: 30 });
    engine.set("G-1", "analyzing", "feature-analyst");
    const summary = await dispatcher.tick();
    same(summary.discovery, "timeout", "the tick stops waiting for a discovery that does not end");
    same(summary.dispatched, ["G-1"], "…and dispatches from the current board");
    const next = await dispatcher.tick();
    same(next.discovery, "already running", "the hung discovery is not started a second time");
    launcher.finish("discovery");
    launcher.finish("step:G-1");
    await dispatcher.idle();
  }

  // --- 1h. `next` failing while steps are queued -------------------------------
  {
    const { launcher, engine, dispatcher } = setup(1);
    engine.set("H-1", "analyzing", "feature-analyst");
    engine.set("H-2", "analyzing", "feature-analyst");
    await dispatcher.tick();
    engine.fail.add("next");
    launcher.finish("step:H-1");
    await dispatcher.idle();
    same(launcher.steps(), ["step:H-1"], "queued steps are dropped (not started blind) when the engine cannot be asked");
    engine.fail.clear();
    same((await dispatcher.tick()).dispatched, ["H-1"], "the next tick queues afresh");
    launcher.finish("step:H-1");
    await flush();
    launcher.finish("step:H-2");
    await dispatcher.idle();
  }

  // --- runAndWait ---------------------------------------------------------------
  {
    const launcher = new FakeLauncher();
    launcher.auto = () => "interrupted";
    same((await runAndWait(launcher, DISCOVERY)).status, "interrupted", "runAndWait resolves with the end status");
    launcher.auto = false;
    const pending = runAndWait(launcher, DISCOVERY);
    same(await runAndWait(launcher, DISCOVERY), { launched: false }, "a run already going is not launched again");
    launcher.finish("discovery");
    same((await pending).launched, true, "…and the first one resolves when it ends");
    launcher.explode.add("discovery");
    same(await runAndWait(launcher, DISCOVERY), { launched: false }, "a throwing launch resolves as not launched");
  }

  // --- 2a. the parts a module's pass is built from ---------------------------------------
  {
    const order: string[] = [];
    const logged: string[] = [];
    const outcomes = new Map<string, StepResult>();
    const deps: PassDeps = {
      cli: async () => ({}),
      run: async (s) => {
        order.push(s.name);
        return outcomes.get(s.name) ?? { launched: true, status: "done" };
      },
      log: (m) => void logged.push(m),
    };
    const st = (agent: string, name: string, id?: string): StepSpec => ({ name, kind: "job", label: agent, agent, prompt: name, target: id ? { type: "global", key: id } : undefined });
    // The rows of an engine `next` answer that are for one agent.
    const rows = [{ id: "a", nextAgent: "checker" }, { id: "b", nextAgent: null }, { id: "c", nextAgent: "writer" }, { nextAgent: "checker" }, { id: "d", nextAgent: "checker" }];
    same(stepRows(rows, "checker").map((r) => r.id), ["a", "d"], "stepRows: the rows of one agent that have an id, in order");
    same([stepRows(undefined, "checker"), stepRows({}, "checker")], [[], []], "… and nothing for an answer without rows");
    // Steps run one after the other; a failed step, or one that was not started, does not stop the rest.
    const summary = { scan: "not due" as const, steps: [] as string[], deferred: [] as string[] };
    outcomes.set("check-a", { launched: true, status: "failed" });
    outcomes.set("check-d", { launched: false });
    await runEach(deps, summary, [st("scanner", "scan"), st("checker", "check-a", "a"), st("checker", "check-d", "d"), st("writer", "write-c", "c")]);
    same(order, ["scan", "check-a", "check-d", "write-c"], "runEach: every step is started, in order");
    same(summary.steps, ["scanner", "checker:a", "writer:c"], "a failed step is counted as run; one that was not started is not");
    ok(logged.some((m) => /^checker:a: run ended failed/.test(m)) && logged.some((m) => /^checker:d: not started/.test(m)), "… and both are logged");
  }

  // --- singleFlight -------------------------------------------------------------
  {
    let release!: () => void;
    let runsStarted = 0;
    const sf = singleFlight(async () => {
      runsStarted++;
      await new Promise<void>((r) => (release = r));
      return runsStarted;
    }, log);
    const first = sf.start();
    ok(first !== null && sf.running(), "the first call starts the pass");
    same(sf.start(), null, "a call while it runs starts nothing");
    release();
    same(await first, 1, "result of the pass");
    ok(!sf.running(), "the slot is free afterwards");
    const failing = singleFlight(async () => Promise.reject(new Error("pass broke")), log);
    same(await failing.start(), undefined, "a pass that throws resolves (logged)");
    ok(!failing.running() && logs.some((l) => /pass failed: pass broke/.test(l)), "…and frees the slot");
  }

  // --- 3. the stage → agent map comes from config ---------------------------------
  const config = await import("../engine/config.ts");
  const workflow = await import("../engine/workflow.ts");
  {
    const HARD_CODED_BEFORE = {
      discovered: "feature-analyst",
      analyzing: "feature-analyst",
      implementing: "feature-implementer",
      review: "code-reviewer",
      verifying: "testing-agent",
      in_review: "pr-manager",
      testing: "release-tester",
      analyzing_metrics: "metrics-analyst",
    };
    const lifecycleDef = await import("../engine/lifecycle.ts");
    const fullWorkflow = { workflow: { stages: lifecycleDef.templateStages("full") } };
    same(config.stageAgentsOf(fullWorkflow), HARD_CODED_BEFORE, "the full template's map is the one that used to be hard-coded in engine/cli.ts");
    same(workflow.stageAgents(fullWorkflow), HARD_CODED_BEFORE, "engine/workflow reads the same map");
    same(Object.keys(config.stageAgentsOf(config.DEFAULT_CONFIG)), ["discovered", "analyzing", "implementing", "review", "in_review"], "a new installation starts on the standard template: fewer stages, the same agents");
    same(config.maxConcurrentStepsOf(config.DEFAULT_CONFIG), 3, "default concurrency cap");

    const root = path.join(tmp, "cfg");
    fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
    const write = (cfg: unknown) => fs.writeFileSync(path.join(root, ".swarm", "config.json"), JSON.stringify(cfg));
    // A config from before the lifecycle was configurable (version 3: a stage → agent map over the fixed stages) is converted on load.
    write({ version: 3, workflow: { stages: { implementing: { agent: "my-coder" }, testing: { agent: "" } } }, runs: { maxConcurrentSteps: 7 } });
    const cfg = config.loadConfig({ root });
    same([cfg.version, cfg.workflow.template, cfg.workflow.stages.map((st) => st.id)], [6, "full", lifecycleDef.templateStages("full").map((st) => st.id)], "… to the full lifecycle, with its own agents");
    const { testing: _dropped, ...withoutTesting } = HARD_CODED_BEFORE;
    same(
      config.stageAgentsOf(cfg),
      { ...withoutTesting, implementing: "my-coder" },
      "an override replaces one stage's agent, \"\" removes it, the other stages keep the default",
    );
    same(config.maxConcurrentStepsOf(cfg), 7, "runs.maxConcurrentSteps");

    const problems = (cfgIn: unknown): string[] => {
      write(cfgIn);
      try {
        config.loadConfig({ root });
        return [];
      } catch (err: any) {
        return err.problems ?? [String(err)];
      }
    };
    const one = (agent: unknown) => ({ version: 6, workflow: { stages: [{ id: "build", label: "Build", kind: "agent", agent, next: "done" }] } });
    ok(problems(one("Not An Id!")).some((p) => /^workflow\.stages\[0\]\.agent: expected an agent id/.test(p)), "a malformed agent id is refused");
    ok(problems(one(7)).some((p) => /^workflow\.stages\[0\]\.agent: expected a string/.test(p)), "the agent must be a string");
    same(problems(one("my-coder")), [], "a stage the core never heard of, worked by an agent of the installation, is a valid workflow");
    same(problems({ version: 6, workflow: { template: "minimal" } }), [], "a workflow that names only a template is that template");
    ok(problems({ version: 6, runs: { maxConcurrentSteps: 0 } }).some((p) => /^runs\.maxConcurrentSteps: expected a number of at least 1/.test(p)), "the cap must be at least 1");
    const sneaky = lifecycleDef.templateStages("full").map((st) => (st.id === "awaiting_approval" ? { ...st, agent: "sneaky" } : st));
    ok(problems({ version: 6, workflow: { stages: sneaky } }).some((p) => /^workflow\.stages\[3\] \(awaiting_approval\): "agent" does not apply to a gate stage/.test(p)), "a human gate cannot be given an agent");
    write({ version: 3, workflow: { stages: { awaiting_approval: { agent: "sneaky" } } } });
    same(config.stageAgentsOf(config.loadConfig({ root })), HARD_CODED_BEFORE, "… and one a version-3 file tried to give it is dropped by the conversion");

    // computeNext: the pure decision behind `engine/cli.ts next`.
    const f = (key: string, stage: string, lease?: unknown) => ({ key, stage, lease }) as any;
    const features = [
      f("N-1", "discovered"),
      f("N-2", "implementing"),
      f("N-3", "awaiting_approval"),
      f("N-4", "blocked"),
      f("N-5", "testing"),
      f("N-6", "review", { agent: "code-reviewer", runId: "abc" }),
      f("N-7", "done"),
      f("N-8", "candidate"),
    ];
    const agents = { ...config.stageAgentsOf(cfg), awaiting_approval: "sneaky", blocked: "sneaky" };
    const { rows, cleared } = workflow.computeNext({ features, lifecycle: config.lifecycleOfConfig(cfg), agents, triggered: ["N-2", "N-3", "N-7", "N-6"], leaseLive: (x: any) => !!x.lease });
    same(
      rows.map((r) => [r.key, r.nextAgent]),
      [["N-1", "feature-analyst"], ["N-2", "my-coder"], ["N-3", null], ["N-4", null], ["N-5", null], ["N-6", null], ["N-7", null], ["N-8", null]],
      "next agent per feature: configured agents, none for gates / blocked / leased / terminal / agent-less stages",
    );
    same(rows[1].reason, "triggered; implementing -> my-coder", "a trigger shows in the reason");
    same(rows[2].reason, "waiting on the human to approve (Awaiting approval)", "a human gate is never overridden — not by a trigger, not by the map");
    same(rows[4].reason, "no agent is configured for this stage (workflow.stages)", "a stage whose agent was removed says so");
    same(rows[5].reason, "in progress: code-reviewer (run abc)", "a leased feature is in progress");
    same(cleared, ["N-2", "N-3", "N-7"], "triggers are consumed, except on a leased feature");
  }

  // --- 4. end to end: real RunRegistry, real engine CLI, stub `claude` -------------
  {
    const root = path.join(tmp, "e2e");
    const swarmDir = path.join(root, ".swarm");
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, "config.json"),
      JSON.stringify({
        // Written by an installation from before the lifecycle was configurable: converted to the full lifecycle on first load.
        version: 3,
        workflow: { stages: { implementing: { agent: "code-reviewer" }, analyzing_metrics: { agent: "" } } },
        runs: { maxConcurrentSteps: 2 },
        projects: [{ name: "app", defaultBranch: "trunk" }],
        // The analyst and the discovery agent require a tracker; without one they are not started (tests/agents.test.ts, tests/launch-gate.test.ts).
        connectors: { tracker: { kind: "tracker", provider: "stub", enabled: true, mcp: { transport: "stdio", command: "true" }, capabilities: { "tracker.issue.get": ["get_issue"], "tracker.issue.list": ["list_issues"] } } },
      }),
    );
    // Stub CLIs first on PATH: they record how they were started and play back a finished log.
    const stubBin = path.join(tmp, "bin");
    const stubOut = path.join(tmp, "stub-out");
    fs.mkdirSync(stubBin, { recursive: true });
    fs.mkdirSync(stubOut, { recursive: true });
    fs.writeFileSync(
      path.join(stubBin, "stub.cjs"),
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        "const e = process.env;",
        'fs.writeFileSync(path.join(e.STUB_OUT, e.SWARM_RUN_ID + ".json"), JSON.stringify({ argv: process.argv.slice(2), env: e }));',
        // The run for E2E-3 dies without a final result (an interrupted run).
        'const fail = process.argv.includes("step E2E-3");',
        'process.stdout.write(fs.readFileSync(path.join(e.STUB_FIXTURES, fail ? "killed.log" : "done.log")));',
        "process.exit(fail ? 1 : 0);",
      ].join("\n"),
    );
    for (const cli of ["claude", "codex"]) fs.writeFileSync(path.join(stubBin, cli), `#!/bin/sh\nexec "${process.execPath}" "${path.join(stubBin, "stub.cjs")}" "$@"\n`, { mode: 0o755 });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: [stubBin, process.env.PATH].join(path.delimiter),
      ...dataDir(root),
      STUB_OUT: stubOut,
      STUB_FIXTURES: path.join(HERE, "fixtures"),
    };
    // Whatever the shell running the test carries must not leak into the assertions.
    delete env.SWARM_RUN_ID;
    delete env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS;
    const engine = (args: string[], input = "") => {
      const r = spawnSync("npx", ["tsx", "engine/cli.ts", ...args], { cwd: REPO, env, input, encoding: "utf8" });
      assert.equal(r.status, 0, `engine ${args.join(" ")}: ${r.stderr}`);
      return JSON.parse(r.stdout);
    };
    const issue = (key: string) => ({ key, title: `Issue ${key}`, source: "assigned" });
    same(engine(["reconcile"], JSON.stringify(["E2E-1", "E2E-2", "E2E-3", "E2E-4", "E2E-5"].map(issue))).created.length, 5, "five features on the board");
    engine(["set-stage", "E2E-2", "implementing", "--by", "test", "--force"]);
    engine(["set-stage", "E2E-4", "awaiting_approval", "--by", "test", "--force"]);
    engine(["set-stage", "E2E-5", "analyzing_metrics", "--by", "test", "--force"]);
    const next = engine(["next"]) as NextRow[];
    same(
      next.map((r) => [r.key, r.nextAgent]),
      [["E2E-1", "feature-analyst"], ["E2E-2", "code-reviewer"], ["E2E-3", "feature-analyst"], ["E2E-4", null], ["E2E-5", null]],
      "`engine/cli.ts next` takes the stage → agent map from config",
    );

    const { RunRegistry, pushGuardBin, pushGuardHooks, pushGuardEnv } = await import("../ui/server/runs.ts");
    const registry = new RunRegistry(swarmDir, REPO, env);
    const ended: RunRecord[] = [];
    const realLaunch = registry.launch.bind(registry);
    const allEnds: string[] = [];
    registry.onRunEnd((r) => void allEnds.push(r.name));
    const launcher: Launcher = {
      isRunning: (n) => registry.isRunning(n),
      running: () => registry.running(),
      isLive: (r) => registry.isLive(r),
      onRunEnd: (fn) => registry.onRunEnd(fn),
      launch: (o) => realLaunch({ ...o, onExit: (r) => (ended.push(r), o.onExit?.(r)) }),
    };
    let maxSteps = 0;
    const watch = setInterval(() => (maxSteps = Math.max(maxSteps, registry.running().filter((r) => r.kind === "step").length)), 5);
    const dispatcher = new LifecycleDispatcher({
      cli: engineCli("engine/cli.ts", { cwd: REPO, env }),
      launcher,
      maxConcurrent: () => config.maxConcurrentStepsOf(config.loadConfig({ root })),
      discovery: () => DISCOVERY,
      step: spec,
      log,
    });
    const summary = await dispatcher.tick();
    await dispatcher.idle();
    clearInterval(watch);
    same(summary.discovery, "done", "the discovery run ran first and ended");
    same(summary.dispatched.length + summary.queued.length, 3, "three features had a next agent");
    ok(summary.dispatched.length <= 2 && maxSteps <= 2, "at most runs.maxConcurrentSteps step runs at a time");
    same(ended.map((r) => r.name).sort(), ["discovery", "step:E2E-1", "step:E2E-2", "step:E2E-3"], "one run per feature with a next agent; none for the gated and the agent-less one");
    const byName = new Map(ended.map((r) => [r.name, r]));
    same(byName.get("step:E2E-3")!.status, "interrupted", "the run that died is recorded as interrupted");
    same(byName.get("step:E2E-1")!.status, "done", "…and the others finished");
    same(byName.get("step:E2E-2")!.agentDef, "code-reviewer", "the configured agent's definition is what the run starts with");
    const seen = (name: string) => JSON.parse(fs.readFileSync(path.join(stubOut, `${byName.get(name)!.id}.json`), "utf8")) as { argv: string[]; env: Record<string, string> };
    const s1 = seen("step:E2E-1");
    same(s1.argv[s1.argv.indexOf("--agent") + 1], "feature-analyst", "the harness is started with --agent <the stage's agent>");
    same(seen("discovery").argv[seen("discovery").argv.indexOf("--agent") + 1], "tracker-discovery", "discovery runs as its own small agent");
    same(s1.env.PATH.split(path.delimiter)[0], pushGuardBin(REPO), "the push guard's git wrapper is first on PATH for every run");
    same(s1.env.SWARM_PROTECTED_BRANCHES, "trunk", "configured default branches reach the guard");
    const n = Number(s1.env.GIT_CONFIG_COUNT) - 1;
    same([s1.env[`GIT_CONFIG_KEY_${n}`], s1.env[`GIT_CONFIG_VALUE_${n}`]], ["core.hooksPath", pushGuardHooks(REPO)], "git's hooks path is the guard's hooks for every run — the layer that does not depend on PATH");
    same(allEnds.slice().sort(), ["discovery", "step:E2E-1", "step:E2E-2", "step:E2E-3"], "the registry reports the end of every run to its listeners");

    // A step run nobody passed an onExit for (Trigger, recovery) is reported too.
    const manual = registry.launch({ name: "step:E2E-9", kind: "step", label: "Manual", agent: "feature-analyst", prompt: "manual" });
    ok(manual, "a run launched straight on the registry");
    for (let i = 0; i < 400 && !allEnds.includes("step:E2E-9"); i++) await new Promise((r) => setTimeout(r, 25));
    ok(allEnds.includes("step:E2E-9"), "…ends with a registry-level event, which is what frees its slot in the dispatcher");

    // An agent id with no definition file: the harness says so (the server refuses to dispatch to it).
    const { getHarness } = await import("../ui/server/harness/index.ts");
    const ctx = { swarmDir, repoDir: REPO };
    same(getHarness().hasAgentDefinition(ctx, "feature-analyst"), true, "a shipped agent has a definition");
    same(getHarness().hasAgentDefinition(ctx, "my-coder"), false, "a made-up agent id has none");
    same(getHarness().hasAgentDefinition(ctx, "../../etc/passwd"), false, "…and an id is never a path");
    same("CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS" in s1.env, false, "no agent-teams flag");
    ok(/^[0-9a-f]{8}$/.test(s1.env.SWARM_RUN_ID), "the run id reaches the run (leases)");

    // pushGuardEnv on its own.
    const guarded = pushGuardEnv(swarmDir, REPO, { PATH: `/usr/bin:${pushGuardBin(REPO)}:/bin` });
    same(guarded.PATH, [pushGuardBin(REPO), "/usr/bin", "/bin"].join(path.delimiter), "the wrapper is moved to the front, once");
    same([guarded.GIT_CONFIG_COUNT, guarded.GIT_CONFIG_KEY_0, guarded.GIT_CONFIG_VALUE_0], ["1", "core.hooksPath", pushGuardHooks(REPO)], "core.hooksPath points at the guard's hooks");
    const stacked = pushGuardEnv(swarmDir, REPO, { PATH: "/usr/bin", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "x", GIT_CONFIG_KEY_1: "core.hooksPath", GIT_CONFIG_VALUE_1: "/elsewhere" });
    same([stacked.GIT_CONFIG_COUNT, stacked.GIT_CONFIG_KEY_2, stacked.GIT_CONFIG_VALUE_2, stacked.GIT_CONFIG_KEY_0], ["3", "core.hooksPath", pushGuardHooks(REPO), "user.name"], "config already in the environment is kept; the guard's entry comes last, so it wins");
    same(pushGuardEnv(swarmDir, path.join(tmp, "no-guard-here"), { PATH: "/usr/bin" }), { PATH: "/usr/bin" }, "a checkout without the guard: env unchanged");
    fs.writeFileSync(path.join(swarmDir, "config.json"), JSON.stringify({ version: 6, runs: { pushGuard: false } }));
    same(pushGuardEnv(swarmDir, REPO, { PATH: "/usr/bin" }), { PATH: "/usr/bin" }, "runs.pushGuard: false switches it off");
  }

  // --- the prompts and commands no longer rely on agent teams ----------------------
  {
    const read = (f: string) => fs.readFileSync(path.join(REPO, f), "utf8");
    const lifecycle = ["feature-analyst", "feature-implementer", "code-reviewer", "testing-agent", "pr-manager", "release-tester", "metrics-analyst", "tracker-discovery", "tracker-sync"];
    for (const a of lifecycle) {
      const text = read(`agents/${a}.md`);
      ok(!/SendMessage|TeamCreate|teammate/.test(text), `${a}: no agent-team hand-off`);
      ok(!/^abilities:.*\bsubagents\b/m.test(text), `${a}: no subagent ability`);
    }
    ok(!fs.existsSync(path.join(REPO, "agents/swarm-orchestrator.md")), "the LLM orchestrator is gone");
    // The core commands, and the commands of whatever packs this checkout has.
    const packCommands = fs.existsSync(path.join(REPO, "packs"))
      ? fs.readdirSync(path.join(REPO, "packs")).flatMap((p) => {
          const dir = path.join(REPO, "packs", p, "commands");
          return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => `packs/${p}/commands/${f.slice(0, -3)}`) : [];
        })
      : [];
    for (const c of ["commands/swarm-tick", "commands/swarm-init", "commands/swarm-poll-setup", ...packCommands]) {
      ok(!/SendMessage|TeamCreate|CronCreate|subagent_type|swarm-orchestrator/.test(read(`${c}.md`)), `${c}: no LLM orchestration`);
    }
    ok(!/AGENT_TEAMS/.test(read("ui/server/harness/claude-code.ts")), "the adapter does not switch agent teams on");
  }

  finished = true;
  console.log(`ok — ${checks} checks`);
}

main()
  .then(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
  })
  .catch((err) => {
    finished = true;
    console.error(err?.stack ?? err);
    console.error(`(sandbox kept at ${tmp})`);
    process.exit(1);
  });
