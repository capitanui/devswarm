/**
 * State contract of the pull-request list (module `myPullRequests`).
 *
 * Every open pull request the user authored (any repo, not only swarm features) —
 * plus the ones closed/merged recently, kept with their `state` so the UI can
 * show them behind a filter —
 * refreshed by the read-only `my-prs-sync` agent through the code-host connector,
 * plus the ACTIONS the user asks an agent to take on a PR (update the branch,
 * rebase, fix failing checks, address review comments, free-form). Actions are
 * carried out by the `pr-doctor` agent.
 *
 *   .swarm/prs/snapshot.json        { syncedAt, prs: PullRequest[] }
 *   .swarm/prs/actions/<id>.json    PrAction
 *
 * Same rules as engine/state.ts: plain JSON, deterministic helpers, no network.
 * Agents mutate this state ONLY through `npx tsx engine/prs-cli.ts`.
 *
 * SHARED CONTRACT between the engine, the agents, the UI server
 * (ui/server/prs.ts) and the client (ui/client/src/prTypes.ts).
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { codeHostOf } from "./codehost.js";
import { issueKeyRegex, loadConfig } from "./config.js";
import { migratePrRecord } from "./migrations/state.js";
import { SWARM_DIR, nowIso } from "./state.js";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export const PRS_DIR = path.join(SWARM_DIR, "prs");
export const SNAPSHOT_FILE = path.join(PRS_DIR, "snapshot.json");
export const ACTIONS_DIR = path.join(PRS_DIR, "actions");
export const PR_LOGS_DIR = path.join(SWARM_DIR, "logs");

// ---------------------------------------------------------------------------
// Pull requests
// ---------------------------------------------------------------------------

/** "<owner>/<repo>#<number>", e.g. "acme/shop-api#351" (engine/codehost.ts). */
export type PrId = string;

export function prId(owner: string, repo: string, number: number): PrId {
  return codeHostOf(undefined).prId(owner, repo, number);
}

export function parsePrId(id: string): { owner: string; repo: string; number: number } | null {
  return codeHostOf(undefined).parsePrId(id);
}

export interface FailingCheck {
  name: string;
  url?: string;
  /** Conclusion as the code host reports it: failure | timed_out | cancelled | action_required. */
  conclusion?: string;
  /** First lines of the check's output/annotations, when available. */
  summary?: string;
}

export interface PullRequest {
  id: PrId;
  owner: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  /** open, or closed/merged within the sync's lookback. Defaults to "open". */
  state: "open" | "closed" | "merged";
  closedAt?: string; // ISO — closed or merged time
  draft: boolean;
  headRef?: string;
  baseRef?: string;
  headSha?: string;
  /** True when the head branch lives in a fork (pr-doctor won't push there). */
  fromFork?: boolean;
  /**
   * clean = mergeable and up to date; behind = base moved ahead (update/rebase);
   * conflicting = merge conflicts; blocked = required reviews/checks missing;
   * unstable = non-required checks failing; unknown = the code host hasn't computed it.
   */
  mergeState: "clean" | "behind" | "conflicting" | "blocked" | "unstable" | "unknown";
  checks: {
    state: "success" | "failure" | "pending" | "none";
    total: number;
    passed: number;
    failing: FailingCheck[];
  };
  review: {
    decision: "approved" | "changes_requested" | "review_required" | "none";
    unresolvedThreads?: number;
    reviewers?: string[];
  };
  labels?: string[];
  /** The size of the change at `headSha`, as the code host reports it. Absent = unknown (a size limit of an automation rule then does not pass). */
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  /** Issue key parsed from the title/branch (config tracker.keyPattern). */
  issueKey?: string;
  /** Swarm feature whose work[].prUrl is this PR, if any. */
  featureKey?: string;
  /** Local checkout for this repo (config.repos[].path), if known. */
  localPath?: string;
  createdAt?: string; // ISO
  updatedAt?: string; // ISO
  /** When this PR's fields were last refreshed. */
  refreshedAt: string; // ISO
}

export interface PrSnapshot {
  syncedAt?: string; // ISO — last full sync
  /** Set while a full sync is running (cleared by `sync`). */
  syncRequestedAt?: string;
  /** Last lightweight status refresh (checks / mergeability / reviews only). */
  statusAt?: string;
  prs: PullRequest[];
}

// ---------------------------------------------------------------------------
// Actions — what the user asked an agent to do on a PR
// ---------------------------------------------------------------------------

export const ACTION_KINDS = [
  "update-branch", // merge the base into the head via the code host (no local checkout)
  "rebase", // rebase the head onto the base locally, resolve, re-verify, force-with-lease
  "fix-checks", // read failing CI, reproduce locally, fix, push
  "address-review", // fix unresolved review threads, push (no comment replies unless asked)
  "close", // close the PR on the code host (no merge, branch kept); the instruction may hold a closing comment
  "instruct", // free-form instruction scoped to this PR
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export interface PrAction {
  id: string;
  prId: PrId;
  kind: ActionKind;
  /** Required for `instruct`; optional extra guidance for the others. */
  instruction?: string;
  status: "queued" | "running" | "done" | "failed" | "needs_you";
  /** Markdown: what the agent did, commits pushed, what's left. */
  result?: string;
  /** Commits the agent pushed. */
  pushed?: string[];
  requestedAt: string; // ISO
  startedAt?: string;
  finishedAt?: string;
  /** stream-json log of the agent run, under .swarm/logs/. */
  logFile?: string;
  /** "auto" when the server queued it (auto update-branch), else the user. */
  trigger?: "user" | "auto";
}

// ---------------------------------------------------------------------------
// IO helpers
// ---------------------------------------------------------------------------

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2));
  await fs.rename(tmp, file);
}

export async function readSnapshot(): Promise<PrSnapshot> {
  const snap = (await readJson<PrSnapshot>(SNAPSHOT_FILE)) ?? { prs: [] };
  // Snapshots written before the tracker fields were renamed load too (engine/migrations/state.ts).
  if (Array.isArray(snap.prs)) snap.prs.forEach((pr) => migratePrRecord(pr));
  return snap;
}

export async function writeSnapshot(s: PrSnapshot): Promise<void> {
  s.prs.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  await writeJsonAtomic(SNAPSHOT_FILE, s);
}

function isSafeActionId(id: string): boolean {
  return /^[A-Za-z0-9-]{1,64}$/.test(id);
}

function actionFile(id: string): string {
  if (!isSafeActionId(id)) throw new Error(`bad action id: ${id}`);
  return path.join(ACTIONS_DIR, `${id}.json`);
}

export async function listActions(): Promise<PrAction[]> {
  await fs.mkdir(ACTIONS_DIR, { recursive: true });
  const out: PrAction[] = [];
  for (const f of (await fs.readdir(ACTIONS_DIR)).filter((x) => x.endsWith(".json"))) {
    const a = await readJson<PrAction>(path.join(ACTIONS_DIR, f));
    if (a) out.push(a);
  }
  return out.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
}

export async function getAction(id: string): Promise<PrAction | null> {
  return isSafeActionId(id) ? readJson<PrAction>(actionFile(id)) : null;
}

export async function saveAction(a: PrAction): Promise<void> {
  await writeJsonAtomic(actionFile(a.id), a);
}

/** Queue a new action. Refuses a second unfinished action of the same kind on the same PR. */
export async function requestAction(
  id: PrId,
  kind: ActionKind,
  instruction?: string,
  trigger: PrAction["trigger"] = "user",
): Promise<{ action: PrAction; created: boolean }> {
  const open = (await listActions()).find(
    (a) => a.prId === id && a.kind === kind && (a.status === "queued" || a.status === "running"),
  );
  if (open && kind !== "instruct") return { action: open, created: false };
  const action: PrAction = {
    id: randomUUID().slice(0, 8),
    prId: id,
    kind,
    instruction: instruction?.trim() || undefined,
    trigger,
    status: "queued",
    requestedAt: nowIso(),
  };
  await saveAction(action);
  return { action, created: true };
}

/**
 * The first issue key (config `tracker.keyPattern`) in a title or branch
 * name. A branch name is usually lower case, so each text is also tried in
 * upper case.
 */
export function parseIssueKey(...texts: Array<string | undefined>): string | undefined {
  let re: RegExp;
  try {
    re = issueKeyRegex(loadConfig(), "");
  } catch {
    return undefined; // no usable config: no key can be recognised
  }
  for (const t of texts) {
    if (!t) continue;
    const m = re.exec(t) ?? re.exec(t.toUpperCase());
    if (m) return m[0];
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Ready-to-merge notifications
// ---------------------------------------------------------------------------

export const NOTIFY_FILE = path.join(PRS_DIR, "notifications.json");

/**
 * Ready to merge: open, not draft, CI green (or no checks), nobody requesting
 * changes, and the code host says the merge is clean (required reviews/checks met,
 * up to date where the repo requires it).
 */
export function isReadyToMerge(pr: PullRequest): boolean {
  return (
    (pr.state ?? "open") === "open" &&
    !pr.draft &&
    pr.mergeState === "clean" &&
    (pr.checks.state === "success" || pr.checks.state === "none") &&
    pr.review.decision !== "changes_requested"
  );
}

export interface PrNotification {
  id: string;
  prId: PrId;
  kind:
    | "ready-to-merge"
    | "checks-failed"
    | "conflicts"
    | "changes-requested"
    | "auto-update"
    | "auto-update-paused";
  title: string; // e.g. "shop-api#369 is ready to merge"
  body: string; // PR title + why it's ready
  url: string;
  headSha?: string;
  at: string; // ISO
}

/** What we last saw per PR, to detect transitions between snapshots. */
export interface SeenPr {
  headSha?: string;
  checks: PullRequest["checks"]["state"];
  failing: string[];
  mergeState: PullRequest["mergeState"];
  decision: PullRequest["review"]["decision"];
}

export interface NotifyState {
  /** prId -> headSha we last notified "ready" for (re-notify on a new head). */
  notified: Record<PrId, string>;
  /** prId -> last observed status (open PRs only). */
  lastSeen?: Record<PrId, SeenPr>;
  /** Newest first, capped. */
  recent: PrNotification[];
  /** Set once the first evaluation has seeded state (no burst on first boot). */
  seededAt?: string;
}

export async function readNotifyState(): Promise<NotifyState> {
  return (await readJson<NotifyState>(NOTIFY_FILE)) ?? { notified: {}, recent: [] };
}

export async function writeNotifyState(s: NotifyState): Promise<void> {
  s.recent = s.recent.slice(0, 50);
  await writeJsonAtomic(NOTIFY_FILE, s);
}

/**
 * Diff the snapshot against what was already notified. Returns the PRs that
 * BECAME ready (new, or ready again on a new head sha) and updates `state`.
 * PRs that stopped being ready are forgotten so they notify again later.
 */
export function newlyReady(snapshot: PrSnapshot, state: NotifyState): PullRequest[] {
  const ready = snapshot.prs.filter(isReadyToMerge);
  const readyIds = new Set(ready.map((p) => p.id));
  for (const id of Object.keys(state.notified)) {
    if (!readyIds.has(id)) delete state.notified[id];
  }
  const fresh = ready.filter((p) => state.notified[p.id] !== (p.headSha ?? "?"));
  for (const p of fresh) state.notified[p.id] = p.headSha ?? "?";
  return fresh;
}

// ---------------------------------------------------------------------------
// Auto update-branch — keep an otherwise-mergeable PR from falling behind
// ---------------------------------------------------------------------------

export const AUTO_FILE = path.join(PRS_DIR, "auto-update.json");

/** Minimum gap between automatic updates of the same PR (CI is expensive). */
export const AUTO_UPDATE_MIN_INTERVAL_MS = 30 * 60 * 1000;

export interface AutoUpdateState {
  /** PRs the user switched auto-update OFF for. */
  disabled: Record<PrId, true>;
  /** Auto-update paused after a failure; cleared by the user or a new head commit. */
  paused: Record<PrId, { reason: string; at: string; headSha?: string }>;
  /** Last automatic update per PR. */
  last: Record<PrId, { at: string; headSha?: string; actionId: string }>;
}

export async function readAutoState(): Promise<AutoUpdateState> {
  const s = await readJson<AutoUpdateState>(AUTO_FILE);
  return { disabled: s?.disabled ?? {}, paused: s?.paused ?? {}, last: s?.last ?? {} };
}

export async function writeAutoState(s: AutoUpdateState): Promise<void> {
  await writeJsonAtomic(AUTO_FILE, s);
}

/**
 * True when being behind the base is the ONLY thing between this PR and a
 * merge: open, not draft, checks green, approved (or no review requested and
 * none blocking), no changes requested, and the code host reports `behind`.
 */
export function onlyBehind(pr: PullRequest): boolean {
  const reviewOk =
    pr.review.decision === "approved" ||
    (pr.review.decision === "none" && (pr.review.reviewers?.length ?? 0) === 0);
  return (
    (pr.state ?? "open") === "open" &&
    !pr.draft &&
    !pr.fromFork &&
    pr.mergeState === "behind" &&
    pr.checks.state === "success" &&
    reviewOk
  );
}

/** Why a PR will or won't be auto-updated right now (for the UI and logs). */
export function autoUpdateStatus(
  pr: PullRequest,
  auto: AutoUpdateState,
  openActionKinds: ActionKind[],
  now = Date.now(),
): { eligible: boolean; reason: string } {
  if (auto.disabled[pr.id]) return { eligible: false, reason: "auto-update off for this PR" };
  const paused = auto.paused[pr.id];
  if (paused && (!paused.headSha || paused.headSha === pr.headSha)) {
    return { eligible: false, reason: `paused: ${paused.reason}` };
  }
  if (!onlyBehind(pr)) return { eligible: false, reason: "not (only) behind its base" };
  if (openActionKinds.length) return { eligible: false, reason: "another action is queued/running" };
  const last = auto.last[pr.id];
  if (last && now - Date.parse(last.at) < AUTO_UPDATE_MIN_INTERVAL_MS) {
    return { eligible: false, reason: "updated recently; waiting for CI / the throttle" };
  }
  return { eligible: true, reason: "only behind its base" };
}

/** A bad-news transition between two observations of the same open PR. */
export interface PrTransition {
  pr: PullRequest;
  kind: "checks-failed" | "conflicts" | "changes-requested";
  detail: string;
}

/**
 * Compare the snapshot with `state.lastSeen`, return bad-news transitions, and
 * update lastSeen. A PR seen for the first time only seeds (no alert), so a
 * restart or first sync never floods. Checks failing on a NEW head commit are
 * reported even if the previous head was also red.
 */
export function prTransitions(snapshot: PrSnapshot, state: NotifyState): PrTransition[] {
  const seen = (state.lastSeen ??= {});
  const out: PrTransition[] = [];
  const open = snapshot.prs.filter((p) => (p.state ?? "open") === "open");
  const openIds = new Set(open.map((p) => p.id));
  for (const id of Object.keys(seen)) if (!openIds.has(id)) delete seen[id];
  for (const pr of open) {
    const now: SeenPr = {
      headSha: pr.headSha,
      checks: pr.checks.state,
      failing: pr.checks.failing.map((f) => f.name).sort(),
      mergeState: pr.mergeState,
      decision: pr.review.decision,
    };
    const prev = seen[pr.id];
    seen[pr.id] = now;
    if (!prev) continue;
    const newHead = !!now.headSha && now.headSha !== prev.headSha;
    if (now.checks === "failure" && (prev.checks !== "failure" || newHead || now.failing.join() !== prev.failing.join())) {
      const names = now.failing.slice(0, 4).join(", ") + (now.failing.length > 4 ? ` +${now.failing.length - 4}` : "");
      out.push({ pr, kind: "checks-failed", detail: names ? `failing: ${names}` : "checks failed" });
    }
    if (now.mergeState === "conflicting" && prev.mergeState !== "conflicting") {
      out.push({ pr, kind: "conflicts", detail: `conflicts with ${pr.baseRef ?? "its base"}` });
    }
    if (now.decision === "changes_requested" && prev.decision !== "changes_requested") {
      const who = pr.review.reviewers?.length ? ` by ${pr.review.reviewers.join(", ")}` : "";
      out.push({ pr, kind: "changes-requested", detail: `changes requested${who}` });
    }
  }
  return out;
}
