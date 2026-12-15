/**
 * Shared state contract of the swarm.
 *
 * The single source of truth for the swarm is a set of JSON files under
 * `.swarm/`. This module defines their shape and the read/write helpers used by
 * BOTH the engine/agents (indirectly, as the schema they must honor) and the UI
 * server (directly, by import). Keep it dependency-free so it runs anywhere.
 *
 * Records carry a `schema` version (STATE_VERSION). A record written by an
 * earlier version is brought to today's shape when it is read
 * (engine/migrations/state.ts) and written back in today's shape on its
 * next save, so both load.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

import {
  expandPath,
  lifecycleOfConfig,
  loadConfig,
  resolveProjects,
  saveConfig,
  statusMapOf,
  statusTargetParts,
  swarmRoot,
  type RepoConfig,
  type StatusCategory,
  type StatusTarget,
} from "./config.js";
import { isDecision, needsPerson, stageOf, waitingStages, type Lifecycle, type Stage } from "./lifecycle.js";
import { STATE_VERSION, migrateFeatureRecord, migrateIntent } from "./migrations/state.js";
import type { TestReport } from "./testing.js";

export type { RecoveryConfig, RepoConfig, StatusCategory, StatusTarget, SwarmConfig, TestingConfig, TrackerConfig } from "./config.js";
export { statusMapOf, statusTargetText } from "./config.js";
export { SYSTEM_STAGES, TERMINAL_STAGES, type Lifecycle, type Stage, type StageDefinition, type SystemStage } from "./lifecycle.js";
export { STATE_VERSION } from "./migrations/state.js";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * The data directory (it contains `.swarm/`): SWARM_DATA_DIR, else its earlier
 * name SWARM_ROOT, else the working directory (engine/config.ts `swarmRoot`).
 */
export const ROOT = swarmRoot();
export const SWARM_DIR = path.join(ROOT, ".swarm");
export const FEATURES_DIR = path.join(SWARM_DIR, "features");
export const INBOX_DIR = path.join(SWARM_DIR, "inbox");
export const LOGS_DIR = path.join(SWARM_DIR, "logs");

// ---------------------------------------------------------------------------
// Lifecycle stages
// ---------------------------------------------------------------------------

/**
 * A stage is an id of the configured lifecycle (config `workflow.stages`,
 * engine/lifecycle.ts) or one of the fixed stages every lifecycle has:
 * `done`, `canceled`, `failed`, `blocked`, `backlog`, `candidate`. The engine
 * reads what a stage is — who works it, where it leads — from the
 * definition; nothing here knows the name of a configured stage.
 */

let pinnedLifecycle: Lifecycle | undefined;
let lifecycleMemo: { key: string; lc: Lifecycle } | undefined;

/**
 * The lifecycle in effect: that of the config, read afresh when the config
 * changes. A caller that holds a definition of its own (a test) can pin it
 * with `setLifecycle`; `setLifecycle(undefined)` goes back to the config.
 */
export function lifecycle(): Lifecycle {
  if (pinnedLifecycle) return pinnedLifecycle;
  const workflow = loadConfig().workflow;
  const key = JSON.stringify(workflow);
  if (lifecycleMemo?.key !== key) lifecycleMemo = { key, lc: lifecycleOfConfig({ workflow }) };
  return lifecycleMemo.lc;
}

export function setLifecycle(lc: Lifecycle | undefined): void {
  pinnedLifecycle = lc;
}

/** Stages where the swarm is waiting on the human, not on an agent: gates, question stages, sign-offs and `blocked`. */
export function blockedStages(lc: Lifecycle = lifecycle()): Stage[] {
  return waitingStages(lc);
}

export function isBlocked(s: Stage, lc: Lifecycle = lifecycle()): boolean {
  return needsPerson(lc, s);
}

// ---------------------------------------------------------------------------
// Record shapes
// ---------------------------------------------------------------------------

export interface Question {
  id: string;
  text: string;
  /** Optional context the analyst attached to help the human answer. */
  context?: string;
  answer?: string;
  answeredAt?: string; // ISO
}

/** A question YOU ask the agents about a feature's implementation (answered by an agent). */
export interface Inquiry {
  id: string;
  question: string;
  askedAt: string; // ISO
  answer?: string;
  answeredAt?: string; // ISO
  status: "pending" | "answered";
}

/** A free-form instruction YOU give the agents to CARRY OUT on a feature (action-taking). */
export interface Directive {
  id: string;
  instruction: string;
  requestedAt: string; // ISO
  status: "pending" | "done" | "failed";
  result?: string; // what the agent did (markdown)
  finishedAt?: string;
}

export interface Gate {
  id: string;
  type: "approval";
  stage: Stage; // the stage to ENTER when this gate is approved
  /** Stage to return to when rejected (default: the `back` of the stage the item waits in). */
  onReject?: Stage;
  status: "pending" | "approved" | "rejected";
  note?: string; // human's note on the decision
  decidedAt?: string; // ISO
}

export interface TestRun {
  id: string;
  startedAt: string; // ISO
  finishedAt?: string;
  result: "pass" | "fail" | "running";
  summary?: string;
  details?: string;
  repo?: string; // which repo this run exercised (optional, for cross-repo features)
}

/**
 * Per-repo implementation state. A cross-repo feature has one WorkItem per repo
 * it touches; each gets its own branch, worktree, and PR.
 */
export interface WorkItem {
  repo: string; // matches a RepoConfig.name
  branch?: string;
  worktree?: string;
  prUrl?: string;
  prStatus?: "open" | "approved" | "changes_requested" | "merged" | "closed";
}

/**
 * Who is working a feature right now. Taken by the analyst/implementer at the
 * start of a run (`engine/cli.ts lease`), refreshed by every checkpoint, and
 * dropped on release or on any stage transition. A lease whose run is no
 * longer alive while the stage is unchanged means the work was interrupted.
 */
export interface Lease {
  agent: string;
  /** The stage the lease covers; stale once the feature has moved on. */
  stage: Stage;
  /** RunRegistry id of the headless run holding it (SWARM_RUN_ID), if any. */
  runId?: string;
  /** Harness session id of that run (SWARM_SESSION_ID), for a resume. */
  sessionId?: string;
  startedAt: string; // ISO
  heartbeatAt: string; // ISO
}

/** A progress marker an agent records at a step boundary, read back on resume. */
export interface Checkpoint {
  ts: string; // ISO
  agent: string;
  /** Short step id, e.g. "repos-determined", "branch-pushed", "verified". */
  phase: string;
  repo?: string;
  note?: string;
  runId?: string;
}

/**
 * Auto-recovery bookkeeping for an interrupted analyst/implementer run, written
 * by the UI server's recovery sweeper. Cleared on any stage transition, so the
 * attempt budget only counts consecutive interruptions of the same step.
 */
export interface RecoveryState {
  /** interrupted = waiting to resume; recovering = a resume run is going; exhausted = gave up. */
  status: "interrupted" | "recovering" | "exhausted";
  attempts: number;
  maxAttempts: number;
  /** Why the last run stopped short (e.g. "no final result (killed/crashed)"). */
  reason?: string;
  /** The run that was interrupted. */
  interruptedRunId?: string;
  interruptedAt?: string; // ISO
  /** Earliest time the next attempt may start (backoff). */
  nextAt?: string; // ISO
  /** The recovery run launched for it, and how. */
  runId?: string;
  mode?: "resume" | "fresh";
  lastAt?: string; // ISO
  /** Why the resume that was due was not started by the rule `recovery` (a dry run, it asks first): it then waits for the person. */
  held?: string;
}

export interface LogEntry {
  ts: string; // ISO
  agent: string;
  level: "info" | "warn" | "error";
  msg: string;
}

export interface HistoryEntry {
  ts: string; // ISO
  from: Stage | null;
  to: Stage;
  by: string; // agent or "ui" or "cron"
  note?: string;
  /** RunRegistry id of the headless run that made the change (SWARM_RUN_ID), if any. */
  runId?: string;
}

/** A pull request that references a feature's issue key (found by the pool PR check). */
export interface LinkedPr {
  url: string;
  repo: string; // "owner/repo"
  number: number;
  title: string;
  state: "open" | "closed" | "merged" | "draft";
  author?: string;
  updatedAt?: string; // ISO
  /** How the PR was matched: key in title/body, branch name, or a link attached to the issue on the tracker. */
  matchedBy?: "title" | "body" | "branch" | "tracker-attachment";
}

/**
 * Where a feature came from during discovery. `manual` = fetched by key from
 * the team backlog ("Add by ID"), e.g. another team's issue; it sits in the
 * backlog like a `team-pool` candidate but pruning leaves it alone. `local` = a task
 * the human created in the swarm itself (no tracker issue yet, key `LOCAL-<n>`);
 * it runs the full lifecycle and can get a tracker issue later (`create-issue`).
 */
export type FeatureSource = "assigned" | "team-pool" | "manual" | "local";

export const TASK_KINDS = ["regression", "bug", "task", "improvement"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/** A local task's request to get a tracker issue (task-tracker-creator agent). */
export interface TrackerCreate {
  status: "pending" | "done" | "failed";
  requestedAt: string; // ISO
  /** Team to create it in; default tracker.team. */
  team?: string;
  note?: string;
  claimedAt?: string;
  claimedBy?: string;
  error?: string;
  /** Set when created: the issue key the record was re-keyed to. */
  createdKey?: string;
  createdAt?: string;
}

export interface Feature {
  /** Version of the record's shape (STATE_VERSION). Absent on records written before versioning. */
  schema?: number;
  key: string; // the tracker's issue key, e.g. "PROJ-123" (or LOCAL-<n> for a local task)
  title: string;
  /** Address of the issue page on the tracker. */
  issueUrl?: string;
  /** The tracker's internal id of the issue (stable even if the key changes). */
  issueId?: string;
  /** Team (or project) the issue lives in. */
  team?: string;
  /** Current status name on the tracker, as last seen by discovery/sync. */
  trackerStatus?: string;
  /** Neutral category of that status: triage | backlog | unstarted | started | completed | canceled. */
  trackerStatusCategory?: StatusCategory;
  /** Branch name the tracker suggests — using it lets the tracker link PRs to the issue. */
  gitBranchName?: string;
  project?: string;
  /** Key of the parent issue (the "epic"), if any. */
  parentKey?: string;
  labels?: string[];
  /** 0=None, 1=Urgent, 2=High, 3=Medium, 4=Low. */
  priority?: number;
  /** The issue's size estimate on the tracker (points), when it has one. */
  estimate?: number;
  /** The issue's own timestamps — how old it really is (ISO). */
  issueCreatedAt?: string;
  issueUpdatedAt?: string;
  assignee?: string;
  source?: FeatureSource;
  /** Pull requests referencing this issue — work may already be underway even if unassigned. */
  linkedPrs?: LinkedPr[];
  /** When the PR check last ran for this feature (ISO). */
  linkedPrsCheckedAt?: string;
  /** Candidate hidden from the pool by the human; discovery won't resurface it. */
  dismissed?: boolean;
  /** Key this record had before it was re-keyed: its key on an earlier tracker, or the LOCAL-<n> key of a local task. */
  legacyKey?: string;
  /** Local tasks: the human's brief — what happened, how to reproduce, what's expected (markdown). */
  description?: string;
  /** Local tasks: what kind of work it is; a regression gets a confirm-first analysis. */
  taskKind?: TaskKind;
  /** Local tasks: related issue keys, PR URLs, commits or other references (e.g. the fix that regressed). */
  related?: string[];
  /** Local tasks: request / result of creating its tracker issue. */
  trackerCreate?: TrackerCreate;
  /** Issue URL on an earlier tracker, kept for reference. */
  legacyUrl?: string;
  stage: Stage;
  /** Analyst's written analysis (markdown). */
  analysis?: string;
  /** Analyst's working notes, saved as research progresses so a resume doesn't redo it. */
  analysisDraft?: string;
  /** The live claim on this feature by a working agent (see Lease). */
  lease?: Lease;
  /**
   * Set by the engine while the stage's agent cannot be started: a capability
   * it requires is not connected, or its definition is not valid. Cleared as
   * soon as it can run again. The feature stays in its stage meanwhile.
   */
  hold?: Hold;
  /** Step-boundary progress markers, newest last (capped). */
  checkpoints?: Checkpoint[];
  /** Auto-recovery state after an interrupted run. */
  recovery?: RecoveryState;
  /** What the analysis says of the change, for the gate policies that read it (engine/automation.ts `maxRisk`, `maxSize`): written by the analyst with `patch`. */
  assessment?: { risk?: "low" | "medium" | "high"; size?: "S" | "M" | "L" | "XL"; note?: string };
  questions: Question[];
  gates: Gate[];
  /** Names of the repos this feature touches (analyst-determined). */
  repos: string[];
  /** Per-repo branch / worktree / PR state. One entry per repo in `repos`. */
  work: WorkItem[];
  testRuns: TestRun[];
  /** Pre-PR test rounds with per-case evidence, written by the testing-agent (engine/testing.ts). */
  testReport?: TestReport;
  metrics?: {
    summary?: string;
    healthy?: boolean;
    details?: Record<string, unknown>;
  };
  /** When parked to backlog, the stage to return to on resume. */
  parkedFrom?: Stage;
  /** Human-facing manual test guide (markdown), written by the tester. */
  testPlan?: string;
  /** Questions YOU asked about the implementation, answered by an agent. */
  inquiries?: Inquiry[];
  /** Free-form instructions YOU gave the agents to carry out. */
  directives?: Directive[];
  /**
   * Pending write-back to the tracker. The engine queues it deterministically (a
   * stage transition whose stage maps to a tracker status, or a claim); the
   * tracker-sync agent performs it and flips `status` to done/failed.
   */
  trackerSync?: TrackerSync;
  logs: LogEntry[];
  history: HistoryEntry[];
  error?: string;
  createdAt: string; // ISO
  updatedAt: string; // ISO
}

/** Why a feature's next agent is not started (see `Feature.hold`). */
export interface Hold {
  agent: string;
  /** Required capabilities no connector provides (empty when the definition itself is the problem). */
  missing: string[];
  /** What to do about it, e.g. "blocked: … — connect tracker.issue.get in Settings (Connectors)". */
  reason: string;
  since: string; // ISO
}

/** Whether a feature has an issue in the tracker. A local task and a record carried over from an earlier tracker have none. */
export function inTracker(f: Pick<Feature, "source" | "legacyKey" | "key" | "issueUrl">): boolean {
  if (f.source === "local") return false;
  return !(f.legacyKey !== undefined && f.legacyKey === f.key && !f.issueUrl);
}

export interface TrackerSync {
  /** Status name the issue should end in, e.g. "In Review". Omitted when only assigning or when only a transition is known. */
  target?: string;
  /** For a transition-based tracker: the transition to perform (name or id). */
  transition?: string;
  /** Also assign the issue to the user (set by a claim). */
  assignToMe?: boolean;
  /** skipped = the person dismissed it (the rule that writes back asked first): it is not written. */
  status: "pending" | "done" | "failed" | "skipped";
  note?: string;
  queuedAt?: string; // ISO
  syncedAt?: string; // ISO
  /** Set when the person released a write-back that the rule held for them: it may be written by whoever flushes write-backs. */
  releasedAt?: string; // ISO
}

/** Status map transition() consults: one a caller set, else the config's (`tracker.statusMap`, or what the stages of the workflow say). */
let activeStatusMap: Record<string, StatusTarget> | undefined;

export function setStatusMap(map: Record<string, StatusTarget> | undefined): void {
  activeStatusMap = map;
}

/** Where the active status map sends a stage, if anywhere. */
export function statusTargetFor(stage: Stage): StatusTarget | undefined {
  const map = activeStatusMap ?? (pinnedLifecycle ? statusMapOf({ workflow: { stages: [...pinnedLifecycle.stages, ...pinnedLifecycle.system] } }) : statusMapOf(loadConfig()));
  return Object.prototype.hasOwnProperty.call(map, stage) ? map[stage] : undefined;
}

// ---------------------------------------------------------------------------
// Inbox intents (UI -> engine)
// ---------------------------------------------------------------------------

export type Intent =
  | { kind: "answer"; key: string; questionId: string; answer: string }
  | { kind: "approve"; key: string; gateId: string; note?: string; by?: string } // `by`: who decided when it was not a person ("automation:<rule>")
  | { kind: "reject"; key: string; gateId: string; note?: string }
  | { kind: "trigger"; key: string } // run this feature's next step now
  | { kind: "stop"; key: string } // pause/abort this feature
  | { kind: "retry"; key: string } // re-run a failed feature
  | { kind: "park"; key: string } // move to backlog (out of active flow)
  | { kind: "resume"; key: string } // bring back from backlog
  | { kind: "ask"; key: string; question: string } // ask the agents about the implementation
  | { kind: "instruct"; key: string; instruction: string } // tell the agents to DO something
  | { kind: "finish"; key: string } // mark a merged/tested feature done (+ queue the tracker's done-sync)
  | { kind: "claim"; key: string; by?: string } // take a pool candidate: assign to me on the tracker, enter the flow
  | { kind: "dismiss"; key: string } // hide a pool candidate from the board
  | { kind: "close"; key: string; resolution?: "canceled" | "done"; note?: string } // close an old task here AND on the tracker
  | { kind: "delete"; key: string } // remove a finished feature's record from the board
  | { kind: "move"; key: string; stage: Stage; note?: string; by?: string } // a person's move to any stage of the workflow (the way out of a stage that was removed)
  | { kind: "create-issue"; key: string; team?: string; note?: string }; // local task → create its tracker issue

export interface InboxEnvelope {
  id: string;
  ts: string; // ISO
  source: "ui";
  intent: Intent;
}

// ---------------------------------------------------------------------------
// Time — callers pass `now` so the engine stays deterministic where needed.
// ---------------------------------------------------------------------------

export function nowIso(): string {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// IO helpers
// ---------------------------------------------------------------------------

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2));
  await fs.rename(tmp, file);
}

/** A feature key becomes a file name: refuse anything that could leave the features directory. */
export function isSafeFeatureKey(key: unknown): key is string {
  return typeof key === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key) && !key.includes("..");
}

function featureFile(key: string): string {
  if (!isSafeFeatureKey(key)) throw new Error(`not a usable feature key: ${JSON.stringify(key)}`);
  return path.join(FEATURES_DIR, `${key}.json`);
}

export async function listFeatures(): Promise<Feature[]> {
  await ensureDir(FEATURES_DIR);
  const files = (await fs.readdir(FEATURES_DIR)).filter((f) => f.endsWith(".json"));
  const out: Feature[] = [];
  for (const f of files) {
    const rec = await readJson<Feature>(path.join(FEATURES_DIR, f));
    if (rec) out.push(migrateFeatureRecord(rec));
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

export async function getFeature(key: string): Promise<Feature | null> {
  if (!isSafeFeatureKey(key)) return null; // no record can have such a key
  const rec = await readJson<Feature>(featureFile(key));
  return rec ? migrateFeatureRecord(rec) : null;
}

export async function saveFeature(feature: Feature): Promise<void> {
  migrateFeatureRecord(feature); // a record patched with old field names is still written in today's shape
  feature.schema = STATE_VERSION;
  feature.updatedAt = nowIso();
  await writeJsonAtomic(featureFile(feature.key), feature);
}

/**
 * Delete a feature's record from the store. Returns true if a file was removed,
 * false if there was nothing to delete. This only touches the local `.swarm`
 * JSON record — it does NOT clean up git worktrees, branches, or remote PRs
 * (those side effects belong to the agents, not this pure state layer).
 */
export async function deleteFeature(key: string): Promise<boolean> {
  if (!isSafeFeatureKey(key)) return false;
  try {
    await fs.unlink(featureFile(key));
    return true;
  } catch (err: any) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

/** Tracker metadata fields discovery refreshes on every pass. */
const TRACKER_FIELDS = [
  "title",
  "issueUrl",
  "issueId",
  "team",
  "trackerStatus",
  "trackerStatusCategory",
  "gitBranchName",
  "project",
  "parentKey",
  "labels",
  "priority",
  "estimate",
  "issueCreatedAt",
  "issueUpdatedAt",
  "assignee",
] as const;

/**
 * Create or merge a freshly-discovered tracker issue into the store.
 *
 * - New `assigned` issues start at the first stage of the lifecycle; new
 *   `team-pool` and `manual` issues start at `candidate` (out of the flow
 *   until claimed).
 * - An existing `candidate` that is now `assigned` to the user (claimed in
 *   the tracker directly) is promoted to the first stage.
 * - Otherwise only tracker metadata is refreshed; the stage is never touched.
 */
export async function upsertDiscovered(
  partial: Pick<Feature, "key" | "title"> & Partial<Feature>,
): Promise<{ feature: Feature; created: boolean; promoted: boolean }> {
  const existing = await getFeature(partial.key);
  if (existing) {
    // Once a branch exists the name is frozen: the tracker's suggestion changes with
    // the issue title, and a renamed branch would orphan the pushed work.
    const hasBranch = existing.work.some((w) => w.branch);
    for (const k of TRACKER_FIELDS) {
      if (k === "gitBranchName" && hasBranch && existing.gitBranchName) continue;
      if (partial[k] !== undefined) (existing as any)[k] = partial[k];
    }
    let promoted = false;
    if (existing.stage === "candidate" && partial.source === "assigned") {
      existing.source = "assigned";
      existing.dismissed = undefined;
      transition(existing, lifecycle().entry, "cron", "assigned to you on the tracker");
      promoted = true;
    }
    await saveFeature(existing);
    return { feature: existing, created: false, promoted };
  }
  const ts = nowIso();
  const stage: Stage = partial.source === "team-pool" || partial.source === "manual" ? "candidate" : lifecycle().entry;
  const fresh: Feature = {
    schema: STATE_VERSION,
    key: partial.key,
    title: partial.title,
    source: partial.source ?? "assigned",
    stage,
    questions: [],
    gates: [],
    repos: [],
    work: [],
    testRuns: [],
    logs: [],
    history: [{ ts, from: null, to: stage, by: "cron" }],
    createdAt: ts,
    updatedAt: ts,
  };
  for (const k of TRACKER_FIELDS) {
    if (partial[k] !== undefined) (fresh as any)[k] = partial[k];
  }
  await saveFeature(fresh);
  return { feature: fresh, created: true, promoted: false };
}

/**
 * Rename a feature record (e.g. a local task → the key of its new tracker issue).
 * Keeps the full record, records the old key in `legacyKey`. Fails if the new
 * key already exists.
 */
export async function rekeyFeature(oldKey: string, newKey: string): Promise<Feature> {
  const f = await getFeature(oldKey);
  if (!f) throw new Error(`feature not found: ${oldKey}`);
  if (await getFeature(newKey)) throw new Error(`target key already exists: ${newKey}`);
  f.legacyKey = f.legacyKey ?? oldKey;
  f.key = newKey;
  await saveFeature(f);
  await deleteFeature(oldKey);
  return f;
}

/** Next free LOCAL-<n> key (counts live keys and local tasks already re-keyed to a tracker issue). */
export async function nextLocalKey(): Promise<string> {
  let max = 0;
  for (const f of await listFeatures()) {
    for (const k of [f.key, f.legacyKey]) {
      const m = k && /^LOCAL-(\d+)$/.exec(k);
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return `LOCAL-${max + 1}`;
}

/**
 * Create a task that isn't on the tracker yet. It enters the normal lifecycle at
 * the first stage (its agent picks it up), or `backlog` when `startNow` is false.
 * No tracker write-back happens until it gets an issue (`linkTrackerIssue`).
 */
/**
 * Branch name for a local task, from its title: lowercase ASCII words joined
 * by "-", at most 60 chars (cut at a word boundary), e.g. "Order search
 * regression after #1445" → "order-search-regression-after-1445".
 * Undefined when the title has no usable characters (the key is used then).
 */
export function branchSlug(title: string, max = 60): string | undefined {
  const ascii = title
    .replace(/[æÆ]/g, "ae")
    .replace(/[øØ]/g, "o")
    .replace(/[åÅ]/g, "a")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!ascii) return undefined;
  if (ascii.length <= max) return ascii;
  const cut = ascii.slice(0, max);
  const i = cut.lastIndexOf("-");
  return (i >= max / 2 ? cut.slice(0, i) : cut).replace(/-+$/, "");
}

/** A branch name no other feature uses yet (adds -2, -3, … on a clash). */
async function uniqueBranchName(base: string | undefined): Promise<string | undefined> {
  if (!base) return undefined;
  const taken = new Set(
    (await listFeatures()).flatMap((f) => [f.gitBranchName, ...f.work.map((w) => w.branch)]).filter((b): b is string => !!b),
  );
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

export async function createLocalTask(input: {
  title: string;
  description: string;
  taskKind: TaskKind;
  related?: string[];
  repos?: string[];
  priority?: number;
  startNow?: boolean;
}): Promise<Feature> {
  const key = await nextLocalKey();
  const ts = nowIso();
  const entry = lifecycle().entry;
  const stage: Stage = input.startNow === false ? "backlog" : entry;
  const gitBranchName = await uniqueBranchName(branchSlug(input.title));
  const f: Feature = {
    schema: STATE_VERSION,
    key,
    title: input.title,
    source: "local",
    gitBranchName,
    taskKind: input.taskKind,
    description: input.description,
    related: input.related?.length ? input.related : undefined,
    priority: input.priority,
    stage,
    parkedFrom: stage === "backlog" ? entry : undefined,
    questions: [],
    gates: [],
    repos: input.repos ?? [],
    work: [],
    testRuns: [],
    logs: [{ ts, agent: "ui", level: "info", msg: `local ${input.taskKind} created${stage === "backlog" ? " (parked until started)" : ""}` }],
    history: [{ ts, from: null, to: stage, by: "ui", note: "created as a local task" }],
    createdAt: ts,
    updatedAt: ts,
  };
  await saveFeature(f);
  return f;
}

/**
 * A local task got its tracker issue: re-key LOCAL-<n> → the issue key,
 * keep LOCAL-<n> as legacyKey, take the issue's metadata, and queue a status
 * write-back so the tracker matches the current stage. Fails if the key is taken.
 */
export async function linkTrackerIssue(
  localKey: string,
  issue: Pick<Feature, "issueUrl" | "issueId"> & { key: string } & Partial<Pick<Feature, "team" | "trackerStatus" | "trackerStatusCategory" | "gitBranchName" | "assignee">>,
): Promise<Feature> {
  const before = await getFeature(localKey);
  if (!before) throw new Error(`feature not found: ${localKey}`);
  if (before.source !== "local") throw new Error(`${localKey} is not a local task`);
  if (before.issueId || before.issueUrl) throw new Error(`${localKey} already has a tracker issue`);
  if (before.trackerCreate?.status !== "pending" || !before.trackerCreate.claimedAt)
    throw new Error(`${localKey} has no claimed issue creation (claim-issue-create first)`);
  const f = await rekeyFeature(localKey, issue.key);
  f.issueUrl = issue.issueUrl;
  f.issueId = issue.issueId;
  // Keep the task's own branch name once a branch exists — the work is already on it.
  const hasBranch = f.work.some((w) => w.branch);
  for (const k of ["team", "trackerStatus", "trackerStatusCategory", "gitBranchName", "assignee"] as const) {
    if (k === "gitBranchName" && hasBranch) continue;
    if (issue[k] !== undefined) (f as any)[k] = issue[k];
  }
  // From now on it behaves like any issue assigned to the user (discovery keeps it, status syncs).
  f.source = "assigned";
  f.issueCreatedAt = f.issueCreatedAt ?? nowIso();
  f.trackerCreate = { ...(f.trackerCreate ?? { requestedAt: nowIso() }), status: "done", createdKey: issue.key, createdAt: nowIso(), error: undefined };
  queueStatusSync(f, statusTargetFor(f.stage));
  f.logs.push({ ts: nowIso(), agent: "task-tracker-creator", level: "info", msg: `tracker issue ${issue.key} created; re-keyed from ${localKey}` });
  await saveFeature(f);
  return f;
}

export function transition(
  feature: Feature,
  to: Stage,
  by: string,
  note?: string,
): Feature {
  const runId = process.env.SWARM_RUN_ID || undefined;
  feature.history.push({ ts: nowIso(), from: feature.stage, to, by, note, ...(runId ? { runId } : {}) });
  if (to !== feature.stage) {
    // Moving on ends the current step: its lease and recovery budget no longer apply.
    feature.lease = undefined;
    feature.recovery = undefined;
    feature.hold = undefined;
  }
  feature.stage = to;
  openDecision(feature, to);
  queueStatusSync(feature, statusTargetFor(to));
  return feature;
}

/** The id of the decision the engine opens for a stage a person decides (a gate, a sign-off). */
export const decisionId = (stage: Stage): string => `gate-${stage}`;

/**
 * Entering a stage a person decides (a gate, or a wait for a sign-off) needs
 * a pending decision on the record: that is what Approve and Reject act on.
 * An agent may have put one there itself; otherwise the engine opens it from
 * the definition — approve → the stage's `next`, reject → its `back`.
 */
function openDecision(feature: Feature, stage: Stage): void {
  const def = stageOf(pinnedLifecycle ?? safeLifecycle(), stage);
  if (!def || !isDecision(def) || !def.next) return;
  if (feature.gates.some((g) => g.status === "pending")) return;
  const id = decisionId(stage);
  const fresh: Gate = { id, type: "approval", stage: def.next, ...(def.back ? { onReject: def.back } : {}), status: "pending" };
  const at = feature.gates.findIndex((g) => g.id === id);
  if (at >= 0) feature.gates[at] = fresh;
  else feature.gates.push(fresh);
}

/** The lifecycle, or an empty one when the config cannot be read (a transition is never lost to a broken config file). */
function safeLifecycle(): Lifecycle {
  try {
    return lifecycle();
  } catch {
    return lifecycleOfConfig({ workflow: { stages: [] } });
  }
}

/**
 * Queue a status write-back to the tracker if `target` differs from what the
 * tracker shows. `target` is a status name, or a transition (with, ideally,
 * the status it ends in). Preserves a pending assign-to-me from a claim so
 * the two travel together.
 */
export function queueStatusSync(feature: Feature, target: StatusTarget | undefined): void {
  const want = statusTargetParts(target);
  // Records with no tracker issue (local tasks, records of an earlier tracker) never sync.
  if (!want || !(feature.issueId || feature.issueUrl)) return;
  const pendingAssign =
    feature.trackerSync?.status === "pending" && feature.trackerSync.assignToMe === true;
  if (!pendingAssign && want.status && feature.trackerStatus?.toLowerCase() === want.status.toLowerCase()) {
    // The tracker already shows the target: settle any stale pending/failed sync so
    // the UI doesn't keep reporting an old write-back that no longer applies.
    if (feature.trackerSync && feature.trackerSync.status !== "done") {
      feature.trackerSync = { target: want.status, status: "done", note: "already on the tracker", syncedAt: nowIso() };
    }
    return;
  }
  feature.trackerSync = {
    ...(want.status ? { target: want.status } : {}),
    ...(want.transition ? { transition: want.transition } : {}),
    assignToMe: pendingAssign || undefined,
    status: "pending",
    queuedAt: nowIso(),
  };
}

export function log(
  feature: Feature,
  agent: string,
  level: LogEntry["level"],
  msg: string,
): void {
  feature.logs.push({ ts: nowIso(), agent, level, msg });
  if (feature.logs.length > 500) feature.logs = feature.logs.slice(-500);
}

// ---------------------------------------------------------------------------
// Inbox
// ---------------------------------------------------------------------------

export async function enqueueIntent(intent: Intent, id: string): Promise<void> {
  await ensureDir(INBOX_DIR);
  const env: InboxEnvelope = { id, ts: nowIso(), source: "ui", intent };
  await writeJsonAtomic(path.join(INBOX_DIR, `${env.ts.replace(/[:.]/g, "-")}-${id}.json`), env);
}

export async function drainInbox(): Promise<InboxEnvelope[]> {
  await ensureDir(INBOX_DIR);
  const files = (await fs.readdir(INBOX_DIR)).filter((f) => f.endsWith(".json")).sort();
  const out: InboxEnvelope[] = [];
  for (const f of files) {
    const full = path.join(INBOX_DIR, f);
    const env = await readJson<InboxEnvelope>(full);
    if (env) {
      if (env.intent) migrateIntent(env.intent);
      out.push(env);
    }
    await fs.rm(full, { force: true });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Repository registry (config.repos) — edited from the UI's Repos tab / CLI
// ---------------------------------------------------------------------------

const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Unfinished features whose `repos` include `name` (removing it would strand them). */
export async function featuresUsingRepo(name: string): Promise<string[]> {
  return (await listFeatures())
    .filter((f) => f.stage !== "done" && f.stage !== "canceled" && f.repos.includes(name))
    .map((f) => f.key);
}

/**
 * Register a repo the swarm may work in. Fails if the name is taken. The
 * checkout path is machine-specific, so it goes to the local config file;
 * everything else goes to the committable profile.
 */
export async function addRepo(repo: RepoConfig): Promise<RepoConfig[]> {
  if (!REPO_NAME_RE.test(repo.name)) throw new Error(`bad repo name '${repo.name}' (letters, digits, . _ -)`);
  if (repo.githubRepo && !/^[\w.-]+\/[\w.-]+$/.test(repo.githubRepo)) {
    throw new Error(`the repository must be "owner/repo", got '${repo.githubRepo}'`);
  }
  if (repo.path) expandPath(repo.path, { root: ROOT }); // throws on an unset ${VAR}
  saveConfig((profile) => {
    const projects = (profile.projects ??= []);
    if (loadConfig().projects.some((r) => r.name === repo.name)) throw new Error(`repo '${repo.name}' is already registered`);
    const entry: NonNullable<typeof projects>[number] = { name: repo.name };
    if (repo.githubRepo) entry.repo = repo.githubRepo;
    if (repo.description) entry.description = repo.description;
    profile.projects = [...projects.filter((r) => r?.name !== "SET-ME"), entry];
  });
  if (repo.path) {
    saveConfig(
      (local) => {
        local.projects = [...(local.projects ?? []).filter((r) => r?.name !== repo.name), { name: repo.name, path: repo.path }];
      },
      { layer: "local" },
    );
  }
  return repoRegistry();
}

/**
 * Unregister a repo. Refuses while unfinished features touch it unless
 * `force` — their worktrees/PRs are left alone either way.
 */
export async function removeRepo(name: string, force = false): Promise<RepoConfig[]> {
  if (!loadConfig().projects.some((r) => r.name === name)) throw new Error(`repo '${name}' is not registered`);
  const users = await featuresUsingRepo(name);
  if (users.length && !force) {
    throw new Error(`repo '${name}' is used by unfinished features: ${users.join(", ")} (pass force to remove anyway)`);
  }
  const drop = (layer: { projects?: Array<{ name?: string } | undefined> }) => {
    if (layer.projects) layer.projects = layer.projects.filter((r) => r?.name !== name);
  };
  saveConfig(drop);
  saveConfig(drop, { layer: "local" });
  return repoRegistry();
}

/** The repo registry (config.projects) with checkout paths made absolute. */
export function repoRegistry(): RepoConfig[] {
  return resolveProjects(loadConfig(), { root: ROOT });
}
