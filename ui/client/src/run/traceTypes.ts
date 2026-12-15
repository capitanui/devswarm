/**
 * The run trace as the client reads it: a mirror of the event types of
 * ui/server/trace.ts (the client and the server are separate packages; the
 * tests under tests/ui feed the server's events to the client's code, so the
 * two cannot drift apart unnoticed).
 */

export type TsSource = "harness" | "observed" | "estimated";

/** A tool input, a tool result or a text block. Over the inline limit `value` is the beginning as text and the whole is fetched by `blobRef`. */
export interface Payload {
  value: unknown;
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

export type CostSource = "reported" | "computed" | "unknown";

export interface TraceTarget {
  type: string;
  key?: string;
}

export interface RunStartedEvent {
  type: "run.started";
  runId: string;
  parentRunId?: string;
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
  tools?: string[];
  connectors?: string[];
  effort?: string;
  budgetUsd?: number;
  prompt?: Payload;
}

export interface TurnBlock {
  kind: "text" | "thinking";
  text: Payload;
}

export interface LlmTurnEvent {
  type: "llm.turn";
  id: string;
  parentStepId: string | null;
  model?: string;
  startedAt: string;
  endedAt?: string;
  stopReason?: string;
  usage?: TokenUsage;
  costUsd?: number;
  costSource: CostSource;
  blocks: TurnBlock[];
  blocksFrom?: number;
  partial?: true;
}

export interface LlmDeltaEvent {
  type: "llm.delta";
  turnId: string;
  /** What the turn hangs under — a sub-agent's call id, null for the run's own turn. Absent in traces stored before it was sent. */
  parentStepId?: string | null;
  text: string;
}

export interface ToolCallEvent {
  type: "tool.call";
  id: string;
  parentStepId: string;
  subagentId: string | null;
  name: string;
  connector?: string;
  tool?: string;
  input: Payload;
  startedAt: string;
}

export interface ToolResultEvent {
  type: "tool.result";
  id: string;
  output: Payload;
  isError: boolean;
  endedAt: string;
  durationMs?: number;
  background?: true;
  orphan?: true;
}

export interface SubagentStartedEvent {
  type: "subagent.started";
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
  id: string;
  kind: HumanKind;
  answer?: string;
  actor?: string;
}

export interface AnnotationEvent {
  type: "annotation";
  kind: string;
  text: string;
  stepId?: string;
  subagentId?: string | null;
}

export interface RunTotals {
  tokens?: TokenUsage;
  costUsd?: number;
  costSource: CostSource;
  turns: number;
  toolCalls: number;
  toolErrors: number;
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
  ttftMs?: number;
  subagents: { count: number; failed: number; tokens?: number };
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
  line?: number;
  external?: true;
}

export type TraceEvent = TraceMeta & TraceEventBody;
export type Ev<T extends TraceEvent["type"]> = Extract<TraceEvent, { type: T }>;

/** What `GET /api/runs/:id/trace` answers. */
export interface TracePage {
  runId: string;
  epoch: number;
  lastSeq: number;
  /** `run.ended` is not in the stream yet: more events may come. */
  live: boolean;
  final: boolean;
  events: TraceEvent[];
  more: boolean;
  /** The reader's cursor no longer stands: these are the events from the start. */
  reset?: true;
}

export interface TraceBlob {
  ref: string;
  size: number;
  truncated: boolean;
  value: unknown;
}
