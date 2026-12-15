/**
 * UI-side mirror of the engine state contract (engine/state.ts).
 * Kept structurally identical so the API payloads deserialize cleanly.
 */

import { trackerName } from "./appConfig";

/**
 * A stage id. The lifecycle is configured (config `workflow`), so the stages
 * are data: what they are called, which wait on the person and how they are
 * drawn comes from the workflow the server describes (work/workflow.ts).
 * Only the fixed stages have a meaning here: done, canceled, failed, blocked,
 * backlog, candidate.
 */
export type Stage = string;

export interface Question {
  id: string;
  text: string;
  context?: string;
  answer?: string;
  answeredAt?: string;
}

export interface Inquiry {
  id: string;
  question: string;
  askedAt: string;
  answer?: string;
  answeredAt?: string;
  status: "pending" | "answered" | "failed";
  error?: string;
}

export interface Directive {
  id: string;
  instruction: string;
  requestedAt: string;
  status: "pending" | "done" | "failed";
  result?: string;
  finishedAt?: string;
}

export interface Gate {
  id: string;
  type: "approval";
  stage: Stage;
  onReject?: Stage;
  status: "pending" | "approved" | "rejected";
  note?: string;
  decidedAt?: string;
}

export interface TestRun {
  id: string;
  startedAt: string;
  finishedAt?: string;
  result: "pass" | "fail" | "running";
  summary?: string;
  details?: string;
  repo?: string;
}

// ---- Test report (verifying stage; mirrors engine/testing.ts) ----
export type TestLayer = "unit" | "integration" | "e2e" | "ui";
export const TEST_LAYERS: TestLayer[] = ["unit", "integration", "e2e", "ui"];
export type CaseStatus = "pass" | "fail" | "blocked" | "skipped";
export type IterationResult = "running" | "pass" | "partial" | "fail" | "blocked";

export interface TestEvidence {
  kind: "api_response" | "log" | "screenshot" | "command_output" | "db_query" | "network" | "console" | "file";
  title: string;
  content?: string;
  /** Relative to the feature's evidence dir — served at /api/features/:key/evidence/<path>. */
  path?: string;
}

export interface TestCase {
  id: string;
  layer: TestLayer;
  name: string;
  criterion?: string;
  status: CaseStatus;
  repo?: string;
  command?: string;
  expected?: string;
  actual?: string;
  reason?: string;
  counts?: { passed?: number; failed?: number; skipped?: number };
  durationMs?: number;
  evidence: TestEvidence[];
  recordedAt: string;
}

export interface TestEnv {
  /** ephemeral = a short-lived hosted environment of the configured provider (config testing.ephemeralEnv). */
  kind: "local" | "ephemeral" | "none";
  url?: string;
  provider?: string;
  instance?: string;
  instanceId?: string;
  webTag?: string;
  commits?: Record<string, string>;
  notes?: string;
}

export interface TestIteration {
  n: number;
  startedAt: string;
  finishedAt?: string;
  result: IterationResult;
  env?: TestEnv;
  cases: TestCase[];
  summary?: string;
  bugReport?: string;
  nextStage?: Stage;
}

export interface TestReport {
  iterations: TestIteration[];
  verdict?: Exclude<IterationResult, "running">;
  coverage?: string;
  manualChecks?: string;
  updatedAt?: string;
}

export type PrStatus = "open" | "approved" | "changes_requested" | "merged" | "closed";

/** Per-repo implementation state for a (possibly cross-repo) feature. */
export interface WorkItem {
  repo: string;
  branch?: string;
  worktree?: string;
  prUrl?: string;
  prStatus?: PrStatus;
}

export interface LogEntry {
  ts: string;
  agent: string;
  level: "info" | "warn" | "error";
  msg: string;
}

export interface HistoryEntry {
  ts: string;
  from: Stage | null;
  to: Stage;
  by: string;
  note?: string;
}

/** Where a feature came from during discovery. */
/** `manual` = added to the team backlog by key ("Add by ID"). */
export type FeatureSource = "assigned" | "team-pool" | "manual" | "local";

export type TaskKind = "regression" | "bug" | "task" | "improvement";
export const TASK_KIND_LABELS: Record<TaskKind, string> = {
  regression: "Regression",
  bug: "Bug",
  task: "Task",
  improvement: "Improvement",
};

export interface TrackerCreate {
  status: "pending" | "done" | "failed";
  requestedAt: string;
  team?: string;
  note?: string;
  claimedAt?: string;
  claimedBy?: string;
  error?: string;
  createdKey?: string;
  createdAt?: string;
}

/** A pull request that looks like work on this issue (found by the read-only PR check). */
export interface LinkedPr {
  url: string;
  repo: string; // "owner/repo"
  number: number;
  title: string;
  state: "open" | "closed" | "merged" | "draft";
  author?: string;
  updatedAt?: string;
  matchedBy?: "title" | "body" | "branch" | "tracker-attachment";
}

export function isOpenLinkedPr(p: LinkedPr): boolean {
  return p.state === "open" || p.state === "draft";
}

/** Linked PRs, open/draft first, then most recently updated. */
export function sortedLinkedPrs(f: Feature): LinkedPr[] {
  return [...(f.linkedPrs ?? [])].sort(
    (a, b) => Number(isOpenLinkedPr(b)) - Number(isOpenLinkedPr(a)) || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
  );
}

/** Unassigned on the tracker but someone already has an open/draft PR for it. */
export function workStartedUnassigned(f: Feature): boolean {
  return !f.assignee && (f.linkedPrs ?? []).some(isOpenLinkedPr);
}

/** Pending write-back to the tracker (status move or transition, and/or assign-to-me). */
export interface TrackerSync {
  /** Status name the issue should end in. */
  target?: string;
  /** For a transition-based tracker: the transition to perform. */
  transition?: string;
  assignToMe?: boolean;
  /** "skipped" = the person dismissed it when the write-back rule asked first: it is not written. */
  status: "pending" | "done" | "failed" | "skipped";
  note?: string;
  queuedAt?: string;
  /** When the person released a write-back that waited for their yes. */
  releasedAt?: string;
  syncedAt?: string;
}

export interface Feature {
  key: string;
  title: string;
  /** Address of the issue page on the tracker. */
  issueUrl?: string;
  issueId?: string;
  /** Team (or project) on the tracker. */
  team?: string;
  /** Status name on the tracker. */
  trackerStatus?: string;
  /** triage | backlog | unstarted | started | completed | canceled. */
  trackerStatusCategory?: string;
  gitBranchName?: string;
  project?: string;
  /** Parent tracker issue ("epic"), when the issue has one. */
  parentKey?: string;
  labels?: string[];
  /** 0=None, 1=Urgent, 2=High, 3=Medium, 4=Low. */
  priority?: number;
  assignee?: string;
  source?: FeatureSource;
  /** PRs the read-only PR check matched to this issue. */
  linkedPrs?: LinkedPr[];
  /** When the PR check last ran for this feature; missing = never checked. */
  linkedPrsCheckedAt?: string;
  /** Candidate hidden from the pool by the human. */
  dismissed?: boolean;
  /** Pre-issue key this record was migrated from, or a local task's LOCAL-<n> key. */
  legacyKey?: string;
  /** Local tasks: the human's brief (markdown). */
  description?: string;
  taskKind?: TaskKind;
  /** Local tasks: related issue keys, PR URLs, commits, RECs. */
  related?: string[];
  trackerCreate?: TrackerCreate;
  /** Issue URL on an earlier tracker. */
  legacyUrl?: string;
  /** The issue's own created/updated timestamps (missing on older records). */
  issueCreatedAt?: string;
  issueUpdatedAt?: string;
  stage: Stage;
  analysis?: string;
  questions: Question[];
  gates: Gate[];
  /** Names of repos this feature touches. */
  repos: string[];
  /** Per-repo branch / worktree / PR state. */
  work: WorkItem[];
  testRuns: TestRun[];
  testReport?: TestReport;
  metrics?: {
    summary?: string;
    healthy?: boolean;
    details?: Record<string, unknown>;
  };
  parkedFrom?: Stage;
  testPlan?: string;
  inquiries?: Inquiry[];
  directives?: Directive[];
  trackerSync?: TrackerSync;
  /** Analyst's working notes, saved while researching. */
  analysisDraft?: string;
  /** The live claim on this feature by a working agent run. */
  lease?: Lease;
  /** Set while the stage's agent cannot be started (a capability to connect, an invalid definition); `reason` says what to do. */
  hold?: { agent: string; missing: string[]; reason: string; since: string };
  /** Step-boundary progress markers, newest last. */
  checkpoints?: Checkpoint[];
  /** Auto-recovery state after an interrupted analyst/implementer run. */
  recovery?: RecoveryState;
  logs: LogEntry[];
  history: HistoryEntry[];
  error?: string;
  createdAt: string;
  updatedAt: string;
}

/** Mirror of engine/state.ts Lease. */
export interface Lease {
  agent: string;
  stage: Stage;
  runId?: string;
  sessionId?: string;
  startedAt: string;
  heartbeatAt: string;
}

/** Mirror of engine/state.ts Checkpoint. */
export interface Checkpoint {
  ts: string;
  agent: string;
  phase: string;
  repo?: string;
  note?: string;
  runId?: string;
}

/** Mirror of engine/state.ts RecoveryState. */
export interface RecoveryState {
  status: "interrupted" | "recovering" | "exhausted";
  attempts: number;
  maxAttempts: number;
  reason?: string;
  interruptedRunId?: string;
  interruptedAt?: string;
  /** Why it is not resumed by itself though a rule would (the rule asks first, or is a dry run). */
  held?: string;
  nextAt?: string;
  runId?: string;
  mode?: "resume" | "fresh";
  lastAt?: string;
}

export type CloseResolution = "canceled" | "done";

export type Intent =
  | { kind: "answer"; key: string; questionId: string; answer: string }
  | { kind: "approve"; key: string; gateId: string; note?: string }
  | { kind: "reject"; key: string; gateId: string; note?: string }
  | { kind: "trigger"; key: string }
  | { kind: "stop"; key: string }
  | { kind: "retry"; key: string }
  | { kind: "park"; key: string }
  | { kind: "resume"; key: string }
  | { kind: "ask"; key: string; question: string }
  | { kind: "instruct"; key: string; instruction: string }
  | { kind: "finish"; key: string }
  | { kind: "close"; key: string; resolution?: CloseResolution; note?: string }
  | { kind: "claim"; key: string }
  | { kind: "dismiss"; key: string }
  | { kind: "delete"; key: string }
  | { kind: "create-issue"; key: string; team?: string; note?: string }
  /** Move a work item to a stage by hand (the way out of a stage the workflow no longer has). */
  | { kind: "move"; key: string; stage: string; note?: string };

/** A task created in the swarm that has no tracker issue (yet). */
export function isLocalTask(f: Feature): boolean {
  return f.source === "local" && !f.issueUrl;
}

// ---------------------------------------------------------------------------
// Agent run activity (live headless-run feed)
// ---------------------------------------------------------------------------

export interface RunEvent {
  kind: "system" | "text" | "tool" | "result" | "final" | "error";
  text: string;
}

// Which agent owns a stage is not known to the client: it comes from the server
// (config `workflow.stages`, GET /api/config) through `useStageAgent` in appConfig.ts.

export interface RunLog {
  active: boolean;
  events: RunEvent[];
}

export interface RepoDiff {
  repo: string;
  branch: string | null;
  base?: string;
  githubRepo: string | null;
  prUrl: string | null;
  stat?: string;
  diff?: string;
  truncated?: boolean;
  error?: string;
}

export interface FeatureDiff {
  key?: string;
  error?: string;
  repos: RepoDiff[];
}

/** Finished (done) or closed without finishing (canceled). */
export function isTerminal(stage: Stage): boolean {
  return stage === "done" || stage === "canceled";
}

/** Whole days since the issue (or, for older records, the swarm record) last changed. */
export function idleDays(f: Feature, now = Date.now()): number {
  const ts = Date.parse(f.issueUpdatedAt ?? f.updatedAt);
  return Number.isNaN(ts) ? 0 : Math.max(0, Math.floor((now - ts) / 86_400_000));
}

/** PRs in work[] that are still open on the code host. */
export function openPrCount(f: Feature): number {
  return (f.work ?? []).filter((w) => w.prStatus === "open" || w.prStatus === "approved" || w.prStatus === "changes_requested").length;
}

export const STALE_DAYS = [30, 60, 90, 180] as const;

/** True for a pool candidate (not yet claimed). */
export function isCandidate(f: Feature): boolean {
  return f.stage === "candidate";
}

/** A record of an earlier tracker that was never re-linked to a tracker issue. */
export function isLegacy(f: Feature): boolean {
  return Boolean(f.legacyKey) && f.legacyKey === f.key && !f.issueUrl;
}

export const PRIORITY_LABELS: Record<number, string> = {
  0: "No Priority",
  1: "Urgent",
  2: "High",
  3: "Medium",
  4: "Low",
};

/** Sort rank for the tracker priority: Urgent first, "No priority" last. */
export function priorityRank(p?: number): number {
  return !p ? 5 : p;
}

/** Short label for a tracker sync badge, e.g. "Tracker: In Review (Pending)" — with the tracker's configured name. */
export function trackerSyncLabel(t: TrackerSync): string {
  const what = [t.target ?? t.transition, t.assignToMe ? "Assign" : null].filter(Boolean).join(" + ") || "Sync";
  return `${trackerName()}: ${what}${t.status === "done" ? "" : ` (${t.status.charAt(0).toUpperCase()}${t.status.slice(1)})`}`;
}

// ---------------------------------------------------------------------------
// Agent display names (docs/UI_STYLE.md): one PascalCase word made from the id.
// ---------------------------------------------------------------------------

export { agentDisplayName } from "./shell/agentText";
