/**
 * Run trace: the normalised, harness-agnostic event stream of one run.
 *
 * A run's log is in its harness's own format. The harness adapter turns each
 * log line into RunEvents (./harness/types.ts); the TraceBuilder here turns
 * those into the trace events the UI reads — the same for every harness:
 *
 *   run.started                       what was launched
 *   llm.turn                          one model turn: text and thinking blocks, tokens, cost
 *   llm.delta                         streamed text, where the harness reports it
 *   tool.call / tool.result           paired by `id`
 *   subagent.started / subagent.ended a sub-agent; `id` is the tool call that dispatched it
 *   human.request / human.response    a gate, a question, a tool approval (appended by the server)
 *   annotation                        a hook, a rate limit, a retry, a refused tool
 *   run.ended                         how it ended, with totals
 *
 * The stream is append-only and every event has a `seq`. An event that has an
 * `id` may be followed by a later one with the same `type` and `id`: the
 * later one replaces it (an `llm.turn` is first written with `partial: true`
 * while its turn is open; `run.started` is written again when the log names
 * the model). Readers keep the last event per `type` + `id`.
 *
 * One exception keeps the stream linear in the size of the log: a later
 * `llm.turn` does not repeat the blocks already written. Its `blocks` start
 * at index `blocksFrom` of the turn (0 when absent), so a reader replaces the
 * turn's other fields and puts the blocks at that index (`latestEvents` does
 * both). A turn that spans a whole run — a harness that reports per turn —
 * is then written once, in pieces, however many tool calls it makes.
 *
 * Every `tool.call` has an `id` and a `name`, and every `tool.result` an
 * `id`: a log line that names none gets one made up here (`anon-<n>`).
 *
 * Steps form a tree: a `tool.call` hangs under the `llm.turn` that made it
 * (`parentStepId`), and the turns of a sub-agent hang under the tool call
 * that dispatched it.
 *
 * Totals are honest: a figure the harness did not report is absent, and
 * `partial` says when a sum does not cover the whole run.
 *
 * Pure: no file or clock access. Timestamps, payload storage and redaction
 * are given by the caller (./trace-store.ts).
 */
import type { ModelPrice, RunEvent, RunUsage } from "./harness/types.ts";
import { costOf } from "./harness/cost.ts";

export type TsSource =
  /** The harness wrote the time on the log line. */
  | "harness"
  /** The server saw the line arrive (a live run), or its own clock (launch, end). */
  | "observed"
  /** Placed between the run's start and end by position in the log (a run traced after the fact). */
  | "estimated";

/** A tool input, a tool result or a text block. Over the inline limit, `value` is the beginning as text and the whole is fetched by `blobRef`. */
export interface Payload {
  value: unknown;
  /** Size in bytes of the whole (redacted) payload. */
  size: number;
  truncated?: true;
  blobRef?: string;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** `reported` by the harness, `computed` from the price table, or `unknown` (no figure is given). */
export type CostSource = "reported" | "computed" | "unknown";

export interface TraceTarget {
  type: string;
  key?: string;
}

export interface RunStartedEvent {
  type: "run.started";
  runId: string;
  /** The run this one carries on from (a recovery or a fallback). */
  parentRunId?: string;
  /** Session it resumed. */
  resumedFrom?: string;
  recoveryOf?: string;
  fallbackOf?: string;
  agent?: string;
  agentName?: string;
  kind?: string;
  label?: string;
  target?: TraceTarget;
  stage?: string;
  harness: string;
  model?: string;
  sessionId?: string;
  /** The tools the run was limited to, when it was. */
  tools?: string[];
  /** The connectors (MCP servers) the run was given. */
  connectors?: string[];
  effort?: string;
  budgetUsd?: number;
  /** The launch prompt, when it was recorded. */
  prompt?: Payload;
}

export interface TurnBlock {
  kind: "text" | "thinking";
  text: Payload;
}

export interface LlmTurnEvent {
  type: "llm.turn";
  id: string;
  /** The sub-agent (its dispatching tool call) the turn belongs to; null for the run's own turns. */
  parentStepId: string | null;
  model?: string;
  startedAt: string;
  endedAt?: string;
  stopReason?: string;
  usage?: TokenUsage;
  costUsd?: number;
  costSource: CostSource;
  /** The turn's blocks from index `blocksFrom` on: the ones added since the event with this id before this one. */
  blocks: TurnBlock[];
  /** Where `blocks` start in the turn; absent = 0 (the first event of the turn, or a merged one). */
  blocksFrom?: number;
  /** The turn is still open: a later event with this id replaces this one. */
  partial?: true;
}

export interface LlmDeltaEvent {
  type: "llm.delta";
  turnId: string;
  /** What the turn hangs under, as on its `llm.turn`: the text can arrive before that event does. */
  parentStepId: string | null;
  text: string;
}

export interface ToolCallEvent {
  type: "tool.call";
  id: string;
  /** The turn that made the call. */
  parentStepId: string;
  /** The sub-agent the call belongs to; null for the run's own. */
  subagentId: string | null;
  name: string;
  /** For a tool of an MCP server: the connector it belongs to and its name there. */
  connector?: string;
  tool?: string;
  input: Payload;
  startedAt: string;
}

export interface ToolResultEvent {
  type: "tool.result";
  /** The id of its call. */
  id: string;
  output: Payload;
  isError: boolean;
  endedAt: string;
  /** Absent when the harness logs a call only when it has ended (no start time). */
  durationMs?: number;
  /** The call keeps running in the background; this is not its final result. */
  background?: true;
  /** No call with this id is in the log. */
  orphan?: true;
}

export interface SubagentStartedEvent {
  type: "subagent.started";
  /** The container step: the tool call that dispatched it. */
  id: string;
  agentType?: string;
  description?: string;
  prompt?: Payload;
  taskId?: string;
}

export interface SubagentEndedEvent {
  type: "subagent.ended";
  id: string;
  status?: string;
  summary?: string;
  model?: string;
  tokens?: number;
  toolUses?: number;
  durationMs?: number;
}

export type HumanKind = "gate" | "question" | "tool-approval";

export interface HumanRequestEvent {
  type: "human.request";
  id: string;
  kind: HumanKind;
  prompt?: string;
  options?: string[];
}

export interface HumanResponseEvent {
  type: "human.response";
  /** The id of its request. */
  id: string;
  kind: HumanKind;
  answer?: string;
  actor?: string;
}

export interface AnnotationEvent {
  type: "annotation";
  kind: string;
  text: string;
  /** The step it is about, when there is one. */
  stepId?: string;
  subagentId?: string | null;
}

export interface RunTotals {
  /** Absent when the harness reported no tokens at all. */
  tokens?: TokenUsage;
  costUsd?: number;
  costSource: CostSource;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  /** The figures do not cover the whole run (it was cut off, or part is an estimate). */
  partial: boolean;
}

export interface RunEndedEvent {
  type: "run.ended";
  status: string;
  reason?: string;
  isError: boolean;
  result?: Payload;
  totals: RunTotals;
  durationMs?: number;
  durationApiMs?: number;
  /** Launch to the first model output. */
  ttftMs?: number;
  subagents: { count: number; failed: number; tokens?: number };
  /** Tool calls that had no result when the run ended. */
  openToolCalls: number;
}

export type TraceEventBody =
  | RunStartedEvent
  | LlmTurnEvent
  | LlmDeltaEvent
  | ToolCallEvent
  | ToolResultEvent
  | SubagentStartedEvent
  | SubagentEndedEvent
  | HumanRequestEvent
  | HumanResponseEvent
  | AnnotationEvent
  | RunEndedEvent;

export interface TraceMeta {
  seq: number;
  ts: string;
  tsSource: TsSource;
  /** The log line (1-based) the event comes from: "open raw event". */
  line?: number;
  /** Appended by the server, not read from the log. */
  external?: true;
}

export type TraceEvent = TraceMeta & TraceEventBody;
/** An event before the store numbers it. */
export type PendingTraceEvent = Omit<TraceMeta, "seq"> & TraceEventBody;

/** The time of a log line and how it is known. */
export interface LineTime {
  ts: string;
  source: TsSource;
}

/** What the trace needs of a run record. */
export interface TraceRunInfo {
  id: string;
  /** Absent on records from before runs named their harness. */
  harness?: string;
  startedAt: string;
  agent?: string;
  agentName?: string;
  kind?: string;
  label?: string;
  target?: TraceTarget;
  stage?: string;
  model?: string;
  sessionId?: string;
  resumedFrom?: string;
  recoveryOf?: string;
  fallbackOf?: string;
  effort?: string;
  budgetUsd?: number;
}

/** What was recorded when the run was launched (absent for runs from before traces). */
export interface LaunchInfo {
  prompt?: string;
  tools?: string[];
  connectors?: string[];
}

export interface RunEndInfo {
  status: string;
  reason?: string;
  endedAt?: string;
  /** What the registry read from the log when the run ended. */
  usage?: RunUsage;
}

export interface BuilderDeps {
  run: TraceRunInfo;
  launch?: LaunchInfo;
  /** How the harness reports tokens (HarnessAdapter.usageScope). */
  usageScope: "message" | "turn";
  /** The harness reports cost itself. */
  reportsCost: boolean;
  /** The connector and tool of a tool id, or null for a built-in tool. */
  parseToolId(name: string): { server: string; tool: string } | null;
  /** The price of a model from the harness's price table, when it has one. */
  priceFor(model: string | undefined): ModelPrice | undefined;
  /** Redact, measure and — over the inline limit — store a payload. */
  payload(value: unknown): Payload;
  /** Redact a short text. */
  text(s: string): string;
}

interface OpenTurn {
  id: string;
  lane: string | null;
  messageId?: string;
  model?: string;
  startedAt: string;
  endedAt: string;
  stopReason?: string;
  usage?: TokenUsage;
  /** Blocks not written to the stream yet. */
  blocks: TurnBlock[];
  /** Blocks already written. */
  written: number;
  /** The last log line that added to the turn. */
  line: number;
  /** Bumped on every change; `emitted` is the version last written to the stream. */
  version: number;
  emitted: number;
  /** Opened by streamed text: the next assistant message of the lane is this turn's, whatever its id. */
  awaitsMessage?: boolean;
}

interface Lane {
  open?: OpenTurn;
  /** Time of the lane's last event: when its next turn starts. */
  lastAt?: string;
  /** A tool-result turn came since the open turn's last line. */
  userSince: boolean;
}

const ZERO: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const addUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite });
const later = (a: string | undefined, b: string): string => (a && a > b ? a : b);

export class TraceBuilder {
  private out: PendingTraceEvent[] = [];
  private lanes = new Map<string, Lane>();
  private turnSeq = 0;
  private calls = new Map<string, { startedAt: string; line: number; subagent: boolean; turnId: string }>();
  private results = new Set<string>();
  private subs = new Map<string, { started: SubagentStartedEvent; ended?: SubagentEndedEvent }>();
  private now: LineTime;
  private line = 0;
  private model?: string;
  private sessionId?: string;
  private price?: ModelPrice;
  private startedEmitted = false;
  private startedDirty = false;
  private harnessEnd?: { isError: boolean; result?: string; durationApiMs?: number };
  private firstOutputAt?: LineTime;
  private finished = false;
  /** The run's own last message: the result of a harness whose final event carries none. */
  private lastText?: string;
  private anonSeq = 0;
  /** The made-up ids of calls the log did not name, oldest first: a result without an id answers the oldest. */
  private anonOpen: string[] = [];

  private sum = { tokens: { ...ZERO }, any: false, cost: 0, costKnown: true, costSeen: false, turns: 0, toolCalls: 0, toolErrors: 0 };

  constructor(private readonly deps: BuilderDeps) {
    this.model = deps.run.model;
    this.sessionId = deps.run.sessionId;
    this.now = { ts: deps.run.startedAt, source: "observed" };
  }

  get isFinished(): boolean {
    return this.finished;
  }

  /** The normalised events of one log line, in the order the harness wrote them. */
  pushLine(lineNo: number, events: RunEvent[], at: LineTime): void {
    if (this.finished) return;
    this.line = lineNo;
    this.now = at;
    for (const e of events) this.push(e);
  }

  /** The events produced since the last call. An open turn that changed is written as `partial`. */
  flush(): PendingTraceEvent[] {
    if (!this.finished) {
      for (const lane of this.lanes.values()) if (lane.open && lane.open.emitted !== lane.open.version) this.emitTurn(lane.open, true);
    }
    if (!this.startedEmitted || this.startedDirty) this.emitStarted();
    const out = this.out;
    this.out = [];
    return out;
  }

  /** The events produced so far, without writing the open turns: for reading a whole log in pieces. */
  take(): PendingTraceEvent[] {
    const out = this.out;
    this.out = [];
    return out;
  }

  /** Events waiting to be taken. */
  get pending(): number {
    return this.out.length;
  }

  /** The run is over: close what is open and write `run.ended`. */
  finish(end: RunEndInfo, at: LineTime): void {
    if (this.finished) return;
    this.now = at;
    this.line = 0;
    const openWork = [...this.lanes.values()].some((l) => l.open && !l.open.usage && this.deps.usageScope === "turn");
    for (const lane of this.lanes.values()) this.closeTurn(lane);
    const openToolCalls = [...this.calls.keys()].filter((id) => !this.results.has(id)).length;
    const u = end.usage;
    const priced = this.deps.reportsCost || !!this.price || !!this.deps.priceFor(this.model);
    let totals: RunTotals;
    if (u) {
      const costSource: CostSource = this.deps.reportsCost ? "reported" : priced ? "computed" : "unknown";
      totals = {
        tokens: { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadTokens, cacheWrite: u.cacheWriteTokens },
        ...(costSource !== "unknown" ? { costUsd: u.costUsd } : {}),
        costSource,
        turns: this.sum.turns,
        toolCalls: this.sum.toolCalls,
        toolErrors: this.sum.toolErrors,
        partial: !!u.estimated || !this.harnessEnd || openWork,
      };
    } else {
      const costSource: CostSource = this.sum.costSeen && this.sum.costKnown ? "computed" : "unknown";
      totals = {
        ...(this.sum.any ? { tokens: this.sum.tokens } : {}),
        ...(costSource === "computed" ? { costUsd: this.sum.cost } : {}),
        costSource,
        turns: this.sum.turns,
        toolCalls: this.sum.toolCalls,
        toolErrors: this.sum.toolErrors,
        partial: true,
      };
    }
    const started = Date.parse(this.deps.run.startedAt);
    const ended = Date.parse(end.endedAt ?? at.ts);
    const subs = [...this.subs.values()];
    const subTokens = subs.map((s) => s.ended?.tokens).filter((t): t is number => typeof t === "number");
    const first = this.firstOutputAt;
    this.emit({
      type: "run.ended",
      status: end.status,
      ...(end.reason ? { reason: this.deps.text(end.reason) } : {}),
      isError: this.harnessEnd ? this.harnessEnd.isError : end.status !== "done",
      ...(this.harnessEnd?.result !== undefined ? { result: this.deps.payload(this.harnessEnd.result) } : {}),
      totals,
      ...(Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? { durationMs: ended - started } : {}),
      ...(this.harnessEnd?.durationApiMs !== undefined ? { durationApiMs: this.harnessEnd.durationApiMs } : {}),
      ...(first && first.source !== "estimated" && Number.isFinite(started) && Date.parse(first.ts) >= started ? { ttftMs: Date.parse(first.ts) - started } : {}),
      subagents: {
        count: subs.length,
        failed: subs.filter((s) => s.ended && s.ended.status !== undefined && s.ended.status !== "completed").length,
        ...(subTokens.length ? { tokens: subTokens.reduce((a, b) => a + b, 0) } : {}),
      },
      openToolCalls,
    });
    this.finished = true;
  }

  // -------------------------------------------------------------------------

  private emit(body: TraceEventBody, line: number = this.line): void {
    if (!this.startedEmitted && body.type !== "run.started") this.emitStarted();
    this.out.push({ ts: this.now.ts, tsSource: this.now.source, ...(line ? { line } : {}), ...body });
  }

  private emitStarted(): void {
    const r = this.deps.run;
    const l = this.deps.launch;
    const parent = r.recoveryOf ?? r.fallbackOf;
    this.startedEmitted = true;
    this.startedDirty = false;
    // Written again in the same batch: the later one stands, so it takes the first one's place.
    if (this.out[0]?.type === "run.started") this.out.shift();
    this.out.unshift({
      ts: r.startedAt,
      tsSource: "observed",
      type: "run.started",
      runId: r.id,
      ...(parent ? { parentRunId: parent } : {}),
      ...(r.resumedFrom ? { resumedFrom: r.resumedFrom } : {}),
      ...(r.recoveryOf ? { recoveryOf: r.recoveryOf } : {}),
      ...(r.fallbackOf ? { fallbackOf: r.fallbackOf } : {}),
      ...(r.agent ? { agent: r.agent } : {}),
      ...(r.agentName ? { agentName: r.agentName } : {}),
      ...(r.kind ? { kind: r.kind } : {}),
      ...(r.label ? { label: r.label } : {}),
      ...(r.target ? { target: r.target } : {}),
      ...(r.stage ? { stage: r.stage } : {}),
      harness: r.harness ?? "",
      ...(this.model ? { model: this.model } : {}),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(l?.tools ? { tools: l.tools } : {}),
      ...(l?.connectors ? { connectors: l.connectors } : {}),
      ...(r.effort ? { effort: r.effort } : {}),
      ...(r.budgetUsd !== undefined ? { budgetUsd: r.budgetUsd } : {}),
      ...(l?.prompt !== undefined ? { prompt: this.deps.payload(l.prompt) } : {}),
    });
  }

  private lane(parentId: string | null): Lane {
    const key = parentId ?? "";
    let l = this.lanes.get(key);
    if (!l) {
      l = { userSince: false };
      this.lanes.set(key, l);
    }
    return l;
  }

  private openTurn(lane: Lane, parentId: string | null, model?: string, messageId?: string): OpenTurn {
    const startedAt = lane.lastAt ?? (parentId !== null ? this.calls.get(parentId)?.startedAt : undefined) ?? this.deps.run.startedAt;
    const t: OpenTurn = {
      id: `t${++this.turnSeq}`,
      lane: parentId,
      ...(messageId ? { messageId } : {}),
      model: model ?? (parentId === null ? this.model : undefined),
      // Never after the line that shows it.
      startedAt: startedAt > this.now.ts ? this.now.ts : startedAt,
      endedAt: this.now.ts,
      blocks: [],
      written: 0,
      line: this.line,
      version: 1,
      emitted: 0,
    };
    lane.open = t;
    lane.userSince = false;
    return t;
  }

  private ensureTurn(parentId: string | null): OpenTurn {
    const lane = this.lane(parentId);
    return lane.open ?? this.openTurn(lane, parentId);
  }

  private touch(t: OpenTurn): void {
    t.version++;
    t.endedAt = later(t.endedAt, this.now.ts);
    if (this.line) t.line = this.line;
    if (!this.firstOutputAt) this.firstOutputAt = this.now;
  }

  private costOfTurn(t: OpenTurn): { costUsd?: number; costSource: CostSource } {
    if (!t.usage) return { costSource: "unknown" };
    const price = this.price ?? this.deps.priceFor(t.model ?? this.model);
    if (!price) return { costSource: "unknown" };
    const costUsd = costOf({ inputTokens: t.usage.input, outputTokens: t.usage.output, cacheReadTokens: t.usage.cacheRead, cacheWriteTokens: t.usage.cacheWrite }, price);
    return { costUsd, costSource: "computed" };
  }

  private emitTurn(t: OpenTurn, partial: boolean): void {
    t.emitted = t.version;
    const blocks = t.blocks;
    const from = t.written;
    t.written += blocks.length;
    t.blocks = [];
    this.emit({
      type: "llm.turn",
      id: t.id,
      parentStepId: t.lane,
      ...(t.model ? { model: t.model } : {}),
      startedAt: t.startedAt,
      ...(partial ? {} : { endedAt: t.endedAt }),
      ...(t.stopReason ? { stopReason: t.stopReason } : {}),
      ...(t.usage ? { usage: t.usage } : {}),
      ...this.costOfTurn(t),
      blocks,
      ...(from ? { blocksFrom: from } : {}),
      ...(partial ? { partial: true as const } : {}),
    }, t.line);
  }

  private closeTurn(lane: Lane): void {
    const t = lane.open;
    if (!t) return;
    lane.open = undefined;
    lane.lastAt = later(lane.lastAt, t.endedAt);
    this.emitTurn(t, false);
    this.sum.turns++;
    if (t.usage) {
      this.sum.any = true;
      this.sum.tokens = addUsage(this.sum.tokens, t.usage);
      const c = this.costOfTurn(t);
      if (c.costUsd === undefined) this.sum.costKnown = false;
      else {
        this.sum.cost += c.costUsd;
        this.sum.costSeen = true;
      }
    }
  }

  private push(e: RunEvent): void {
    switch (e.type) {
      case "session.started": {
        if (e.parentId !== null) return;
        if (e.model && e.model !== this.model) {
          this.model = e.model;
          this.startedDirty = true;
        }
        if (e.sessionId && !this.sessionId) {
          this.sessionId = e.sessionId;
          this.startedDirty = true;
        }
        return;
      }
      case "run.meta": {
        if (e.model && !this.model) {
          this.model = e.model;
          this.startedDirty = true;
        }
        if (e.price) this.price = e.price;
        return;
      }
      case "turn": {
        const lane = this.lane(e.parentId);
        if (e.role === "user") {
          lane.userSince = true;
          // A tool-result turn ends the message before it; a harness that reports per turn closes on its usage.
          if (this.deps.usageScope === "message") this.closeTurn(lane);
          lane.lastAt = later(lane.lastAt, this.now.ts);
          return;
        }
        let t = lane.open;
        // A turn opened by streamed text has no message yet: the message that follows is the one that was streamed.
        const streamed = !!t && !!t.awaitsMessage && t.messageId === undefined;
        if (t && streamed) {
          t.awaitsMessage = false;
          if (e.messageId !== undefined) t.messageId = e.messageId;
        }
        const same = !!t && (streamed || this.deps.usageScope === "turn" || (!lane.userSince && e.messageId !== undefined && t!.messageId === e.messageId));
        if (!same) {
          this.closeTurn(lane);
          t = this.openTurn(lane, e.parentId, e.model, e.messageId);
        }
        const turn = t as OpenTurn;
        lane.userSince = false;
        if (e.model) turn.model = e.model;
        if (e.stopReason) turn.stopReason = e.stopReason;
        // One message logged as several lines repeats its usage: the last line's figures are the message's.
        if (e.usage) turn.usage = { input: e.usage.inputTokens, output: e.usage.outputTokens, cacheRead: e.usage.cacheReadTokens, cacheWrite: e.usage.cacheWriteTokens };
        turn.version++;
        turn.endedAt = later(turn.endedAt, this.now.ts);
        turn.line = this.line;
        return;
      }
      case "message":
      case "thinking": {
        if (!e.text.trim()) return;
        const t = this.ensureTurn(e.parentId);
        if (e.type === "message" && e.parentId === null) this.lastText = e.text;
        t.blocks.push({ kind: e.type === "message" ? "text" : "thinking", text: this.deps.payload(e.text) });
        this.touch(t);
        return;
      }
      case "message.delta": {
        const lane = this.lane(e.parentId);
        let t = lane.open;
        if (!t) {
          // Streamed text comes before the message it belongs to is logged: the turn it opens is that message's.
          t = this.openTurn(lane, e.parentId);
          t.awaitsMessage = true;
        }
        if (!this.firstOutputAt) this.firstOutputAt = this.now;
        this.emit({ type: "llm.delta", turnId: t.id, parentStepId: t.lane, text: this.deps.text(e.text) });
        return;
      }
      case "tool.call": {
        const t = this.ensureTurn(e.parentId);
        // A call is not part of the turn's own event: the turn is not written again for it.
        t.endedAt = later(t.endedAt, this.now.ts);
        if (this.line) t.line = this.line;
        if (!this.firstOutputAt) this.firstOutputAt = this.now;
        // The turn is in the stream before its calls, so a reader can hang them under it as they come.
        if (t.emitted !== t.version) this.emitTurn(t, true);
        // A malformed line may name neither: readers key on the id, so one is made up.
        const named = typeof e.id === "string" && e.id !== "";
        const id = named ? e.id : `anon-${++this.anonSeq}`;
        if (!named) this.anonOpen.push(id);
        const name = typeof e.name === "string" && e.name !== "" ? e.name : "unknown";
        const parsed = this.deps.parseToolId(name);
        this.calls.set(id, { startedAt: this.now.ts, line: this.line, subagent: !!e.subagent, turnId: t.id });
        this.sum.toolCalls++;
        this.emit({
          type: "tool.call",
          id,
          parentStepId: t.id,
          subagentId: e.parentId,
          name,
          ...(parsed ? { connector: parsed.server, tool: parsed.tool } : {}),
          input: this.deps.payload(e.input ?? {}),
          startedAt: this.now.ts,
        });
        if (e.subagent) this.startSub(id, { agentType: e.subagent.agent, description: e.subagent.description, prompt: e.subagent.prompt });
        return;
      }
      case "tool.result": {
        const toolCallId = typeof e.toolCallId === "string" && e.toolCallId !== "" ? e.toolCallId : (this.anonOpen.shift() ?? `anon-${++this.anonSeq}`);
        const call = this.calls.get(toolCallId);
        const lane = this.lane(e.parentId);
        lane.lastAt = later(lane.lastAt, this.now.ts);
        if (!e.background) this.results.add(toolCallId);
        if (e.isError) this.sum.toolErrors++;
        const duration = call && call.line !== this.line ? Date.parse(this.now.ts) - Date.parse(call.startedAt) : undefined;
        this.emit({
          type: "tool.result",
          id: toolCallId,
          output: this.deps.payload(e.text),
          isError: e.isError,
          endedAt: this.now.ts,
          ...(duration !== undefined && Number.isFinite(duration) && duration >= 0 ? { durationMs: duration } : {}),
          ...(e.background ? { background: true as const } : {}),
          ...(call ? {} : { orphan: true as const }),
        });
        if (call?.subagent && !e.background) this.endSub(toolCallId, { status: e.isError ? "failed" : "completed", ...(e.resolvedModel ? { model: e.resolvedModel } : {}) });
        return;
      }
      case "subagent.started": {
        this.startSub(e.toolCallId, { agentType: e.agent, description: e.description, prompt: e.prompt, taskId: e.taskId });
        return;
      }
      case "subagent.ended": {
        // Only a sub-agent this run dispatched: a notification about anything else is not part of the trace.
        if (!e.toolCallId || !this.subs.has(e.toolCallId)) return;
        this.endSub(e.toolCallId, {
          ...(e.status ? { status: e.status } : {}),
          ...(e.summary ? { summary: this.deps.text(e.summary) } : {}),
          ...(e.usage?.totalTokens !== undefined ? { tokens: e.usage.totalTokens } : {}),
          ...(e.usage?.toolUses !== undefined ? { toolUses: e.usage.toolUses } : {}),
          ...(e.usage?.durationMs !== undefined ? { durationMs: e.usage.durationMs } : {}),
        });
        return;
      }
      case "usage": {
        const lane = this.lane(e.parentId);
        const t = lane.open ?? this.openTurn(lane, e.parentId, e.model);
        if (e.model) t.model = e.model;
        t.usage = { input: e.inputTokens, output: e.outputTokens, cacheRead: e.cacheReadTokens, cacheWrite: e.cacheWriteTokens };
        t.version++;
        t.endedAt = later(t.endedAt, this.now.ts);
        t.line = this.line;
        this.closeTurn(lane);
        return;
      }
      case "annotation": {
        this.emit({ type: "annotation", kind: e.kind, text: this.deps.text(e.text), ...(e.toolCallId ? { stepId: e.toolCallId } : {}), ...(e.parentId !== null ? { subagentId: e.parentId } : {}) });
        return;
      }
      case "run.ended": {
        if (e.parentId !== null) return;
        // The harness's own final event (one per turn on a harness that reports per turn): the last one stands.
        const result = e.result ?? (e.isError ? undefined : this.lastText);
        this.harnessEnd = { isError: e.isError, ...(result !== undefined ? { result } : {}), ...(e.durationApiMs !== undefined ? { durationApiMs: e.durationApiMs } : {}) };
        return;
      }
    }
  }

  private startSub(id: string, o: { agentType?: string; description?: string; prompt?: string; taskId?: string }): void {
    const prev = this.subs.get(id)?.started;
    const next: SubagentStartedEvent = {
      type: "subagent.started",
      id,
      ...(o.agentType ?? prev?.agentType ? { agentType: o.agentType ?? prev?.agentType } : {}),
      ...(o.description ?? prev?.description ? { description: this.deps.text((o.description ?? prev?.description) as string) } : {}),
      ...(prev?.prompt ? { prompt: prev.prompt } : typeof o.prompt === "string" && o.prompt ? { prompt: this.deps.payload(o.prompt) } : {}),
      ...(o.taskId ?? prev?.taskId ? { taskId: o.taskId ?? prev?.taskId } : {}),
    };
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) return;
    this.subs.set(id, { ...this.subs.get(id), started: next });
    this.emit(next);
  }

  private endSub(id: string, o: Omit<SubagentEndedEvent, "type" | "id">): void {
    const sub = this.subs.get(id);
    if (!sub) return;
    // A later report (the task notification after the tool result) adds to the first: same id, later event wins.
    const next: SubagentEndedEvent = { ...sub.ended, type: "subagent.ended", id, ...o };
    if (sub.ended && JSON.stringify(sub.ended) === JSON.stringify(next)) return;
    sub.ended = next;
    this.emit(next);
  }
}

// ---------------------------------------------------------------------------
// Redaction and payloads
// ---------------------------------------------------------------------------

/** A payload up to this many bytes is kept inline; a larger one is cut to a preview and stored whole as a blob. */
export const PAYLOAD_INLINE_BYTES = 8 * 1024;
/** Characters of a cut payload kept inline. */
export const PAYLOAD_PREVIEW_CHARS = 2000;

export const REDACTED = "[redacted]";

/** The words of a key: `clientSecret`, `client_secret` and `CLIENT-SECRET` are all `client secret`. */
function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const SECRET_WORDS = new Set(["token", "secret", "secrets", "password", "passwd", "pwd", "passphrase", "credential", "credentials", "cookie", "cookies", "authorization", "auth", "bearer", "jwt"]);
/** Glued spellings: `accesstoken`, `dbpassword`, `apikey`. */
const SECRET_WORD_RE = /(?:token|secret|password|passwd|passphrase|apikey|privatekey|accesskey|secretkey|credentials?)$/;
/** With one of these, a key that names a credential is about it, not the credential itself: `max_tokens`, `token_count`, `password_file`, `auth_type`. */
const ABOUT_WORDS = new Set(["count", "counts", "max", "min", "limit", "limits", "budget", "usage", "used", "total", "num", "number", "length", "len", "size", "type", "kind", "method", "mode", "name", "names", "id", "ids", "url", "uri", "endpoint", "path", "file", "expires", "expiry", "expiration", "ttl", "enabled", "required", "scheme", "source", "status", "ref"]);
const KEY_QUALIFIERS = new Set(["api", "private", "access", "signing", "encryption", "ssh", "master", "account", "shared"]);

/** Whether a key (of an object, a variable, a command-line flag) names a credential. */
export function isCredentialKey(key: string): boolean {
  const words = keyWords(key);
  if (!words.length || words.some((w) => ABOUT_WORDS.has(w))) return false;
  if (words.some((w) => SECRET_WORDS.has(w) || SECRET_WORD_RE.test(w))) return true;
  return words.includes("key") && words.some((w) => KEY_QUALIFIERS.has(w));
}

const PLAIN_VALUES = new Set(["", "none", "null", "undefined", "nil", "true", "false", "yes", "no", "basic", "bearer", "digest", "oauth", "oauth2", "token", "apikey", "api_key", "password", "secret", "anonymous", "required", "optional", "n/a", "string", "redacted", "xxx", "***", "..."]);
/** A value that is no secret whatever its key says: a word like `none`, a reference (`env:NAME`, `$NAME`, `<token>`), something already masked. */
function plainValue(v: string): boolean {
  const t = v.trim();
  return PLAIN_VALUES.has(t.toLowerCase()) || t.startsWith("[redacted") || /^(?:env|file):\S+$/.test(t) || /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(t) || /^<[^<>]*>$/.test(t) || /^\{\{[^{}]*\}\}$/.test(t) || /^[*x.•]{3,}$/i.test(t);
}

/** Text that reads as a credential, not a word: it has a digit, mixed case inside, base64 marks, or is long with separators. */
function looksSecret(s: string): boolean {
  return s.length >= 8 && (/\d/.test(s) || /[a-z][A-Z]/.test(s) || /[+/=]/.test(s) || (s.length >= 24 && /[._-]/.test(s)));
}

const unquote = (v: string): { q: string; inner: string } => {
  for (const q of ['\\"', '"', "'"]) if (v.length >= 2 * q.length && v.startsWith(q) && v.endsWith(q)) return { q, inner: v.slice(q.length, v.length - q.length) };
  return { q: "", inner: v };
};

const PEM_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
/** Tokens recognisable by their shape alone: code-host and chat tokens, API keys with a known prefix, JSON web tokens. */
const TOKEN_SHAPE_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abeprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,})/g;
const AUTH_HEADER_RE = /\b((?:proxy-)?authorization)(\\?["']?\s*[:=]\s*\\?["']?)(?:(basic|bearer|token|digest|negotiate|apikey)\s+)?([^\s"',;\\]+)/gi;
const SCHEME_RE = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/g;
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s/:@"'\\]*):([^\s/@"'\\]+)@/gi;
const URL_TOKEN_RE = /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s/:@"'\\]{8,})@/gi;
const USER_FLAG_RE = /(^|\s)(-u|--user)(\s+|=)(["']?)([^\s:"']+):([^\s"']+)/g;
/** `"key": "value"` as in JSON text, also with its quotes escaped (JSON inside a JSON string). */
const QUOTED_KEY_RE = /(\\?["'])([A-Za-z][\w.-]{0,60})\1(\s*:\s*)(\\"[\s\S]*?\\"|"(?:[^"\\]|\\.)*"|'[^']*'|(?![[{"'\\])[^\s,}\]]+)/g;
/** `NAME=value` (a shell variable, a query parameter, an option). Not a call: `token=getToken()` is code. */
const ASSIGN_RE = /(?<![\w.])(-{0,2})([A-Za-z][A-Za-z0-9_.-]{1,60})=("[^"]*"|'[^']*'|[^\s&;,'"`)\]}]+)(?![(\[])/g;
/** `name = "value"`, `name: value` — in prose and code, so only a quoted text or something that reads as a credential. */
const SPACED_RE = /(?<![\w.-])([A-Za-z][A-Za-z0-9_.-]{1,60})(\s+=\s*|=\s+|:\s+)("[^"]*"|'[^']*'|[A-Za-z0-9_.~+/=:@%-]{8,})(?![\w(.\[])/g;
const FLAG_RE = /(^|\s)(--?[A-Za-z][A-Za-z0-9-]+)(\s+)("[^"]*"|'[^']*'|[^\s"'-][^\s"']*)/g;

/** Mask the credentials a text shows by how they are written. A heuristic: it errs towards masking a credential over keeping a sentence whole, but leaves plain prose and code alone. */
export function maskCredentials(s: string): string {
  if (s.length < 6) return s;
  const masked = (v: string): string => {
    const { q } = unquote(v);
    return `${q}${REDACTED}${q}`;
  };
  return s
    .replace(PEM_RE, `-----BEGIN PRIVATE KEY----- ${REDACTED}`)
    .replace(TOKEN_SHAPE_RE, REDACTED)
    .replace(AUTH_HEADER_RE, (m, name: string, sep: string, scheme: string | undefined, v: string) => (plainValue(v) || (!scheme && !looksSecret(v)) ? m : `${name}${sep}${scheme ? `${scheme} ` : ""}${REDACTED}`))
    .replace(SCHEME_RE, (m, scheme: string, gap: string, v: string) => (looksSecret(v) ? `${scheme}${gap}${REDACTED}` : m))
    .replace(URL_USERINFO_RE, (m, scheme: string, user: string, pass: string) => (plainValue(pass) ? m : `${scheme}${user}:${REDACTED}@`))
    .replace(URL_TOKEN_RE, (m, scheme: string, v: string) => (looksSecret(v) ? `${scheme}${REDACTED}@` : m))
    .replace(USER_FLAG_RE, (m, lead: string, flag: string, gap: string, q: string, user: string, pass: string) => (/^\d+$/.test(pass) || plainValue(pass) ? m : `${lead}${flag}${gap}${q}${user}:${REDACTED}`))
    .replace(QUOTED_KEY_RE, (m, kq: string, key: string, sep: string, v: string) => {
      if (!isCredentialKey(key)) return m;
      const { inner } = unquote(v);
      return plainValue(inner) ? m : `${kq}${key}${kq}${sep}${masked(v)}`;
    })
    .replace(ASSIGN_RE, (m, dashes: string, name: string, v: string) => {
      const key = `${dashes}${name}`;
      if (!isCredentialKey(key)) return m;
      const { inner } = unquote(v);
      // `password=password` passes a variable on; it holds no value.
      return plainValue(inner) || keyWords(key).join("") === keyWords(inner).join("") ? m : `${key}=${masked(v)}`;
    })
    .replace(SPACED_RE, (m, key: string, sep: string, v: string) => {
      if (!isCredentialKey(key)) return m;
      const { q, inner } = unquote(v);
      return plainValue(inner) || (!q && !looksSecret(inner)) ? m : `${key}${sep}${masked(v)}`;
    })
    .replace(FLAG_RE, (m, lead: string, flag: string, gap: string, v: string) => {
      if (!isCredentialKey(flag)) return m;
      const { inner } = unquote(v);
      return plainValue(inner) ? m : `${lead}${flag}${gap}${masked(v)}`;
    });
}

export interface Redactor {
  text(s: string): string;
  value(v: unknown): unknown;
}

/**
 * What leaves the server in a trace: the known secret values replaced (the
 * same replacement the connector code uses, given here as `scrub`); the
 * credentials a text shows by how they are written masked (maskCredentials:
 * an Authorization header, a bearer or basic credential, a password in an
 * address or after `-u`, `NAME=value` and `"name": "value"` where the name
 * is a credential's, tokens of a known shape, private keys); and whatever is
 * under an object key that names a credential masked, text or not.
 */
export function makeRedactor(scrub: (s: string) => string): Redactor {
  const text = (s: string): string => maskCredentials(scrub(s));
  /** Everything under a credential's key: texts and numbers go, the shape stays. */
  const mask = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return plainValue(v) ? v : REDACTED;
    if (typeof v === "number" || typeof v === "bigint") return REDACTED;
    if (v === null || typeof v !== "object" || depth > 40) return v;
    if (Array.isArray(v)) return v.map((x) => mask(x, depth + 1));
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, mask(x, depth + 1)]));
  };
  const value = (v: unknown, depth = 0): unknown => {
    if (typeof v === "string") return text(v);
    if (v === null || typeof v !== "object" || depth > 40) return v;
    if (Array.isArray(v)) return v.map((x) => value(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = isCredentialKey(k) ? mask(x, depth + 1) : value(x, depth + 1);
    return out;
  };
  return { text, value: (v) => value(v) };
}

/** A payload maker: redacts, measures, and hands a payload over the inline limit to `store` (which returns its blob reference). */
export function payloadMaker(redactor: Redactor, store: (whole: string, json: boolean) => string | undefined, inlineBytes = PAYLOAD_INLINE_BYTES): (value: unknown) => Payload {
  return (raw) => {
    const value = redactor.value(raw);
    const whole = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    const size = Buffer.byteLength(whole);
    if (size <= inlineBytes) return { value, size };
    const blobRef = store(whole, typeof value !== "string");
    return { value: whole.slice(0, PAYLOAD_PREVIEW_CHARS), size, truncated: true, ...(blobRef ? { blobRef } : {}) };
  };
}

/**
 * The last event per `type` + `id` (what a reader shows), in stream order of
 * that last event. Events without an id are all kept. An `llm.turn` is given
 * whole: the blocks of every event of the turn, each at its `blocksFrom`.
 */
export function latestEvents(events: TraceEvent[]): TraceEvent[] {
  const last = new Map<string, number>();
  const blocks = new Map<string, TurnBlock[]>();
  const keyOf = (e: TraceEvent): string | null => (e.type === "run.started" ? "run.started" : "id" in e && e.type !== "human.request" && e.type !== "human.response" ? `${e.type}:${e.id}` : null);
  events.forEach((e, i) => {
    const k = keyOf(e);
    if (k) last.set(k, i);
    if (e.type === "llm.turn") {
      const all = blocks.get(e.id) ?? [];
      all.length = Math.min(all.length, e.blocksFrom ?? 0);
      all.push(...e.blocks);
      blocks.set(e.id, all);
    }
  });
  const out: TraceEvent[] = [];
  events.forEach((e, i) => {
    const k = keyOf(e);
    if (k && last.get(k) !== i) return;
    if (e.type !== "llm.turn") return void out.push(e);
    const { blocksFrom: _from, ...rest } = e;
    out.push({ ...rest, blocks: blocks.get(e.id) ?? e.blocks });
  });
  return out;
}
