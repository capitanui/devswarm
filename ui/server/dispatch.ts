/**
 * Server-side dispatch — the deterministic loops that replace the LLM
 * orchestrator.
 *
 * Before, a "tick" was one agent run that discovered tracker issues and then
 * dispatched the specialists as subagents inside its own session; the passes
 * of the optional modules worked the same way. Here the server drives the sequence itself and
 * every specialist is its own harness run (through RunRegistry and the harness
 * adapter), so no harness feature beyond "run one agent" is needed, and cost,
 * logs and resume are per specialist.
 *
 *   Lifecycle tick (LifecycleDispatcher.tick):
 *     1. one small discovery run — an agent, because external systems are
 *        reached through MCP only; it lists tracker issues and pipes them to
 *        `engine/cli.ts reconcile`;
 *     2. `apply-intents`, pending tracker write-backs, `next`;
 *     3. one `step:<KEY>` run per row with a next agent, at most
 *        `runs.maxConcurrentSteps` at a time. The rest wait in a queue and
 *        start as step runs finish — whatever way they finish and whoever
 *        started them (the tick, the Trigger button, recovery, a run adopted
 *        after a restart): the registry reports every run's end.
 *
 *   A module's pass (built by the module from the parts below: PassDeps,
 *   stepRows, runEach, singleFlight): the pass sequence (apply intents → scan
 *   if due → per-item agents, within the per-pass caps) with one run per agent
 *   step, one at a time.
 *
 * The engine state is the hand-off between runs: an agent writes its result
 * through the engine CLI and the next `next` says who goes on. A feature is
 * dispatched at most once per tick; the stage it moves to is picked up by the
 * next tick. Leases work as before (`next` reports a leased feature as in
 * progress), and single-flight is per `step:<KEY>` run name.
 *
 * Nothing here talks to a harness or to the engine directly: both come in as
 * dependencies, so the loops are tested with fakes (tests/dispatch.test.ts).
 */
import { execFile } from "node:child_process";

import type { StartedBy } from "../../engine/automation.ts";
import type { LaunchOptions, RunKind, RunRecord, RunStatus, RunTarget } from "./runs.ts";

/**
 * An engine CLI as a function: runs `npx tsx <script> <args>` in the repo
 * checkout and returns its JSON output. Rejects when the command fails or
 * prints something that is not JSON.
 */
/**
 * What an engine command said when it failed: the last line of its stderr
 * that is its own. The command is started through the package runner, which
 * may add lines of its own after it ("npm notice …", "npm warn …"): those
 * are not the reason.
 */
export function cliFailure(stderr: string): string | undefined {
  const lines = String(stderr ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const own = lines.filter((l) => !/^npm (notice|warn|WARN|info|http|verb|timing)\b/.test(l));
  return (own.length ? own : lines).pop();
}

export function engineCli(script: string, opts: { cwd: string; env: NodeJS.ProcessEnv }): (args: string[]) => Promise<unknown> {
  return (args) =>
    new Promise((resolve, reject) => {
      execFile("npx", ["tsx", script, ...args], { cwd: opts.cwd, env: opts.env, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`${script} ${args[0]}: ${cliFailure(String(stderr || err.message))}`));
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error(`${script} ${args[0]}: output is not JSON`));
        }
      });
    });
}

/** The part of RunRegistry the loops use. */
export interface Launcher {
  launch(o: LaunchOptions): RunRecord | null;
  isRunning(name: string): boolean;
  running(): RunRecord[];
  /** Whether a recorded run is really still going (its process is alive). Absent = trust `running()`. */
  isLive?(run: RunRecord): boolean;
  /** Subscribe to the end of every run, whoever launched it. */
  onRunEnd?(fn: (run: RunRecord) => void): void;
  /** Why the last launch of an agent was refused (the missing-capability policy), if it was. */
  lastRefusal?(agent: string): string | undefined;
}

/** One agent run to start. */
export interface StepSpec {
  /** Single-flight name. */
  name: string;
  kind: RunKind;
  label: string;
  agent: string;
  prompt: string;
  model?: string;
  target?: RunTarget;
  stage?: string;
  /** The stage's own cost cap, when the workflow sets one. */
  budgetUsd?: number;
  /** Who or what starts it (the run record says). */
  startedBy?: StartedBy;
}

export interface StepResult {
  /** False when a run with the same name was already going (nothing started). */
  launched: boolean;
  /** How the run ended; "timeout" when the wait gave up (the run itself goes on). */
  status?: RunStatus | "timeout";
  run?: RunRecord;
}

/** Start a run and resolve when it has ended. Never rejects. */
export function runAndWait(launcher: Launcher, spec: StepSpec, timeoutMs = 0): Promise<StepResult> {
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    let started: RunRecord | null = null;
    try {
      started = launcher.launch({
        ...spec,
        onExit: (run) => {
          if (timer) clearTimeout(timer);
          resolve({ launched: true, status: run.status, run });
        },
      });
    } catch {
      started = null;
    }
    if (!started) return resolve({ launched: false });
    if (timeoutMs > 0) {
      const run = started;
      timer = setTimeout(() => resolve({ launched: true, status: "timeout", run }), timeoutMs);
      timer.unref?.();
    }
  });
}

// ---------------------------------------------------------------------------
// Lifecycle tick
// ---------------------------------------------------------------------------

/** A row of `engine/cli.ts next`. */
export interface NextRow {
  key: string;
  stage: string;
  nextAgent: string | null;
  reason: string;
  /** Set when the stage's agent may not run: capabilities it requires that no connector provides (empty = its definition is not valid). */
  missing?: string[];
  /** The work item is in a stage the workflow does not have: a person has to move it. */
  orphaned?: true;
}

export interface LifecycleDeps {
  /** Run an engine CLI command and return its JSON output. Rejects when the command fails. */
  cli(args: string[]): Promise<unknown>;
  launcher: Launcher;
  /** Step runs allowed at the same time (config `runs.maxConcurrentSteps`); read on every dispatch. */
  maxConcurrent(): number;
  /** The discovery run, or null to skip discovery (no tracker configured). */
  discovery(): StepSpec | null;
  /** How long the tick waits for discovery before going on without it (ms; 0 = no limit). */
  discoveryTimeoutMs?: number;
  /** The run for one feature step, or null to refuse it (e.g. the stage's agent has no definition). */
  step(row: NextRow): StepSpec | null;
  /** Flush one feature's pending tracker write-back; returns whether a run started. */
  trackerSync?(key: string): boolean;
  /** Create the tracker issue for a local task; returns whether a run started. */
  issueCreate?(key: string): boolean;
  log(msg: string): void;
}

export interface TickSummary {
  /** "skipped", "already running", "not started" (the agent may not run with what is connected), or how the discovery run ended. */
  discovery: string;
  /** Intents applied by `apply-intents`. */
  applied: number;
  trackerSyncs: string[];
  /** Features a step run was started for during this call. */
  dispatched: string[];
  /** Features waiting for a free slot. */
  queued: string[];
  issueCreates: string[];
  /** Features whose agent may not run with what is connected (the reason is on the feature and in the log). */
  held: string[];
  errors: string[];
}

const stepName = (key: string) => `step:${key}`;

export class LifecycleDispatcher {
  /** Rows waiting for a free slot, in `next` order. */
  private queue: NextRow[] = [];
  private current: Promise<TickSummary> | null = null;
  /** Pump rounds asked for and not finished; they run one after the other. */
  private pumps = 0;
  private pumpChain: Promise<void> = Promise.resolve();
  /** Step runs this dispatcher started that have not ended yet. */
  private inFlight = new Set<string>();
  private idleWaiters: (() => void)[] = [];
  /** The summary of the tick that is dispatching, so every round going on meanwhile reports into it. */
  private tickSummary: TickSummary | null = null;
  /** Held features already reported, with the reason: each is logged once until it changes. */
  private heldReasons = new Map<string, string>();

  constructor(private readonly d: LifecycleDeps) {
    // Any step run that ends frees a slot — also one this dispatcher did not
    // start (Trigger, recovery, adopted after a restart). Without this, a
    // queue behind such a run would wait for the next tick.
    d.launcher.onRunEnd?.((run) => {
      if (run.kind === "step" && this.queue.length) void this.pump();
    });
  }

  /** Whether a tick is between its first step and its first round of dispatches. */
  get ticking(): boolean {
    return this.current !== null;
  }

  /** Keys waiting for a slot. */
  queued(): string[] {
    return this.queue.map((r) => r.key);
  }

  /**
   * Run one tick. Single-flight: a call while a tick is going returns that
   * tick's promise. Resolves after the first round of dispatches; queued
   * features start later, as running steps end.
   */
  tick(opts: { discover?: boolean } = {}): Promise<TickSummary> {
    if (this.current) return this.current;
    this.current = this.runTick(opts).finally(() => {
      this.current = null;
    });
    return this.current;
  }

  /** Resolves when nothing is queued and no step started here is still running. */
  idle(): Promise<void> {
    if (!this.queue.length && !this.inFlight.size && !this.pumps) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private async runTick(opts: { discover?: boolean }): Promise<TickSummary> {
    const d = this.d;
    const summary: TickSummary = { discovery: "skipped", applied: 0, trackerSyncs: [], dispatched: [], queued: [], issueCreates: [], held: [], errors: [] };
    const attempt = async <T>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await fn();
      } catch (err: any) {
        const msg = `${what} failed: ${String(err?.message ?? err).trim().split("\n").pop()}`;
        summary.errors.push(msg);
        d.log(msg);
        return undefined;
      }
    };

    // 1. Discovery. A failed or slow discovery never stops the tick: the board
    //    is then as the last successful discovery left it.
    const discovery = opts.discover === false ? null : d.discovery();
    if (discovery) {
      const res = await runAndWait(d.launcher, discovery, d.discoveryTimeoutMs ?? 0);
      const refused = res.launched || d.launcher.isRunning(discovery.name) ? undefined : d.launcher.lastRefusal?.(discovery.agent);
      summary.discovery = res.launched ? (res.status ?? "unknown") : refused ? "not started" : "already running";
      if (refused) d.log(`discovery not started — ${refused} — continuing with the current board`);
      if (res.launched && res.status !== "done") d.log(`discovery ${res.status}${res.run?.endReason ? ` (${res.run.endReason})` : ""} — continuing with the current board`);
      // What follows a discovery that ended cleanly (the backlog's pull-request check) is a rule "after tracker-discovery": the automation runtime starts it when the run ends.
    }

    // 2. Human decisions queued from the UI / CLI.
    const applied = await attempt("apply-intents", () => d.cli(["apply-intents"]));
    summary.applied = Array.isArray((applied as any)?.applied) ? (applied as any).applied.length : 0;

    // 3. Pending tracker write-backs: one small run per feature.
    if (d.trackerSync) {
      // Every pending one, the held ones too: whether it is written now, asked about or left is the write-back rule's to say (`d.trackerSync`).
      const pending = await attempt("tracker-pending", () => d.cli(["tracker-pending", "--all"]));
      for (const row of Array.isArray(pending) ? pending : []) {
        if (typeof row?.key === "string" && d.trackerSync(row.key)) summary.trackerSyncs.push(row.key);
      }
    }

    // 4. Who goes next. The queue is replaced: it is always the latest decision.
    const rows = await attempt("next", () => this.next());
    if (rows) {
      // Not dispatched because the agent may not run (a capability to connect, a broken definition): say so, once per reason.
      // … or because the item is in a stage the workflow does not have (a person has to move it).
      const held = rows.filter((r) => !r.nextAgent && (Array.isArray(r.missing) || r.orphaned === true));
      summary.held = held.map((r) => r.key);
      for (const r of held) {
        if (this.heldReasons.get(r.key) !== r.reason) d.log(`${r.key} (${r.stage}): not dispatched — ${r.reason}`);
      }
      this.heldReasons = new Map(held.map((r) => [r.key, r.reason]));
      this.queue = rows.filter((r) => r.nextAgent);
      this.tickSummary = summary;
      try {
        await this.pump(rows);
      } finally {
        this.tickSummary = null;
      }
      summary.queued = this.queued();
    }

    // 5. Local tasks waiting for a tracker issue. Creating it re-keys the
    //    feature, so never while a step holds it or is about to.
    if (d.issueCreate) {
      const creates = await attempt("issue-creates", () => d.cli(["issue-creates"]));
      const waiting = new Set(this.queued());
      for (const row of Array.isArray(creates) ? creates : []) {
        if (row?.ready !== true || typeof row.key !== "string") continue;
        if (waiting.has(row.key) || d.launcher.isRunning(stepName(row.key))) continue;
        if (d.issueCreate(row.key)) summary.issueCreates.push(row.key);
      }
    }

    d.log(
      `tick: discovery ${summary.discovery}, ${summary.applied} intent(s) applied, ${summary.trackerSyncs.length} tracker sync(s), ` +
        `${summary.dispatched.length} step(s) dispatched${summary.dispatched.length ? ` (${summary.dispatched.join(", ")})` : ""}, ${summary.queued.length} queued` +
        (summary.held.length ? `, ${summary.held.length} held (${summary.held.join(", ")})` : "") +
        (summary.errors.length ? `, ${summary.errors.length} error(s)` : ""),
    );
    this.settle();
    return summary;
  }

  private async next(): Promise<NextRow[]> {
    const rows = await this.d.cli(["next"]);
    if (!Array.isArray(rows)) throw new Error("engine `next` did not print an array");
    return rows.filter((r): r is NextRow => !!r && typeof r.key === "string");
  }

  /** Step runs holding a slot: recorded as running and really alive (a dead run not yet swept holds none). */
  private runningSteps(): number {
    const { launcher } = this.d;
    return launcher.running().filter((r) => r.kind === "step" && (launcher.isLive ? launcher.isLive(r) : true)).length;
  }

  /**
   * Start queued steps while there are free slots. Rounds are serialised: each
   * call runs after the ones before it, and its promise resolves when its own
   * round is done — so a tick always gets its `fresh` rows used, also when a
   * round was going when it asked, and whatever is dispatched while a tick
   * waits for its round goes into that tick's summary.
   * `fresh` = rows of a `next` that was just taken (the tick's own); otherwise
   * `next` is asked again, so a feature that was gated, leased or moved on
   * since it was queued is dropped.
   */
  private pump(fresh?: NextRow[]): Promise<void> {
    this.pumps++;
    const round = this.pumpChain
      .then(() => this.pumpRound(fresh))
      .catch((err: any) => this.d.log(`dispatch failed: ${err?.message ?? err}`))
      .finally(() => {
        this.pumps--;
        this.settle();
      });
    this.pumpChain = round;
    return round;
  }

  private async pumpRound(fresh?: NextRow[]): Promise<void> {
    const cap = Math.max(1, Math.floor(this.d.maxConcurrent()) || 1);
    if (!this.queue.length || this.runningSteps() >= cap) return;
    let rows = fresh;
    if (!rows) {
      try {
        rows = await this.next();
      } catch (err: any) {
        this.d.log(`next failed: ${err?.message ?? err} — ${this.queue.length} queued step(s) wait for the next tick`);
        this.queue = [];
        return;
      }
    }
    const now = new Map(rows.map((r) => [r.key, r]));
    while (this.queue.length && this.runningSteps() < cap) {
      const key = this.queue.shift()!.key;
      const row = now.get(key);
      // Gated, blocked, finished or leased since it was queued: nothing to do.
      if (!row?.nextAgent) continue;
      // Single-flight per feature: a step (manual trigger, recovery, an earlier tick) is still going.
      if (this.d.launcher.isRunning(stepName(key))) continue;
      let run: RunRecord | null = null;
      try {
        const spec = this.d.step(row);
        // Refused (the reason is logged by whoever refused): the feature waits for a tick that can run it.
        if (!spec) continue;
        run = this.d.launcher.launch({ ...spec, onExit: () => this.stepEnded(key) });
      } catch (err: any) {
        this.d.log(`${key}: could not start ${row.nextAgent}: ${err?.message ?? err}`);
      }
      if (!run) continue;
      this.inFlight.add(key);
      const summary = this.tickSummary;
      summary?.dispatched.push(key);
      if (!summary) this.d.log(`${key}: dispatched ${row.nextAgent} (${row.stage}) from the queue`);
    }
  }

  /** A step run started here ended (done, failed, interrupted, stopped — it does not matter): its slot is free. */
  private stepEnded(key: string): void {
    this.inFlight.delete(key);
    void this.pump();
  }

  private settle(): void {
    if (this.queue.length || this.inFlight.size || this.pumps) return;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }
}

// ---------------------------------------------------------------------------
// Passes of the optional modules: the parts
// ---------------------------------------------------------------------------

export interface PassDeps {
  /** Run the pass's engine CLI and return its JSON output. Rejects when the command fails. */
  cli(args: string[]): Promise<unknown>;
  /** Start one agent run and wait for it to end. Never rejects. */
  run(spec: StepSpec): Promise<StepResult>;
  log(msg: string): void;
}

export interface PassSummary {
  /** Whether a scan ran, and whether it completed (the scout marked it). */
  scan: "not due" | "done" | "incomplete";
  /** Agent steps run, as "<agent>:<id>" (or just the agent for the scan steps). */
  steps: string[];
  /** Items left for the next pass because of a per-pass cap. */
  deferred: string[];
}

/** The rows of an engine `next` answer that are for one agent. */
export const stepRows = (rows: unknown, agent: string): any[] => (Array.isArray(rows) ? rows.filter((r) => r?.nextAgent === agent && typeof r.id === "string") : []);

/** Run steps one after the other; a step that fails or was already running does not stop the rest. */
export async function runEach(d: PassDeps, summary: PassSummary, specs: StepSpec[]): Promise<void> {
  for (const spec of specs) {
    const res = await d.run(spec);
    const id = spec.target?.key ? `${spec.agent}:${spec.target.key}` : spec.agent;
    if (!res.launched) {
      d.log(`${id}: not started (already running, or the agent may not run with what is connected) — skipped`);
      continue;
    }
    summary.steps.push(id);
    if (res.status !== "done") d.log(`${id}: run ended ${res.status}${res.run?.endReason ? ` (${res.run.endReason})` : ""}`);
  }
}

/**
 * Single-flight wrapper for a pass: a call while one is running returns null
 * (nothing started). A pass that throws is logged and frees the slot.
 */
export function singleFlight<T>(fn: () => Promise<T>, log: (msg: string) => void): { start(): Promise<T | undefined> | null; running(): boolean } {
  let current: Promise<T | undefined> | null = null;
  return {
    running: () => current !== null,
    start() {
      if (current) return null;
      current = fn()
        .catch((err) => {
          log(`pass failed: ${String(err?.message ?? err).trim().split("\n").pop()}`);
          return undefined;
        })
        .finally(() => {
          current = null;
        });
      return current;
    },
  };
}
