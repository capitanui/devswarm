/**
 * UI-side mirror of the pull-request list's contract (engine/prs.ts). Keep structurally
 * identical so /api/prs payloads deserialize cleanly.
 */
import type { RunEvent } from "../../types";

/** "<owner>/<repo>#<number>" */
export type PrId = string;

export interface FailingCheck {
  name: string;
  url?: string;
  /** failure | timed_out | cancelled | action_required */
  conclusion?: string;
  summary?: string;
}

export type MergeState = "clean" | "behind" | "conflicting" | "blocked" | "unstable" | "unknown";
export type ReviewDecision = "approved" | "changes_requested" | "review_required" | "none";

export interface PullRequest {
  id: PrId;
  owner: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  draft: boolean;
  /** open, or closed/merged within the sync's lookback. Treat missing as "open". */
  state: "open" | "closed" | "merged";
  /** Closed or merged time. */
  closedAt?: string;
  headRef?: string;
  baseRef?: string;
  headSha?: string;
  fromFork?: boolean;
  mergeState: MergeState;
  checks: {
    state: "success" | "failure" | "pending" | "none";
    total: number;
    passed: number;
    failing: FailingCheck[];
  };
  review: {
    decision: ReviewDecision;
    unresolvedThreads?: number;
    reviewers?: string[];
  };
  labels?: string[];
  issueKey?: string;
  featureKey?: string;
  localPath?: string;
  createdAt?: string;
  updatedAt?: string;
  refreshedAt: string;
}

export interface PrSnapshot {
  syncedAt?: string;
  syncRequestedAt?: string;
  /** Last lightweight status poll (~every 3 min). */
  statusAt?: string;
  prs: PullRequest[];
}

export const ACTION_KINDS = ["update-branch", "rebase", "fix-checks", "address-review", "close", "instruct"] as const;
/** The fix actions (everything except close), in button order. */
export const FIX_KINDS = ["update-branch", "rebase", "fix-checks", "address-review", "instruct"] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export type ActionStatus = "queued" | "running" | "done" | "failed" | "needs_you";

export interface PrAction {
  id: string;
  prId: PrId;
  kind: ActionKind;
  instruction?: string;
  status: ActionStatus;
  result?: string;
  pushed?: string[];
  requestedAt: string;
  startedAt?: string;
  finishedAt?: string;
  logFile?: string;
  /** Who asked: the user, or the server's auto update-branch. */
  trigger?: "user" | "auto";
}

/** Server-detected "ready to merge" alert (also sent as a macOS notification by the server). */
export interface PrNotification {
  id: string;
  prId: PrId;
  /** ready-to-merge + auto-update-paused also go to the desktop; auto-update is in-app only. */
  kind: "ready-to-merge" | "auto-update" | "auto-update-paused" | "checks-failed" | "conflicts" | "changes-requested";
  title: string;
  body: string;
  url: string;
  headSha?: string;
  at: string;
}

/** GET /api/prs and the SSE `update` frame. */
export interface PrsPayload {
  snapshot: PrSnapshot;
  actions: PrAction[];
  /** Newest first, ≤ 50. */
  notifications: PrNotification[];
  /** Auto update-branch state; null when the server doesn't send it. */
  autoUpdate: AutoUpdate | null;
}

/** Per open PR: whether auto update-branch would fire now, and the user's switch. */
export interface AutoUpdatePrStatus {
  eligible: boolean;
  reason: string;
  /** Per-PR switch (default on). */
  enabled: boolean;
  /** Set when paused after a failure — the reason. */
  paused?: string;
}

export interface AutoUpdate {
  /** Global server switch (AUTO_UPDATE_BRANCH). */
  enabled: boolean;
  status: Record<PrId, AutoUpdatePrStatus>;
}

export const AUTO_UPDATE_RULE =
  "Auto-update merges the base into your branch when being behind is the ONLY blocker: open, not draft, not a fork, checks green, approved (or no review requested). At most once per 30 min per PR, never while another action runs, and it pauses on failure until you resume or push a new commit.";

/** Mirrors engine/prs.ts isReadyToMerge. */
export function isReadyToMerge(pr: PullRequest): boolean {
  return (
    (pr.state ?? "open") === "open" &&
    !pr.draft &&
    pr.mergeState === "clean" &&
    (pr.checks.state === "success" || pr.checks.state === "none") &&
    pr.review.decision !== "changes_requested"
  );
}

export interface PrActionResponse {
  ok: boolean;
  action: PrAction;
  created: boolean;
  launched: boolean;
}

export interface PrRunLog {
  active: boolean;
  events: RunEvent[];
}

export const ACTION_LABELS: Record<ActionKind, string> = {
  "update-branch": "Update Branch",
  rebase: "Rebase",
  "fix-checks": "Fix Checks",
  "address-review": "Address Review",
  instruct: "Instruct…",
  close: "Close PR",
};

export const ACTION_DESC: Record<ActionKind, string> = {
  "update-branch": "Merge the base branch into the head via the code host (no local checkout).",
  rebase: "Rebase onto the base locally, resolve conflicts, re-verify, then force-push with --force-with-lease.",
  "fix-checks": "Read the failing CI, reproduce locally, fix and push.",
  "address-review": "Fix the unresolved review threads, push, then reply \"Fixed in <sha>\" and resolve each thread it fixed. Questions stay open for you.",
  instruct: "A free-form instruction scoped to this PR.",
  close: "Close the PR on the code host — nothing is merged and the branch is kept.",
};

export function isOpenAction(a: PrAction): boolean {
  return a.status === "queued" || a.status === "running";
}

/** PR state, defaulting a missing field to "open". */
export function prState(pr: PullRequest): PullRequest["state"] {
  return pr.state ?? "open";
}

export function isOpenPr(pr: PullRequest): boolean {
  return prState(pr) === "open";
}

/**
 * "Needs attention" rank, lowest first:
 * failing → conflicting → changes requested / unresolved → behind → pending → green.
 */
export function attentionRank(pr: PullRequest): number {
  if (!isOpenPr(pr)) return 99; // closed/merged sink to the bottom
  if (pr.checks.state === "failure" || pr.checks.failing.length > 0) return 0;
  if (pr.mergeState === "conflicting") return 1;
  if (pr.review.decision === "changes_requested" || (pr.review.unresolvedThreads ?? 0) > 0) return 2;
  if (pr.mergeState === "behind") return 3;
  if (pr.checks.state === "pending") return 4;
  return 5;
}

export function needsAttention(pr: PullRequest): boolean {
  return attentionRank(pr) <= 3;
}

/** Whether an action makes sense for this PR right now; returns a reason when not. */
export function actionAvailability(pr: PullRequest, kind: ActionKind): { ok: boolean; reason?: string } {
  // The code host's merge state reports "blocked"/"unknown"/"unstable" even when the
  // branch is ALSO behind its base, so only "clean" proves it is up to date.
  const upToDate = pr.mergeState === "clean";
  // update-branch is a merge on the code host, so it also works for fork PRs.
  if (kind === "update-branch") {
    if (pr.mergeState === "conflicting") return { ok: false, reason: "Conflicts with its base — use Rebase" };
    return upToDate ? { ok: false, reason: "Branch is up to date with its base" } : { ok: true };
  }
  if (!isOpenPr(pr)) return { ok: false, reason: "PR is closed" };
  // Closing happens on the code host, so it works for fork PRs too.
  if (kind === "close") return { ok: true };
  if (pr.fromFork) return { ok: false, reason: "Head branch lives in a fork — the agent won't push there" };
  switch (kind) {
    case "rebase":
      return upToDate ? { ok: false, reason: "Branch is up to date with its base" } : { ok: true };
    case "fix-checks":
      return pr.checks.state === "failure" || pr.checks.failing.length > 0
        ? { ok: true }
        : { ok: false, reason: "No failing checks" };
    case "address-review":
      return pr.review.decision === "changes_requested" || (pr.review.unresolvedThreads ?? 0) > 0
        ? { ok: true }
        : { ok: false, reason: "No changes requested or unresolved threads" };
    case "instruct":
      return { ok: true };
  }
}
