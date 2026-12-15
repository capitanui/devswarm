/**
 * The automation runtime: carries out the rules of config `automation`
 * (engine/automation.ts has the model; this file has the clock and the files).
 *
 *   Starters    Whatever can be started registers how (`registerStarter`): the
 *               server for its own jobs, each module for its jobs and agents.
 *               A starter is the same function the button calls.
 *   Triggers    A schedule is evaluated on one timer (`evaluate`); `after`
 *               chains run when a run ends (`runEnded` / `finished`); events
 *               are raised by whoever sees them (`emit`) or derived from the
 *               work items (`observeFeatures`); webhooks and Slack messages
 *               come in through the routes (./automation-routes.ts).
 *   Decisions   A point where a person decides registers what waits for it,
 *               how its policy reads an item, and what deciding does
 *               (`registerDecision`). `decide` goes through what waits.
 *   Record      Everything started or decided is appended to
 *               `.swarm/automation/log.jsonl` with the rule, what fired it
 *               and the conditions it read; what a rule remembers (its
 *               counters, whether it paused itself) is in `state.json` next
 *               to it. Neither holds a secret: a webhook's secret is a
 *               `${secret:NAME}` reference in the config and is resolved only
 *               to verify a call.
 *
 * Nothing here runs while `automation.paused` is set, a rule that is not
 * enabled does nothing, and a rule in dry run records what it would have
 * done. Starting something by hand never goes through this file.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  checkGuards,
  decisionRuleOf,
  effectiveRules,
  emptyRuleState,
  featureEvents,
  freshItems,
  hookItem,
  matchFilter,
  matchSlack,
  policyWords,
  rateLimited,
  resolvedSchedule,
  scheduleOpen,
  slackScopeNeeded,
  triggerWords,
  verifyHook,
  durationMs,
  guardWords,
  type AutomationConfig,
  type AutomationRecord,
  type Catalog,
  type Condition,
  type DecisionPoint,
  type EffectiveRule,
  type EngineEvent,
  type Evaluation,
  type ItemRef,
  type Guards,
  type RuleState,
  type SlackMessage,
  type StartedBy,
} from "../../engine/automation.ts";
import { readPauses, readRecords, writePause } from "../../engine/automation-store.ts";
import { withStarter } from "./started-by.ts";

export interface StartContext {
  rule: EffectiveRule;
  by: StartedBy;
  item?: ItemRef;
}

export interface StartResult {
  started: boolean;
  /** The run it started, when it is one run. */
  runId?: string;
  /** Why nothing was started (already running, nothing to do, not allowed by what is connected). */
  reason?: string;
}

/** `held` = the rule itself was not allowed to act (paused, a limit reached): what it was about is still to do. */
export type Attempt = StartResult & { outcome: AutomationRecord["outcome"]; held?: true };

export interface Starter {
  start(ctx: StartContext): Promise<StartResult> | StartResult;
  /** When it last ran (ms since 1970), read from what it wrote: a schedule is then due by that age, so a restart does not push it out. Absent: due by this process's own clock. */
  lastRunAt?(): Promise<number | undefined> | number | undefined;
  /** What its last run listed (review requests, pull requests): for `after` rules with `items`, and for `newItemEvent`. */
  items?(): Promise<ItemRef[]> | ItemRef[];
  /** The event raised for each item `items()` lists that was not listed before. */
  newItemEvent?: EngineEvent["event"];
  /** A rule "after <one of these>" is carried out by that job itself, as a step of it (`inline`): the runtime does not start it again when that job ends. */
  inlineAfter?: string[];
  /** Run names (registry single-flight names) that are runs of it, when they are not its agent's. */
  runNames?: Array<string | RegExp>;
  /** The person dismissed an "ask first" item about it: what was queued for that item is dropped (a tracker write-back is not written later by something else). */
  dismissed?(item: ItemRef | undefined): Promise<void> | void;
  /** The person said yes to an "ask first" item: before the start, mark what was held as released. */
  released?(item: ItemRef | undefined): Promise<void> | void;
}

export interface DecisionHandler {
  /** What waits for this decision now. */
  candidates(point: DecisionPoint): Promise<ItemRef[]> | ItemRef[];
  /** The policy on one item. `what` says what deciding would do, in words. */
  evaluate(point: DecisionPoint, item: ItemRef, rule: EffectiveRule): Promise<Evaluation & { what: string }> | (Evaluation & { what: string });
  /** Do it. Throws when it cannot. */
  perform(point: DecisionPoint, item: ItemRef, rule: EffectiveRule, by: StartedBy): Promise<{ runId?: string; what?: string }>;
  /** Take it back (only for a point declared reversible). */
  undo?(point: DecisionPoint, record: AutomationRecord): Promise<void>;
}

interface RunLike {
  id: string;
  name: string;
  agent?: string;
  status: string;
  target?: { type: string; key?: string };
  usage?: { costUsd?: number };
}

interface StoredRuleState extends RuleState {
  /** What the runs it started cost, per day ("YYYY-MM-DD"). */
  spend?: { day: string; usd: number };
  /** When it last attempted a start (schedule rules read by age: a run that writes nothing is not started again every evaluation). */
  attemptedAt?: number;
}

interface StoredState {
  rules: Record<string, StoredRuleState>;
  /** Decisions made (or recorded as a dry run): "<rule>|<item>|<version>" → when. */
  decided: Record<string, string>;
  /** Per startable: the items its last run listed, for `newItemEvent`. */
  listed: Record<string, Record<string, string>>;
  /** Webhook deliveries of the tolerance window (digest → when): a replay is refused after a restart too. */
  deliveries?: Record<string, number>;
}

export interface AutomationDeps {
  /** The data directory's `.swarm/`. */
  swarmDir: string;
  /** The automation block in effect (with the environment overrides), or null when the config cannot be read. */
  automation(): AutomationConfig | null;
  catalog(): Catalog;
  stageIds(): string[];
  log(msg: string): void;
  now?(): number;
  /** The work items, for the events derived from them. */
  features?(): Promise<any[]>;
  /** Write one entry of the audit log (who = the automation rule). `facts` = the conditions the rule evaluated, with their values. */
  audit?(entry: { action: string; target: Record<string, string>; ok: boolean; facts?: Condition[] }): void;
  /** Resolve a `${secret:NAME}` template to its value ("" when it cannot be read). */
  secret?(template: string): string;
  /** The scopes the Slack bot reported, when it is connected. */
  slackScopes?(): string[] | undefined;
  /** The member the Slack bot answers to (config `slack.user.id`, else the one the bot resolved and reported); undefined while the Slack module is off. */
  slackUser?(): string | undefined;
  /** What a startable or agent is called. */
  title?(id: string): string;
}

const DAY_MS = 864e5;

const MAX_LOG_LINES = 5000;
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export interface Explanation {
  rule: EffectiveRule;
  what: string;
  /** Would it act if its trigger fired now, and if not, the first reason. */
  ready: boolean;
  reasons: string[];
  conditions: Condition[];
  /** Decisions: each waiting item with its conditions. */
  items?: Array<{ key?: string; pass: boolean; what: string; conditions: Condition[]; already?: string }>;
  state: StoredRuleState;
  nextDueAt?: string;
  lastRecords: AutomationRecord[];
}

export class AutomationRuntime {
  private starters = new Map<string, Starter>();
  private decisions = new Map<string, DecisionHandler>();
  private state: StoredState = { rules: {}, decided: {}, listed: {} };
  private readonly dir: string;
  private readonly bootAt: number;
  /** Process-clock schedules: when each rule is next due, and the cadence that was computed from. */
  private nextAt = new Map<string, { at: number; everyMs: number }>();
  /** Runs this runtime started: run id → rule id and its single-flight key. */
  private started = new Map<string, { rule: string; flight?: string }>();
  private flights = new Map<string, Set<string>>();
  private seenHooks = new Map<string, number>();
  private hookCalls = new Map<string, number[]>();
  /** Calls that were not accepted, per id asked for (whether or not such a hook exists). */
  private hookRefusals = new Map<string, number[]>();
  /** Events raised through `fireSync` whose own job has not started yet (event|item → when): they are not raised again by a retry. */
  private raisedSync = new Map<string, number>();
  /** One pass at a time per decision point: what waits is read after the pass before it wrote what it decided. */
  private deciding = new Map<string, Promise<unknown>>();
  private prevFeatures: Map<string, any> | undefined;
  private timer: NodeJS.Timeout | null = null;
  private evaluating = false;
  private cache: { cfg: AutomationConfig; rules: EffectiveRule[] } | null = null;

  constructor(private d: AutomationDeps) {
    this.dir = path.join(d.swarmDir, "automation");
    this.bootAt = this.now();
    this.load();
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  // --- registration -------------------------------------------------------

  registerStarter(id: string, starter: Starter): void {
    this.starters.set(id, starter);
  }

  /** `point` is a decision point's id, or a prefix ending in ":" for a family of points ("gate:", "signoff:"). */
  registerDecision(point: string, handler: DecisionHandler): void {
    this.decisions.set(point, handler);
  }

  hasStarter(id: string): boolean {
    return this.starters.has(id);
  }

  private handlerOf(point: string): DecisionHandler | undefined {
    return this.decisions.get(point) ?? [...this.decisions.entries()].find(([k]) => k.endsWith(":") && point.startsWith(k))?.[1];
  }

  // --- config ---------------------------------------------------------------

  config(): AutomationConfig | null {
    return this.d.automation();
  }

  get paused(): boolean {
    return this.config()?.paused === true;
  }

  rules(): EffectiveRule[] {
    const cfg = this.config();
    if (!cfg) return [];
    if (this.cache?.cfg === cfg) return this.cache.rules;
    const rules = effectiveRules(cfg, this.d.catalog(), this.d.stageIds());
    this.cache = { cfg, rules };
    return rules;
  }

  /** Forget the computed rules (the catalog changed: a module or an agent came or went). */
  invalidate(): void {
    this.cache = null;
  }

  rule(id: string): EffectiveRule | undefined {
    return this.rules().find((r) => r.id === id);
  }

  /** The rule that starts `target` with a trigger of this kind, when one is in effect. */
  startRule(target: string, kind?: string): EffectiveRule | undefined {
    return this.rules().find((r) => r.does === "start" && r.target === target && r.enabled && !r.problems.length && (!kind || r.trigger?.kind === kind));
  }

  /** Whether the tick starts the agent of this stage itself (its stage rule is not set to manual). */
  stageAutomatic(stage: string): boolean {
    const r = this.rules().find((x) => x.target === `stage:${stage}`);
    return !r || (r.enabled && r.trigger?.kind !== "manual");
  }

  // --- state and record -----------------------------------------------------

  private load(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dir, "state.json"), "utf8"));
      this.state = { rules: raw.rules ?? {}, decided: raw.decided ?? {}, listed: raw.listed ?? {} };
      for (const [k, at] of Object.entries(raw.deliveries ?? {})) if (typeof at === "number") this.seenHooks.set(k, at);
    } catch {
      /* first run */
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const cutoff = this.now() - 30 * DAY_MS;
      // A decision the person took back ("<rule>|<item>|*") is kept for good: the rule does not take that item again later.
      for (const [k, at] of Object.entries(this.state.decided)) if (!k.endsWith("|*") && Date.parse(at) < cutoff) delete this.state.decided[k];
      this.state.deliveries = Object.fromEntries(this.seenHooks);
      const file = path.join(this.dir, "state.json");
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      fs.renameSync(tmp, file);
    } catch (err: any) {
      this.d.log(`could not save the automation state: ${err?.message ?? err}`);
    }
  }

  stateOf(rule: string): StoredRuleState {
    return (this.state.rules[rule] ??= emptyRuleState());
  }

  /**
   * The rules that are paused — by hand, or by themselves after failing in
   * a row. Kept in a file of its own (`paused.json`) and read each time, so
   * `engine/cli.ts automation pause|resume <rule>` takes effect in a running
   * server.
   */
  private pauses(): Record<string, { at: string; reason: string }> {
    return readPauses(this.d.swarmDir);
  }

  private setPause(id: string, entry: { at: string; reason: string } | null): void {
    writePause(this.d.swarmDir, id, entry);
  }

  /** What a rule remembers, with whether it is paused: for the views. */
  viewState(rule: string): StoredRuleState {
    const st = this.stateOf(rule);
    const pause = this.pauses()[rule];
    const { pausedAt: _a, pauseReason: _r, ...rest } = st;
    void _a;
    void _r;
    return pause ? { ...rest, pausedAt: pause.at, pauseReason: pause.reason } : rest;
  }

  private logFile(): string {
    return path.join(this.dir, "log.jsonl");
  }

  private append(r: Omit<AutomationRecord, "id" | "at">): AutomationRecord {
    const record: AutomationRecord = { id: randomUUID().slice(0, 12), at: new Date(this.now()).toISOString(), ...r };
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(this.logFile(), `${JSON.stringify(record)}\n`);
      const size = fs.statSync(this.logFile()).size;
      if (size > 4 * 1024 * 1024) this.rewrite(this.records().slice(-MAX_LOG_LINES / 2));
    } catch (err: any) {
      this.d.log(`could not record an automation entry: ${err?.message ?? err}`);
    }
    return record;
  }

  private rewrite(records: AutomationRecord[]): void {
    const tmp = `${this.logFile()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : ""));
    fs.renameSync(tmp, this.logFile());
  }

  /** What automation did, oldest first. */
  records(filter: { rule?: string; outcome?: string; since?: number; limit?: number } = {}): AutomationRecord[] {
    return readRecords(this.d.swarmDir, filter);
  }

  private updateRecord(id: string, patch: (r: AutomationRecord) => void): AutomationRecord | undefined {
    const all = this.records();
    const r = all.find((x) => x.id === id);
    if (!r) return undefined;
    patch(r);
    this.rewrite(all);
    return r;
  }

  private skip(rule: EffectiveRule, reason: string, by: StartedBy, item?: ItemRef, record = false): { started: false; reason: string } {
    const st = this.stateOf(rule.id);
    st.lastSkip = { at: new Date(this.now()).toISOString(), reason, count: st.lastSkip?.reason === reason ? st.lastSkip.count + 1 : 1 };
    if (record) this.append({ rule: rule.id, target: rule.target, outcome: "skipped", by, ...(item ? { item: { kind: item.kind, key: item.key } } : {}), what: `did not start ${this.title(rule.target)}`, reason });
    this.save();
    return { started: false, reason };
  }

  private title(id: string): string {
    return this.d.title?.(id) ?? id;
  }

  // --- the common checks ----------------------------------------------------

  /** Why a rule may not act now, in the order the checks are made. Empty = it may. */
  private blockers(rule: EffectiveRule): string[] {
    const out: string[] = [];
    const cfg = this.config();
    if (!cfg) return ["the config cannot be read"];
    if (cfg.paused) out.push("automation is paused");
    if (!rule.enabled) out.push("the rule is switched off");
    if (rule.problems.length) out.push(...rule.problems.map((p) => `the rule is not valid: ${p}`));
    const st = this.stateOf(rule.id);
    const pause = this.pauses()[rule.id];
    if (pause) out.push(`the rule is paused: ${pause.reason}`);
    const guard = checkGuards(rule.guards, {
      now: new Date(this.now()),
      state: st,
      spentTodayUsd: st.spend?.day === dayOf(this.now()) ? st.spend.usd : 0,
      busy: !!rule.guards?.singleFlight && (this.flights.get(rule.guards.singleFlight)?.size ?? 0) > 0,
    });
    if (!guard.ok && guard.reason) out.push(guard.reason);
    return out;
  }

  private fired(rule: EffectiveRule): void {
    const st = this.stateOf(rule.id);
    const now = this.now();
    st.fires = [...st.fires.filter((f) => now - Date.parse(f) < DAY_MS), new Date(now).toISOString()];
    st.lastFiredAt = new Date(now).toISOString();
    delete st.lastSkip;
  }

  private failed(rule: EffectiveRule, why: string): void {
    const st = this.stateOf(rule.id);
    const limit = this.config()?.failuresToPause ?? 3;
    const paused = !!this.pauses()[rule.id];
    // Resumed from outside this process (the CLI): the count starts again.
    if (!paused && st.failures >= limit) st.failures = 0;
    st.failures += 1;
    if (st.failures >= limit && !paused) {
      const reason = `it failed ${st.failures} times in a row (last: ${why})`;
      this.setPause(rule.id, { at: new Date(this.now()).toISOString(), reason });
      this.d.log(`rule ${rule.id} paused itself: ${reason}`);
      this.d.audit?.({ action: "automation rule paused itself", target: { rule: rule.id }, ok: true });
    }
    this.save();
  }

  // --- starting -------------------------------------------------------------

  /**
   * Carry out one start rule whose trigger fired. Every check, the dry run,
   * "ask first" and the record are here; the trigger kinds only decide when
   * this is called.
   */
  async attempt(rule: EffectiveRule, by: StartedBy, item?: ItemRef, opts: { recordSkips?: boolean } = {}): Promise<Attempt> {
    const early = this.before(rule, by, item, opts.recordSkips);
    if (early) return early;
    const starter = this.starters.get(rule.target) as Starter;
    try {
      return this.after(rule, by, item, await withStarter(by, () => starter.start({ rule, by, ...(item ? { item } : {}) })), opts.recordSkips);
    } catch (err: any) {
      return this.threw(rule, by, item, err);
    }
  }

  /**
   * `attempt` for a caller that needs the answer at once (a write-back queued
   * while a request is answered): the starter of `target` must start
   * synchronously. `handled` is false when no event rule is about this.
   */
  fireSync(target: string, e: EngineEvent): Attempt & { handled: boolean } {
    // The event is every rule's: those that start something else on it are carried out too (not awaited: this
    // caller needs its answer now). Once per occurrence: a caller that comes again for the same item because its
    // own job did not start (the tick, retrying a write-back that is held or whose run is going) raises nothing new.
    const mark = `${e.event}|${e.item.key ?? ""}`;
    const now = this.now();
    for (const [k, at] of this.raisedSync) if (now - at > 6 * 60 * 60_000) this.raisedSync.delete(k);
    if (!this.raisedSync.has(mark)) {
      this.raisedSync.set(mark, now);
      void this.emit(e, { exceptTarget: target }).catch((err) => this.d.log(`rules on ${e.event} failed: ${err?.message ?? err}`));
    }
    const res = this.fireOwn(target, e);
    // Its job started: what comes next for this item is a new occurrence.
    if (res.started) this.raisedSync.delete(mark);
    return res;
  }

  private fireOwn(target: string, e: EngineEvent): Attempt & { handled: boolean } {
    const rule = this.eventRule(target, e.event);
    if (!rule) return { handled: false, started: false, reason: `no rule starts ${target} on ${e.event}`, outcome: "skipped" };
    const by: StartedBy = { kind: "event", rule: rule.id, detail: e.event };
    if (!matchFilter(rule.trigger?.kind === "event" ? rule.trigger.filter : undefined, e.item.facts).pass) return { handled: true, started: false, reason: "the rule's filter does not match", outcome: "skipped" };
    const early = this.before(rule, by, e.item);
    if (early) return { handled: true, ...early };
    const starter = this.starters.get(rule.target) as Starter;
    try {
      const res = withStarter(by, () => starter.start({ rule, by, item: e.item }));
      return { handled: true, ...this.after(rule, by, e.item, typeof (res as Promise<StartResult>).then === "function" ? { started: true } : (res as StartResult)) };
    } catch (err: any) {
      return { handled: true, ...this.threw(rule, by, e.item, err) };
    }
  }

  /** The rule that starts `target` on an event: the one in effect, else the one that is there (so that "switched off" is the answer, not "no rule"). */
  private eventRule(target: string, event: string): EffectiveRule | undefined {
    const mine = this.rules().filter((r) => r.does === "start" && r.target === target && r.trigger?.kind === "event" && r.trigger.event === event);
    return mine.find((r) => r.enabled && !r.problems.length) ?? mine[0];
  }

  /**
   * An event whose own job is `target` (an interrupted run → recovery): carry out the rule that starts that job on
   * it, and say what came of it. `handled` is false when no rule is about this. The other rules on the event are
   * the caller's to raise (`emit` with `exceptTarget`), once, when the event happens.
   */
  async fire(target: string, e: EngineEvent): Promise<Attempt & { handled: boolean }> {
    const rule = this.eventRule(target, e.event);
    if (!rule) return { handled: false, started: false, reason: `no rule starts ${target} on ${e.event}`, outcome: "skipped" };
    if (!matchFilter(rule.trigger?.kind === "event" ? rule.trigger.filter : undefined, e.item.facts).pass) return { handled: true, started: false, reason: "the rule's filter does not match", outcome: "skipped" };
    return { handled: true, ...(await this.attempt(rule, { kind: "event", rule: rule.id, detail: e.event }, e.item)) };
  }

  private what(rule: EffectiveRule, item?: ItemRef): string {
    return `${this.title(rule.target)}${item?.key ? ` for ${item.key}` : ""}`;
  }

  /** Everything before the start itself. An answer = nothing is started; null = go on. */
  private before(rule: EffectiveRule, by: StartedBy, item?: ItemRef, recordSkips = false): Attempt | null {
    const blockers = this.blockers(rule);
    if (blockers.length) return { ...this.skip(rule, blockers[0], by, item, recordSkips), outcome: "skipped", held: true };
    const itemRef = item ? { item: { kind: item.kind, key: item.key } } : {};
    if (rule.dryRun) {
      this.fired(rule);
      this.append({ rule: rule.id, target: rule.target, outcome: "dry-run", by, ...itemRef, what: `would start ${this.what(rule, item)}` });
      this.save();
      return { started: false, reason: "dry run", outcome: "dry-run" };
    }
    if (rule.ask) {
      const open = this.records({ rule: rule.id, outcome: "asked" }).some((r) => !r.settled && r.item?.key === item?.key);
      if (!open) this.append({ rule: rule.id, target: rule.target, outcome: "asked", by, ...itemRef, what: `start ${this.what(rule, item)}` });
      return { started: false, reason: "waits for you in the Inbox (the rule asks first)", outcome: "asked" };
    }
    if (!this.starters.has(rule.target)) return { ...this.skip(rule, `nothing in this process can start '${rule.target}'`, by, item, recordSkips), outcome: "skipped" };
    return null;
  }

  private after(rule: EffectiveRule, by: StartedBy, item: ItemRef | undefined, res: StartResult, recordSkips = false): Attempt {
    if (!res.started) return { ...this.skip(rule, res.reason ?? "nothing was started", by, item, recordSkips), outcome: "skipped" };
    this.fired(rule);
    // Only a start that happened counts: one that found the job busy is tried again at the next evaluation.
    this.stateOf(rule.id).attemptedAt = this.now();
    if (res.runId) this.track(res.runId, rule);
    this.append({ rule: rule.id, target: rule.target, outcome: "started", by, ...(item ? { item: { kind: item.kind, key: item.key } } : {}), what: `started ${this.what(rule, item)}`, ...(res.runId ? { runId: res.runId } : {}) });
    this.save();
    return { ...res, outcome: "started" };
  }

  private threw(rule: EffectiveRule, by: StartedBy, item: ItemRef | undefined, err: any): Attempt {
    const why = String(err?.message ?? err);
    this.append({ rule: rule.id, target: rule.target, outcome: "failed", by, ...(item ? { item: { kind: item.kind, key: item.key } } : {}), what: `start ${this.what(rule, item)}`, reason: why });
    this.failed(rule, why);
    return { started: false, reason: why, outcome: "failed" };
  }

  private track(runId: string, rule: EffectiveRule): void {
    const flight = rule.guards?.singleFlight;
    this.started.set(runId, { rule: rule.id, ...(flight ? { flight } : {}) });
    if (flight) this.flights.set(flight, (this.flights.get(flight) ?? new Set()).add(runId));
  }

  /**
   * For a job that carries out a step of its own which the model shows as a
   * rule "after <parent>" (the tick's discovery): may that step run now?
   * Records it like any start.
   */
  inline(target: string, parent: string): { run: boolean; by: StartedBy; reason?: string } {
    const rule = this.rules().find((r) => r.does === "start" && r.target === target && r.trigger?.kind === "after" && r.trigger.of.includes(parent));
    const by: StartedBy = { kind: "after", ...(rule ? { rule: rule.id } : {}), detail: `after ${parent}` };
    if (!rule) return { run: false, by, reason: `no rule starts ${target} after ${parent}` };
    // The parent was started by a person or by its own rule, which made the checks that concern the whole of it: pause included.
    const blockers = this.blockers(rule).filter((b) => b !== "automation is paused");
    if (blockers.length) {
      this.skip(rule, blockers[0], by);
      return { run: false, by, reason: blockers[0] };
    }
    if (rule.dryRun) {
      this.fired(rule);
      this.append({ rule: rule.id, target: rule.target, outcome: "dry-run", by, what: `would start ${this.what(rule)}` });
      this.save();
      return { run: false, by, reason: "dry run" };
    }
    if (rule.ask) {
      const open = this.records({ rule: rule.id, outcome: "asked" }).some((r) => !r.settled);
      if (!open) this.append({ rule: rule.id, target: rule.target, outcome: "asked", by, what: `start ${this.what(rule)}` });
      return { run: false, by, reason: "waits for you in the Inbox (the rule asks first)" };
    }
    this.fired(rule);
    this.save();
    return { run: true, by };
  }

  // --- schedules ------------------------------------------------------------

  /** When a schedule rule is next due (ms), by this process's clock or by the age of what it wrote. */
  private async dueAt(rule: EffectiveRule, everyMs: number): Promise<number> {
    const starter = this.starters.get(rule.target);
    if (starter?.lastRunAt) {
      const last = await starter.lastRunAt();
      const attempted = this.stateOf(rule.id).attemptedAt ?? 0;
      return Math.max(last === undefined ? 0 : last + everyMs, attempted ? attempted + everyMs : 0);
    }
    const cur = this.nextAt.get(rule.id);
    if (!cur || cur.everyMs !== everyMs) {
      // Armed for the first time: one cadence from boot. Added or changed later: one cadence from now (as a timer set again would be).
      const from = !cur && this.now() - this.bootAt < everyMs ? this.bootAt : this.now();
      const fresh = { at: from + everyMs, everyMs };
      this.nextAt.set(rule.id, fresh);
      return fresh.at;
    }
    return cur.at;
  }

  /** One pass over the schedule rules: start what is due. Also derives the events of the work items and goes through the decisions. */
  async evaluate(): Promise<void> {
    if (this.evaluating) return;
    this.evaluating = true;
    try {
      const cfg = this.config();
      if (!cfg) return;
      for (const rule of this.rules()) {
        if (rule.does !== "start" || !rule.enabled || rule.problems.length || rule.trigger?.kind !== "schedule") continue;
        const s = resolvedSchedule(rule.trigger, cfg.schedule);
        if (!(s.everyMs > 0)) continue;
        const now = this.now();
        const due = await this.dueAt(rule, s.everyMs);
        if (now < due) continue;
        const cur = this.nextAt.get(rule.id);
        if (cur) cur.at += s.everyMs * (Math.floor((now - cur.at) / s.everyMs) + 1);
        const by: StartedBy = { kind: "schedule", rule: rule.id };
        const open = scheduleOpen(rule.trigger, cfg.schedule, new Date(now));
        if (!open.open) {
          this.skip(rule, open.reason ?? "outside its schedule", by);
          continue;
        }
        // A job that is not a run (the tick) reports its end itself (`finished`).
        await this.attempt(rule, by);
      }
      await this.observeFeatures();
      await this.decideAll({ kind: "decision" });
    } catch (err: any) {
      this.d.log(`automation evaluation failed: ${err?.message ?? err}`);
    } finally {
      this.evaluating = false;
    }
  }

  /** Arm the evaluation timer. Its period follows the shortest cadence, so a short test cadence is met and a normal one costs nothing. */
  start(): void {
    this.stop();
    const cfg = this.config();
    let period = 15_000;
    if (cfg) {
      for (const r of this.rules()) {
        if (r.does !== "start" || !r.enabled || r.trigger?.kind !== "schedule") continue;
        const ms = resolvedSchedule(r.trigger, cfg.schedule).everyMs;
        if (ms > 0) period = Math.min(period, Math.max(200, Math.floor(ms / 4)));
      }
    }
    this.timer = setInterval(() => void this.evaluate(), period);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // --- after chains ---------------------------------------------------------

  private targetOfRun(run: RunLike): string | undefined {
    for (const [id, s] of this.starters) {
      if (s.runNames?.some((n) => (typeof n === "string" ? n === run.name : n.test(run.name)))) return id;
    }
    if (this.starters.has(run.name)) return run.name;
    return run.agent;
  }

  /** A run ended (the registry tells, whoever started it). */
  async runEnded(run: RunLike): Promise<void> {
    const mine = this.started.get(run.id);
    if (mine) {
      this.started.delete(run.id);
      if (mine.flight) this.flights.get(mine.flight)?.delete(run.id);
      const st = this.stateOf(mine.rule);
      const cost = run.usage?.costUsd ?? 0;
      if (cost > 0) {
        const day = dayOf(this.now());
        st.spend = { day, usd: (st.spend?.day === day ? st.spend.usd : 0) + cost };
      }
      const rule = this.rule(mine.rule);
      if (run.status === "done") st.failures = 0;
      else if (rule && run.status !== "stopped") this.failed(rule, `run ${run.id} ${run.status}`);
      this.save();
    }
    const target = this.targetOfRun(run);
    const item: ItemRef | undefined = run.target?.key ? { kind: run.target.type === "feature" ? "work-item" : run.target.type === "pr" ? "pull-request" : "none", key: run.target.key } : undefined;
    if (run.status === "done") {
      if (target) await this.finished(target, item);
    } else if (run.status === "failed") {
      await this.emit({ event: "run.failed", item: { kind: item?.kind ?? "none", ...(item?.key ? { key: item.key } : {}), facts: { agent: run.agent, run: run.id } }, detail: `run ${run.id} of ${run.agent ?? run.name} failed` });
    }
  }

  /**
   * `target` finished successfully: start what runs after it and go through
   * the decisions that follow it. `item` = what that run was about, handed
   * on to a rule without `items`.
   */
  async finished(target: string, item?: ItemRef): Promise<void> {
    const source = this.starters.get(target);
    let listed: ItemRef[] | undefined;
    if (source?.items) {
      try {
        listed = await source.items();
      } catch (err: any) {
        this.d.log(`could not list what ${target} reported: ${err?.message ?? err}`);
      }
    }
    if (listed && source?.newItemEvent) {
      const before = this.state.listed[target];
      this.state.listed[target] = Object.fromEntries(listed.filter((i) => i.key).map((i) => [i.key as string, String(i.facts?.version ?? "")]));
      // The first listing only records what is there: nothing that was already waiting is announced as new.
      if (before) for (const i of listed) if (i.key && !Object.prototype.hasOwnProperty.call(before, i.key)) await this.emit({ event: source.newItemEvent, item: i, detail: `${i.key} is new` });
      this.save();
    }
    for (const rule of this.rules()) {
      if (rule.does !== "start" || !rule.enabled || rule.problems.length || rule.trigger?.kind !== "after" || !rule.trigger.of.includes(target)) continue;
      if (this.starters.get(rule.target)?.inlineAfter?.includes(target)) continue;
      const by: StartedBy = { kind: "after", rule: rule.id, detail: `after ${target}` };
      if (rule.trigger.items) {
        const st = this.stateOf(rule.id);
        const fresh = freshItems(rule.trigger.items, listed ?? [], st);
        for (const i of fresh) {
          const res = await this.attempt(rule, by, i, { recordSkips: true });
          // Held back by a pause or a limit: it is not handled, so the next time the job finishes it is fresh again.
          if (res.held && i.key && st.seen) delete st.seen[i.key];
        }
        this.save();
      } else {
        await this.attempt(rule, by, item);
      }
    }
    // The decisions that follow it — and those on work items that follow no job in particular (a gate, a sign-off): whatever
    // just ended may have left an item waiting there, so it is decided now rather than at the next evaluation.
    for (const point of this.d.catalog().decisions) {
      if (point.after.includes(target) || (!point.after.length && point.item === "work-item")) await this.decide(point.id, { kind: "decision", detail: `after ${target}` });
    }
  }

  // --- events ---------------------------------------------------------------

  /** Raise an event: every rule in effect that listens to it is carried out. `exceptTarget` = the job the caller starts on this event itself (`fire`, `fireSync`). */
  async emit(e: EngineEvent, opts: { exceptTarget?: string } = {}): Promise<void> {
    for (const rule of this.rules()) {
      if (rule.does !== "start" || !rule.enabled || rule.problems.length || rule.trigger?.kind !== "event" || rule.trigger.event !== e.event) continue;
      if (opts.exceptTarget && rule.target === opts.exceptTarget) continue;
      if (!matchFilter(rule.trigger.filter, e.item.facts).pass) continue;
      await this.attempt(rule, { kind: "event", rule: rule.id, detail: e.event }, e.item.kind === "none" && !e.item.key ? undefined : e.item, { recordSkips: true });
    }
  }

  /** Compare the work items with the last reading and raise what changed. */
  async observeFeatures(): Promise<void> {
    if (!this.d.features) return;
    let list: any[];
    try {
      list = await this.d.features();
    } catch {
      return;
    }
    const events = featureEvents(this.prevFeatures, list);
    this.prevFeatures = new Map(list.map((f) => [f.key, JSON.parse(JSON.stringify({ key: f.key, stage: f.stage, questions: f.questions, gates: f.gates, work: f.work, dismissed: f.dismissed }))]));
    for (const e of events) await this.emit(e);
  }

  // --- webhooks and Slack ---------------------------------------------------

  async receiveHook(id: string, headers: Record<string, string | string[] | undefined>, rawBody: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const cfg = this.config();
    const hook = cfg && Object.prototype.hasOwnProperty.call(cfg.hooks, id) ? cfg.hooks[id] : undefined;
    // An unknown hook and a wrong signature answer alike: the route tells nobody which hooks exist.
    const now = this.now();
    const tooMany = { status: 429, body: { ok: false, error: "too many calls: try again in a minute" } };
    // A call that is not accepted is counted under the id it asked for, whether or not that hook exists, and apart
    // from the calls that are: a flood of them is slowed down, tells nobody which hooks exist, and takes nothing
    // from the limit of the sender that holds the secret.
    const refuse = (): { status: number; body: Record<string, unknown> } => {
      if (this.hookRefusals.size > 500) for (const [k, at] of this.hookRefusals) if (!at.some((t) => now - t < 60_000)) this.hookRefusals.delete(k);
      if (this.hookRefusals.size > 500) this.hookRefusals.clear();
      return rateLimited(this.hookRefusals, id.slice(0, 64), now) ? tooMany : { status: 401, body: { ok: false, error: "not accepted" } };
    };
    if (!hook) return refuse();
    // Who is calling is settled before anything else is said or counted.
    const verdict = verifyHook(hook, this.d.secret?.(hook.secret) ?? "", { headers, rawBody, now }, this.seenHooks);
    if (!verdict.ok && verdict.status === 401) return refuse();
    if (rateLimited(this.hookCalls, id, now)) {
      // Not received: the same delivery may be sent again once the minute is over.
      if (verdict.ok) this.seenHooks.delete(verdict.delivery);
      return tooMany;
    }
    if (!verdict.ok) return { status: verdict.status, body: { ok: false, error: verdict.error } };
    this.save();
    let body: unknown = {};
    if (rawBody.trim()) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        return { status: 400, body: { ok: false, error: "the body is not JSON" } };
      }
    }
    const item = hookItem(hook, body);
    const results: Array<{ rule: string; outcome: string; reason?: string }> = [];
    for (const rule of this.rules()) {
      if (rule.does !== "start" || rule.trigger?.kind !== "webhook" || rule.trigger.hook !== id) continue;
      if (!rule.enabled) {
        results.push({ rule: rule.id, outcome: "skipped", reason: "the rule is switched off" });
        continue;
      }
      const res = await this.attempt(rule, { kind: "webhook", rule: rule.id, detail: id }, item.kind === "none" ? undefined : item, { recordSkips: true });
      results.push({ rule: rule.id, outcome: res.outcome, ...(res.reason ? { reason: res.reason } : {}) });
    }
    return { status: 202, body: { ok: true, results } };
  }

  /** A Slack message or slash-command argument: start the rules it matches. */
  async slackMessage(m: SlackMessage): Promise<Array<{ rule: string; outcome: string; reason?: string; what: string }>> {
    const out: Array<{ rule: string; outcome: string; reason?: string; what: string }> = [];
    // Only the one member the bot answers to, and only while the Slack module is on (then that member is known).
    const allowed = this.d.slackUser?.();
    if (!allowed || m.user !== allowed) return out;
    for (const rule of this.rules()) {
      if (rule.does !== "start" || rule.trigger?.kind !== "slack" || !rule.enabled) continue;
      const hit = matchSlack(rule.trigger, m);
      if (!hit.match) continue;
      const startable = this.d.catalog().startables.find((s) => s.id === rule.target);
      const item: ItemRef | undefined = hit.arg && startable && startable.item !== "none" ? { kind: startable.item, key: hit.arg.split(/\s+/)[0] } : undefined;
      const res = await this.attempt(rule, { kind: "slack", rule: rule.id, detail: m.channel === "dm" ? "direct message" : m.channel }, item, { recordSkips: true });
      out.push({ rule: rule.id, outcome: res.outcome, ...(res.reason ? { reason: res.reason } : {}), what: `${this.title(rule.target)}${item?.key ? ` for ${item.key}` : ""}` });
    }
    return out;
  }

  // --- decisions ------------------------------------------------------------

  private pointOf(id: string): DecisionPoint | undefined {
    return this.d.catalog().decisions.find((p) => p.id === id);
  }

  async decideAll(by: StartedBy): Promise<void> {
    for (const rule of this.rules()) if (rule.does === "decide" && rule.enabled && !rule.problems.length) await this.decide(rule.target, by);
  }

  /**
   * Go through what waits for one decision and decide what its policy passes. One pass at a time per point: a
   * second caller (a run that ended, the timer, a list that changed) waits for the first, and then finds what it
   * decided already written down — nothing is decided twice.
   */
  decide(pointId: string, by: StartedBy): Promise<AutomationRecord[]> {
    const before = this.deciding.get(pointId) ?? Promise.resolve();
    const mine = before.catch(() => undefined).then(() => this.decideOnce(pointId, by));
    const tail = mine.catch(() => undefined);
    this.deciding.set(pointId, tail);
    void tail.then(() => {
      if (this.deciding.get(pointId) === tail) this.deciding.delete(pointId);
    });
    return mine;
  }

  private async decideOnce(pointId: string, by: StartedBy): Promise<AutomationRecord[]> {
    const made: AutomationRecord[] = [];
    const point = this.pointOf(pointId);
    const rule = decisionRuleOf(this.rules(), pointId);
    const handler = this.handlerOf(pointId);
    if (!point || !rule || !handler || !rule.enabled || rule.problems.length) return made;
    if (this.paused) return made;
    let items: ItemRef[];
    try {
      items = await handler.candidates(point);
    } catch (err: any) {
      this.d.log(`could not list what waits for ${pointId}: ${err?.message ?? err}`);
      return made;
    }
    const who: StartedBy = { kind: "decision", rule: rule.id, ...(by.detail ? { detail: by.detail } : {}) };
    for (const item of items) {
      const dedupe = `${rule.id}|${item.key ?? ""}|${String(item.facts?.version ?? "")}`;
      // A dry run is noted apart: once the rule is switched to act, what it only recorded is decided for real.
      const dry = `dry|${dedupe}`;
      const asked = `ask|${dedupe}`;
      if (this.state.decided[rule.dryRun ? dry : rule.ask ? asked : dedupe] || this.state.decided[dedupe]) continue;
      // A decision the person took back stays theirs.
      if (this.state.decided[`${rule.id}|${item.key ?? ""}|*`]) continue;
      let ev: Evaluation & { what: string };
      try {
        ev = await handler.evaluate(point, item, rule);
      } catch (err: any) {
        this.d.log(`could not evaluate ${pointId} for ${item.key}: ${err?.message ?? err}`);
        continue;
      }
      if (!ev.pass) continue;
      const blockers = this.blockers(rule);
      if (blockers.length) {
        this.skip(rule, blockers[0], who, item);
        break;
      }
      const base = { rule: rule.id, target: rule.target, by: who, item: { kind: item.kind, key: item.key }, facts: ev.conditions };
      if (rule.dryRun) {
        this.state.decided[dry] = new Date(this.now()).toISOString();
        this.fired(rule);
        made.push(this.append({ ...base, outcome: "dry-run", what: `would ${ev.what}` }));
        this.save();
        continue;
      }
      if (rule.ask) {
        // Ask first: the policy passed, and the person makes the decision from the Inbox (or dismisses it). Asked once per version of the item.
        this.state.decided[asked] = new Date(this.now()).toISOString();
        made.push(this.append({ ...base, outcome: "asked", what: ev.what }));
        this.save();
        continue;
      }
      // Noted before it is carried out, too: whatever else looks while this is under way finds it taken.
      this.state.decided[dedupe] = new Date(this.now()).toISOString();
      try {
        const res = await withStarter(who, () => handler.perform(point, item, rule, who));
        this.state.decided[dedupe] = new Date(this.now()).toISOString();
        this.fired(rule);
        this.stateOf(rule.id).failures = 0;
        if (res.runId) this.track(res.runId, rule);
        made.push(
          this.append({
            ...base,
            outcome: "decided",
            what: res.what ?? ev.what,
            ...(res.runId ? { runId: res.runId } : {}),
            undo: point.reversible && handler.undo ? { possible: true } : { possible: false, note: point.irreversibleNote ?? "This cannot be undone from here." },
          }),
        );
        this.d.audit?.({ action: `automatic decision ${point.id}`, target: { rule: rule.id, ...(item.key ? { item: item.key } : {}) }, ok: true, facts: ev.conditions });
      } catch (err: any) {
        const why = String(err?.message ?? err);
        // It was not done: the item is looked at again next time (until the rule pauses itself).
        delete this.state.decided[dedupe];
        made.push(this.append({ ...base, outcome: "failed", what: ev.what, reason: why }));
        this.d.audit?.({ action: `automatic decision ${point.id}`, target: { rule: rule.id, ...(item.key ? { item: item.key } : {}) }, ok: false, facts: ev.conditions });
        this.failed(rule, why);
      }
      this.save();
    }
    return made;
  }

  /** Take back an automatic decision. */
  async undo(recordId: string): Promise<{ ok: boolean; error?: string; record?: AutomationRecord }> {
    const record = this.records().find((r) => r.id === recordId);
    if (!record || record.outcome !== "decided") return { ok: false, error: "there is no such automatic decision" };
    if (record.undo?.doneAt) return { ok: false, error: "it was already undone" };
    const point = this.pointOf(record.target);
    const handler = this.handlerOf(record.target);
    if (!record.undo?.possible || !point || !handler?.undo) return { ok: false, error: record.undo?.note ?? "this cannot be undone" };
    try {
      await handler.undo(point, record);
    } catch (err: any) {
      return { ok: false, error: String(err?.message ?? err) };
    }
    this.state.decided[`${record.rule}|${record.item?.key ?? ""}|*`] = new Date(this.now()).toISOString();
    this.save();
    const updated = this.updateRecord(recordId, (r) => void (r.undo = { possible: true, doneAt: new Date(this.now()).toISOString() }));
    this.d.audit?.({ action: `undo of automatic decision ${record.target}`, target: { rule: record.rule, ...(record.item?.key ? { item: record.item.key } : {}) }, ok: true });
    return { ok: true, record: updated };
  }

  /** Settle an "ask first" record: run it now, or dismiss it. */
  async settle(recordId: string, how: "run" | "dismissed"): Promise<{ ok: boolean; error?: string; started?: boolean; reason?: string }> {
    const record = this.records().find((r) => r.id === recordId);
    if (!record || record.outcome !== "asked" || record.settled) return { ok: false, error: "nothing is waiting under that id" };
    let res: StartResult = { started: false };
    const item: ItemRef | undefined = record.item ? { kind: record.item.kind, key: record.item.key } : undefined;
    const person: StartedBy = { kind: "person", rule: record.rule, detail: "approved in the Inbox" };
    const point = this.pointOf(record.target);
    if (point) {
      // A decision the rule asked about: made now, by the person, exactly as the rule would have made it.
      if (how === "run") {
        const handler = this.handlerOf(record.target);
        const rule = this.rule(record.rule);
        if (!handler || !rule || !item) return { ok: false, error: `'${record.target}' cannot be decided in this process` };
        try {
          const now = (await handler.candidates(point)).find((i) => i.key === item.key);
          if (!now) return { ok: false, error: `${item.key ?? "it"} no longer waits for this decision — dismiss the item` };
          const ev = await handler.evaluate(point, now, rule);
          if (!ev.pass) return { ok: false, error: `the policy no longer holds (${ev.conditions.find((c) => !c.ok)?.label ?? "a condition changed"}) — decide it by hand, or dismiss the item` };
          const done = await withStarter(person, () => handler.perform(point, now, rule, person));
          this.state.decided[`${rule.id}|${now.key ?? ""}|${String(now.facts?.version ?? "")}`] = new Date(this.now()).toISOString();
          this.save();
          this.d.audit?.({ action: `decision ${point.id} approved in the Inbox`, target: { rule: rule.id, ...(item.key ? { item: item.key } : {}) }, ok: true, facts: ev.conditions });
          res = { started: true, ...(done.runId ? { runId: done.runId } : {}) };
        } catch (err: any) {
          return { ok: false, error: String(err?.message ?? err) };
        }
      }
    } else {
      const starter = this.starters.get(record.target);
      if (how === "run") {
        const rule = this.rule(record.rule);
        if (!starter || !rule) return { ok: false, error: `'${record.target}' cannot be started in this process` };
        try {
          await starter.released?.(item);
          // The person said yes: it is their start, noted with the rule that asked.
          res = await withStarter(person, () => starter.start({ rule, by: { kind: "person", rule: rule.id }, ...(item ? { item } : {}) }));
        } catch (err: any) {
          return { ok: false, error: String(err?.message ?? err) };
        }
      } else {
        try {
          await starter?.dismissed?.(item);
        } catch (err: any) {
          return { ok: false, error: String(err?.message ?? err) };
        }
      }
    }
    this.updateRecord(recordId, (r) => void (r.settled = { at: new Date(this.now()).toISOString(), how }));
    return { ok: true, started: res.started, ...(res.reason ? { reason: res.reason } : {}) };
  }

  // --- pause ----------------------------------------------------------------

  pauseRule(id: string, reason = "paused by hand"): boolean {
    if (!this.rule(id)) return false;
    this.setPause(id, { at: new Date(this.now()).toISOString(), reason });
    return true;
  }

  resumeRule(id: string): boolean {
    if (!this.rule(id)) return false;
    this.setPause(id, null);
    this.stateOf(id).failures = 0;
    this.save();
    return true;
  }

  // --- explain --------------------------------------------------------------

  async explain(id: string, itemKey?: string): Promise<Explanation | undefined> {
    const rule = this.rule(id);
    const cfg = this.config();
    if (!rule || !cfg) return undefined;
    const st = this.viewState(id);
    const reasons = this.blockers(rule);
    const conditions: Condition[] = [
      { id: "automation", label: "automation is not paused", value: cfg.paused ? "paused" : "running", ok: !cfg.paused },
      { id: "enabled", label: "the rule is switched on", value: rule.enabled ? "on" : "off", ok: rule.enabled },
      { id: "valid", label: "the rule is valid", value: rule.problems.length ? rule.problems.join("; ") : "valid", ok: !rule.problems.length },
      { id: "notPaused", label: "the rule has not paused itself", value: st.pausedAt ? (st.pauseReason ?? "paused") : `${st.failures} failure(s) in a row`, ok: !st.pausedAt },
    ];
    // Each guard by itself: which one holds the rule back is then plain.
    for (const [k, v] of Object.entries(rule.guards ?? {})) {
      const one = { [k]: v } as Guards;
      const words = guardWords(one)[0];
      if (!words) continue;
      const check = checkGuards(one, {
        now: new Date(this.now()),
        state: this.stateOf(rule.id),
        spentTodayUsd: st.spend?.day === dayOf(this.now()) ? st.spend.usd : 0,
        busy: k === "singleFlight" && (this.flights.get(String(v))?.size ?? 0) > 0,
      });
      conditions.push({ id: `guard:${k}`, label: `limit: ${words}`, value: check.ok ? "within it" : (check.reason ?? "reached"), ok: check.ok });
    }
    const out: Explanation = { rule, what: "", ready: reasons.length === 0, reasons, conditions, state: st, lastRecords: this.records({ rule: id, limit: 10 }) };
    if (rule.does === "start") {
      out.what = triggerWords(rule.trigger, cfg.schedule, (x) => this.title(x));
      if (!this.starters.has(rule.target) && !rule.target.startsWith("stage:")) {
        out.reasons.push(`nothing in this process can start '${rule.target}'`);
        out.ready = false;
      }
      if (rule.trigger?.kind === "schedule" && rule.enabled) {
        const s = resolvedSchedule(rule.trigger, cfg.schedule);
        if (s.everyMs > 0) {
          const due = await this.dueAt(rule, s.everyMs);
          out.nextDueAt = new Date(Math.max(due, this.now())).toISOString();
          const open = scheduleOpen(rule.trigger, cfg.schedule, new Date(this.now()));
          conditions.push({ id: "window", label: "inside its days and hours", value: open.open ? "open now" : (open.reason ?? "closed"), ok: open.open });
          if (!open.open) {
            out.ready = false;
            out.reasons.push(open.reason ?? "outside its schedule");
          }
        }
      }
      if (rule.trigger?.kind === "slack") {
        const missing = slackScopeNeeded(rule.trigger, this.d.slackScopes?.());
        conditions.push({ id: "slackScope", label: "the Slack bot can read the message", value: missing ?? "it can", ok: !missing });
        if (missing) {
          out.ready = false;
          out.reasons.push(missing);
        }
      }
      if (rule.trigger?.kind === "webhook") {
        const hook = cfg.hooks[rule.trigger.hook];
        const readable = !!hook && !!this.d.secret?.(hook.secret);
        conditions.push({ id: "hookSecret", label: "the webhook's secret can be read", value: readable ? "readable" : "not readable on this machine", ok: readable });
      }
      if (st.lastSkip) out.reasons.push(`last time it was due it did nothing: ${st.lastSkip.reason} (${st.lastSkip.count}×, last ${st.lastSkip.at})`);
    } else {
      const point = this.pointOf(rule.target);
      const handler = this.handlerOf(rule.target);
      out.what = point ? policyWords(point, rule) : "";
      if (point && handler) {
        const items = (await handler.candidates(point)).filter((i) => !itemKey || i.key === itemKey).slice(0, 25);
        out.items = [];
        for (const item of items) {
          const ev = await handler.evaluate(point, item, rule);
          const already = this.state.decided[`${rule.id}|${item.key ?? ""}|${String(item.facts?.version ?? "")}`];
          out.items.push({ ...(item.key ? { key: item.key } : {}), pass: ev.pass, what: ev.what, conditions: ev.conditions, ...(already ? { already } : {}) });
        }
      } else if (!handler) {
        out.reasons.push("nothing in this process decides this");
        out.ready = false;
      }
    }
    return out;
  }

  /** What the Inbox shows of automation. */
  inbox(): { paused: boolean; done: AutomationRecord[]; asked: AutomationRecord[]; pausedRules: Array<{ rule: string; at: string; reason: string }> } {
    const cfg = this.config();
    const keep = durationMs(cfg?.keepDone ?? "24h");
    const since = this.now() - (keep > 0 ? keep : DAY_MS);
    const recent = this.records({ since });
    const known = new Set(this.rules().map((r) => r.id));
    return {
      paused: cfg?.paused === true,
      done: recent.filter((r) => r.outcome === "decided" || (r.outcome === "dry-run" && r.by.kind === "decision")).reverse(),
      asked: this.records({ outcome: "asked" }).filter((r) => !r.settled).reverse(),
      pausedRules: Object.entries(this.pauses())
        .filter(([id, p]) => known.has(id) && p.reason !== "paused by hand")
        .map(([rule, p]) => ({ rule, at: p.at, reason: p.reason })),
    };
  }
}
