/**
 * "Review Requests" state contract.
 *
 * PRs waiting for the user's review — requested from the user personally or
 * from their team — collected by the read-only `review-requests-sync`
 * agent. The user can run `pr-reviewer` on one (writes a DRAFT review: verdict +
 * concise findings), edit/deselect findings, and then explicitly post it:
 * comments, request changes, or approve. Posting is done by `review-poster`,
 * which posts EXACTLY the approved draft and nothing else.
 *
 *   .swarm/reviews/snapshot.json      { syncedAt, prs: ReviewRequest[] }
 *   .swarm/reviews/drafts/<id>.json   ReviewDraft   (id = prId with "/" and "#" → "__")
 *
 * Plain JSON, deterministic helpers, no network. Agents mutate this state ONLY
 * through `npx tsx engine/reviews-cli.ts`.
 */
import { migratePrRecord } from "./migrations/state.js";
import { promises as fs } from "node:fs";
import path from "node:path";

import { loadConfig, type ReviewsConfig } from "./config.js";
import { SWARM_DIR, nowIso } from "./state.js";

export type { ReviewsConfig } from "./config.js";

export const REVIEWS_DIR = path.join(SWARM_DIR, "reviews");
export const REVIEWS_SNAPSHOT_FILE = path.join(REVIEWS_DIR, "snapshot.json");
export const DRAFTS_DIR = path.join(REVIEWS_DIR, "drafts");

/** "<owner>/<repo>#<number>", same format as the pull-request list. */
export type PrId = string;

/** File-safe id for a PR's draft file. */
export function draftFileId(prId: PrId): string {
  return prId.replace(/[/#]/g, "__");
}

export type RequestedFrom = "me" | "team" | "reviewed" | "watch";

export interface ReviewRequest {
  id: PrId;
  owner: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string; // code-host login
  /** True when the author is a bot account (renovate/dependabot/svc-*). */
  authorIsBot: boolean;
  /**
   * Who the review was requested from: the user personally and/or the team.
   * "reviewed" = no open request any more (the code host drops it once you submit a
   * review), but you reviewed this open PR before — kept so you can review again.
   * "watch" = no request at all; the PR is in a repo a module watches.
   */
  requestedFrom: Array<RequestedFrom>;
  /** Team slug when requested from a team: "<org>/<team>". */
  team?: string;
  headRef?: string;
  baseRef?: string;
  headSha?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  labels?: string[];
  /** Draft PR on the code host — listed and tagged, not counted in the badge. */
  draft?: boolean;
  /** Issue key parsed from title/branch (config tracker.keyPattern). */
  issueKey?: string;
  checks?: { state: "success" | "failure" | "pending" | "none"; total: number; passed: number };
  createdAt?: string;
  updatedAt?: string;
  refreshedAt: string;
}

export interface ReviewSnapshot<P extends ReviewRequest = ReviewRequest> {
  syncedAt?: string;
  syncRequestedAt?: string;
  prs: P[];
}

export type Severity = "blocker" | "major" | "minor" | "nit";

export interface ReviewFinding {
  id: string; // stable within a draft, e.g. "f1"
  severity: Severity;
  /** File path in the PR, and the RIGHT-side line (new code) the comment anchors to. */
  path: string;
  line?: number;
  /** For multi-line comments. */
  startLine?: number;
  /** One-line summary, e.g. "Missing auth check on DELETE". */
  title: string;
  /** The comment to post — concise, actionable, may include a ```suggestion block. */
  body: string;
  /** Whether it will be posted. The reviewer sets true; the human may untick. */
  selected: boolean;
}

export type ReviewVerdict = "approve" | "comment" | "request_changes";

export interface ReviewDraft {
  prId: PrId;
  /** The head commit the review was done against (posted as commitID). */
  headSha: string;
  /** Reviewer's recommendation; the human chooses what to post. */
  verdict: ReviewVerdict;
  /** 1–3 sentences: what the PR does and the overall judgement. */
  summary: string;
  findings: ReviewFinding[];
  /** Specialist lenses applied (e.g. "authorization", "sharding", "performance"). */
  lenses?: string[];
  reviewedAt: string;
  by: string;
  /** Lifecycle of this draft. */
  status: "reviewing" | "ready" | "posting" | "posted" | "failed";
  /** Set when the human clicks a post button; the poster posts exactly this. */
  postRequest?: {
    event: "COMMENT" | "REQUEST_CHANGES" | "APPROVE";
    /** Overall review body (defaults to summary). */
    body: string;
    /** Snapshot of the selected findings at request time. */
    findingIds: string[];
    /**
     * Inline only: findings go on their line (or file) — never into the review
     * body or the PR conversation. A line the code host rejects is retried as a file
     * comment, then skipped.
     */
    inlineOnly?: boolean;
    /**
     * Used only if the code host refuses to submit the review with an empty body
     * (COMMENT / REQUEST_CHANGES): a neutral line, never the briefing.
     */
    fallbackBody?: string;
    /**
     * Set when an automation rule requested the post and no person read the
     * draft: the post can then only be claimed with the commit the poster just
     * read from the code host (`claim-post --head`), which must be the draft's.
     */
    automatic?: boolean;
    requestedAt: string;
    /** Post lock: set by `claim-post` so two poster runs never post twice. */
    claimedAt?: string;
    claimedBy?: string;
  };
  posted?: { event: string; at: string; url?: string; commentCount: number; skipped?: number };
  /** Review lock: set by `claim-review` (a pr-reviewer run owns the draft until it saves). */
  claimedAt?: string;
  claimedBy?: string;
  error?: string;
  /** Head moved since the review → the draft is stale (re-run before posting). */
  stale?: boolean;
}

// ---------------------------------------------------------------------------
// Config — `reviews` in the swarm config (engine/config.ts)
// ---------------------------------------------------------------------------

export const DEFAULT_REVIEWS_CONFIG: ReviewsConfig = { teams: [] };

export async function readReviewsConfig(): Promise<ReviewsConfig> {
  return { ...DEFAULT_REVIEWS_CONFIG, ...(loadConfig().reviews ?? {}) };
}

// ---------------------------------------------------------------------------
// IO helpers (atomic writes, no network)
// ---------------------------------------------------------------------------

/** A review claim older than this is treated as an abandoned reviewer run. */
export const REVIEW_CLAIM_STALE_MS = 20 * 60 * 1000;
/** A post claim / post request older than this without an outcome is abandoned. */
export const POST_CLAIM_STALE_MS = 20 * 60 * 1000;
export const MAX_FINDINGS = 12;

export const SEVERITIES: Severity[] = ["blocker", "major", "minor", "nit"];
export const VERDICTS: ReviewVerdict[] = ["approve", "comment", "request_changes"];
export const POST_EVENTS = ["COMMENT", "REQUEST_CHANGES", "APPROVE"] as const;
export type PostEvent = (typeof POST_EVENTS)[number];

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

/**
 * A review store: one snapshot + one drafts dir. Review requests use the default
 * store under .swarm/reviews; an optional module can bring a second section
 * with its own store and the same draft lifecycle.
 */
export interface ReviewStore<D extends ReviewDraft = ReviewDraft, P extends ReviewRequest = ReviewRequest> {
  dir: string;
  snapshotFile: string;
  draftsDir: string;
  readSnapshot(): Promise<ReviewSnapshot<P>>;
  writeSnapshot(s: ReviewSnapshot<P>): Promise<void>;
  listDrafts(): Promise<D[]>;
  getDraft(prId: PrId): Promise<D | null>;
  saveDraft(d: D): Promise<void>;
  /** Mark drafts stale whose PR head moved; returns {stale, orphans} (ids). */
  reconcile(snapshot: ReviewSnapshot<P>): Promise<{ stale: PrId[]; orphans: PrId[] }>;
  /** Q&A about a PR ("ask the reviewer"), kept apart from the draft so re-reviews don't erase it. */
  questionsDir: string;
  listQuestions(prId: PrId): Promise<PrQuestion[]>;
  saveQuestions(prId: PrId, qs: PrQuestion[]): Promise<void>;
  allQuestions(): Promise<Record<PrId, PrQuestion[]>>;
}

export interface PrQuestion {
  id: string;
  question: string;
  askedAt: string;
  status: "pending" | "answered" | "failed";
  answer?: string;
  answeredAt?: string;
  /** Head commit the answer was researched at. */
  headSha?: string;
  error?: string;
}

export function makeReviewStore<D extends ReviewDraft = ReviewDraft, P extends ReviewRequest = ReviewRequest>(
  dir: string,
): ReviewStore<D, P> {
  const snapshotFile = path.join(dir, "snapshot.json");
  const draftsDir = path.join(dir, "drafts");
  const questionsDir = path.join(dir, "questions");
  const draftFile = (prId: PrId): string => {
    const id = draftFileId(prId);
    if (!/^[A-Za-z0-9_.-]{1,200}$/.test(id) || id.includes("..")) throw new Error(`bad PR id: ${prId}`);
    return path.join(draftsDir, `${id}.json`);
  };
  const store: ReviewStore<D, P> = {
    dir,
    snapshotFile,
    draftsDir,
    questionsDir,
    async listQuestions(prId) {
      return (await readJson<PrQuestion[]>(path.join(questionsDir, path.basename(draftFile(prId))))) ?? [];
    },
    async saveQuestions(prId, qs) {
      await writeJsonAtomic(path.join(questionsDir, path.basename(draftFile(prId))), qs);
    },
    async allQuestions() {
      await fs.mkdir(questionsDir, { recursive: true });
      const out: Record<PrId, PrQuestion[]> = {};
      for (const f of (await fs.readdir(questionsDir)).filter((x) => x.endsWith(".json"))) {
        const qs = await readJson<PrQuestion[]>(path.join(questionsDir, f));
        const id = f.replace(/\.json$/, "").replace(/^(.+?)__(.+)__(\d+)$/, "$1/$2#$3");
        if (qs?.length) out[id] = qs;
      }
      return out;
    },
    async readSnapshot() {
      const snap = (await readJson<ReviewSnapshot<P>>(snapshotFile)) ?? { prs: [] };
      if (Array.isArray(snap.prs)) snap.prs.forEach((pr) => migratePrRecord(pr)); // snapshots of the earlier shape load too
      return snap;
    },
    async writeSnapshot(s) {
      s.prs.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
      await writeJsonAtomic(snapshotFile, s);
    },
    async listDrafts() {
      await fs.mkdir(draftsDir, { recursive: true });
      const out: D[] = [];
      for (const f of (await fs.readdir(draftsDir)).filter((x) => x.endsWith(".json")).sort()) {
        const d = await readJson<D>(path.join(draftsDir, f));
        if (d) out.push(d);
      }
      return out;
    },
    async getDraft(prId) {
      return readJson<D>(draftFile(prId));
    },
    async saveDraft(d) {
      await writeJsonAtomic(draftFile(d.prId), d);
    },
    async reconcile(snapshot) {
      const heads = new Map(snapshot.prs.map((p) => [p.id, p.headSha]));
      const stale: PrId[] = [];
      const orphans: PrId[] = [];
      for (const d of await store.listDrafts()) {
        if (!heads.has(d.prId)) {
          orphans.push(d.prId);
          continue;
        }
        const head = heads.get(d.prId);
        if (!head || !d.headSha || d.stale) continue;
        if ((d.status === "ready" || d.status === "posting") && head !== d.headSha) {
          d.stale = true;
          await store.saveDraft(d);
          stale.push(d.prId);
        }
      }
      return { stale, orphans };
    },
  };
  return store;
}

/** The review-requests store (.swarm/reviews). */
export const reviewStore = makeReviewStore(REVIEWS_DIR);

export const readReviewSnapshot = () => reviewStore.readSnapshot();
export const writeReviewSnapshot = (s: ReviewSnapshot) => reviewStore.writeSnapshot(s);
export const listDrafts = () => reviewStore.listDrafts();
export const getDraft = (prId: PrId) => reviewStore.getDraft(prId);
export const saveDraft = (d: ReviewDraft) => reviewStore.saveDraft(d);
export const reconcileDrafts = (snapshot: ReviewSnapshot) => reviewStore.reconcile(snapshot);

export { readJson, writeJsonAtomic };

// ---------------------------------------------------------------------------
// Pure state transitions — return an error string on refusal, null on success.
// Shared by reviews-cli.ts and ui/server/reviews.ts so both refuse identically.
// ---------------------------------------------------------------------------

function age(ts: string | undefined, now: number): number {
  return ts ? now - Date.parse(ts) : Infinity;
}

/** Whether a pr-reviewer run currently holds the draft. */
export function reviewInProgress(d: ReviewDraft | null, now = Date.now()): boolean {
  return !!d && d.status === "reviewing" && age(d.claimedAt, now) < REVIEW_CLAIM_STALE_MS;
}

/** Why a new review can't start now, or null. */
export function reviewRefusal(d: ReviewDraft | null, now = Date.now()): string | null {
  if (!d) return null;
  if (d.status === "posting") return "a post is in progress for this PR";
  if (reviewInProgress(d, now)) return `a review is already running (${d.claimedBy} since ${d.claimedAt})`;
  return null;
}

/** A fresh draft in status "reviewing", owned by `by`. */
export function newReviewingDraft(prId: PrId, headSha: string | undefined, by: string): ReviewDraft {
  const ts = nowIso();
  return {
    prId,
    headSha: headSha ?? "",
    verdict: "comment",
    summary: "",
    findings: [],
    reviewedAt: ts,
    by,
    status: "reviewing",
    claimedAt: ts,
    claimedBy: by,
  };
}

/** Selected findings that block an approval. */
export function blockingSelected(d: ReviewDraft): ReviewFinding[] {
  return d.findings.filter((f) => f.selected && (f.severity === "blocker" || f.severity === "major"));
}

/** Set postRequest + status posting, or explain why not. */
export function applyPostRequest(
  d: ReviewDraft,
  event: PostEvent,
  opts: { body?: string; forceApprove?: boolean; privateSummary?: boolean } = {},
): string | null {
  if (!POST_EVENTS.includes(event)) return `event must be ${POST_EVENTS.join("|")}`;
  if (d.status !== "ready") return `draft is '${d.status}', not ready`;
  if (d.stale) return "the PR has new commits since the review — re-run the review before posting";
  if (!d.headSha) return "draft has no headSha — re-run the review";
  const blocking = blockingSelected(d);
  if (event === "APPROVE" && blocking.length && !opts.forceApprove) {
    return `refusing to approve with ${blocking.length} selected blocker/major finding(s) (${blocking
      .map((f) => f.id)
      .join(", ")}) — deselect them or force-approve`;
  }
  const findingIds = d.findings.filter((f) => f.selected).map((f) => f.id);
  if (opts.privateSummary) {
    // The briefing stays private. What's posted: the selected findings inline,
    // plus — only if the human composed one — a comment to the author as the
    // review body. Never the summary.
    const body = (opts.body ?? "").trim();
    if (body && body === d.summary.trim()) return "the briefing is private — write a comment to the author instead";
    if (event !== "APPROVE" && findingIds.length === 0 && !body)
      return "nothing to post: select a finding or write a comment to the author";
    d.postRequest = {
      event,
      body,
      findingIds,
      inlineOnly: true,
      ...(body ? {} : { fallbackBody: "See the inline comments." }),
      requestedAt: nowIso(),
    };
    d.status = "posting";
    delete d.error;
    return null;
  }
  const body = (opts.body ?? "").trim() || d.summary.trim();
  if (event !== "APPROVE" && !body && findingIds.length === 0) return "nothing to post: no body and no selected findings";
  d.postRequest = { event, body, findingIds, requestedAt: nowIso() };
  d.status = "posting";
  delete d.error;
  return null;
}

/** Whether a poster may take the draft now. */
export function postClaimRefusal(d: ReviewDraft | null, now = Date.now(), head?: string): string | null {
  if (!d) return "no draft";
  if (d.status !== "posting" || !d.postRequest) return `nothing to post (draft is '${d.status}')`;
  if (age(d.postRequest.claimedAt, now) < POST_CLAIM_STALE_MS)
    return `post already claimed by ${d.postRequest.claimedBy} at ${d.postRequest.claimedAt}`;
  // The pull request as it is on the code host now, checked here and not only by the poster's own reading of its instructions.
  const same = (a: string, b: string): boolean => a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
  if (head !== undefined && !same(head.toLowerCase(), d.headSha.toLowerCase())) return `the pull request is at ${head.slice(0, 12)} on the code host, the review was made at ${d.headSha.slice(0, 12)}: new commits since the review — record post-failed and re-run the review`;
  if (d.postRequest.automatic && head === undefined) return "this post was requested by an automation rule: read the pull request from the code host first and pass its head commit (claim-post <PR_ID> --by <who> --head <head.sha>)";
  return null;
}

/** Validate a partial finding edit from the human. */
export function applyFindingEdit(
  d: ReviewDraft,
  findingId: string,
  edit: { selected?: unknown; body?: unknown; title?: unknown },
): string | null {
  if (d.status !== "ready") return `draft is '${d.status}'; findings can only be edited while ready`;
  const f = d.findings.find((x) => x.id === findingId);
  if (!f) return `finding not found: ${findingId}`;
  if (edit.selected !== undefined && typeof edit.selected !== "boolean") return "selected must be a boolean";
  if (edit.body !== undefined && (typeof edit.body !== "string" || !edit.body.trim())) return "body must be a non-empty string";
  if (edit.title !== undefined && (typeof edit.title !== "string" || !edit.title.trim())) return "title must be a non-empty string";
  if (edit.selected === undefined && edit.body === undefined && edit.title === undefined) return "nothing to change";
  if (typeof edit.selected === "boolean") f.selected = edit.selected;
  if (typeof edit.body === "string") f.body = edit.body;
  if (typeof edit.title === "string") f.title = edit.title.trim();
  return null;
}
