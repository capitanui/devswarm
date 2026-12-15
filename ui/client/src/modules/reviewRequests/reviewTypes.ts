/**
 * UI-side mirror of the Reviews contract (engine/reviews.ts): PRs where my or
 * my team's review is requested, plus PrReviewer's draft reviews.
 */
import { BASE } from "../../api";
import { openEventSource } from "../../shell/streams";

export type PrId = string;

export interface ReviewRequest {
  id: PrId;
  owner: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  authorIsBot: boolean;
  /** "reviewed" = no open request, but you reviewed this open PR before (so you can review again). */
  /** "watch" = no request; the PR is in a watched repo (a module's review tab). */
  requestedFrom: Array<"me" | "team" | "reviewed" | "watch">;
  team?: string;
  headRef?: string;
  baseRef?: string;
  headSha?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  labels?: string[];
  issueKey?: string;
  checks?: { state: "success" | "failure" | "pending" | "none"; total: number; passed: number };
  /** Migrations section: draft PR (listed, never auto-reviewed) and approvals so far. */
  draft?: boolean;
  approvals?: number;
  createdAt?: string;
  updatedAt?: string;
  refreshedAt: string;
}

export interface ReviewSnapshot {
  syncedAt?: string;
  syncRequestedAt?: string;
  prs: ReviewRequest[];
}

export type Severity = "blocker" | "major" | "minor" | "nit";
export const SEVERITIES: Severity[] = ["blocker", "major", "minor", "nit"];
export const SEVERITY_LABEL: Record<Severity, string> = { blocker: "Blocker", major: "Major", minor: "Minor", nit: "Nit" };

export interface ReviewFinding {
  id: string;
  severity: Severity;
  path: string;
  line?: number;
  startLine?: number;
  title: string;
  body: string;
  selected: boolean;
}

export type ReviewVerdict = "approve" | "comment" | "request_changes";
export type ReviewEvent = "COMMENT" | "REQUEST_CHANGES" | "APPROVE";

export const VERDICT_LABEL: Record<ReviewVerdict, string> = {
  approve: "Approve",
  comment: "Comment",
  request_changes: "Request Changes",
};
export const VERDICT_TONE: Record<ReviewVerdict, string> = { approve: "done", comment: "warn", request_changes: "bad" };
export const EVENT_LABEL: Record<ReviewEvent, string> = {
  COMMENT: "Comment",
  REQUEST_CHANGES: "Request Changes",
  APPROVE: "Approve",
};

export interface ReviewDraft {
  prId: PrId;
  headSha: string;
  verdict: ReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
  lenses?: string[];
  reviewedAt: string;
  by: string;
  status: "reviewing" | "ready" | "posting" | "posted" | "failed";
  postRequest?: { event: ReviewEvent; body: string; findingIds: string[]; requestedAt: string };
  posted?: { event: string; at: string; url?: string; commentCount: number };
  error?: string;
  stale?: boolean;
}

export interface PrQuestion {
  id: string;
  question: string;
  askedAt: string;
  status: "pending" | "answered" | "failed";
  answer?: string;
  answeredAt?: string;
  headSha?: string;
  error?: string;
}

export interface ReviewsPayload {
  snapshot: ReviewSnapshot;
  drafts: ReviewDraft[];
  /** "Ask the reviewer" threads, keyed by PR id. */
  questions?: Record<PrId, PrQuestion[]>;
  /** Variant-specific extras (e.g. the migrations ledger). */
  [extra: string]: unknown;
}

/** UI review state for a row, derived from the PR + its draft. */
export type ReviewState = "none" | "reviewing" | "ready" | "stale" | "posting" | "posted" | "failed";

export function reviewState(pr: ReviewRequest, d?: ReviewDraft): ReviewState {
  if (!d) return "none";
  if (d.status === "reviewing") return "reviewing";
  if (d.status === "posting") return "posting";
  if (d.status === "posted") return "posted";
  if (d.status === "failed") return "failed";
  if (d.stale || (pr.headSha && d.headSha && pr.headSha !== d.headSha)) return "stale";
  return "ready";
}

export function isPersonal(pr: ReviewRequest): boolean {
  return pr.requestedFrom.includes("me");
}

export function findingRef(f: ReviewFinding): string {
  if (!f.line) return f.path;
  return f.startLine && f.startLine !== f.line ? `${f.path}:${f.startLine}-${f.line}` : `${f.path}:${f.line}`;
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

export class ReviewsUnavailable extends Error {
  constructor() {
    super("Reviews not available");
  }
}

export const PR_REVIEWS_API = "/api/reviews";

function prPath(prId: PrId, api: string): string {
  const m = /^([^/]+)\/([^#]+)#(\d+)$/.exec(prId);
  if (!m) throw new Error(`bad PR id: ${prId}`);
  return `${BASE}${api}/${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}/${m[3]}`;
}

async function json<T>(res: Response): Promise<T> {
  if (res.status === 404) throw new ReviewsUnavailable();
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body?.error ? String(body.error) : `${res.status} ${res.statusText}`);
  return body;
}

function normalize(p: Partial<ReviewsPayload> | null | undefined): ReviewsPayload {
  const snap = (p?.snapshot && typeof p.snapshot === "object" ? p.snapshot : { prs: [] }) as ReviewSnapshot;
  return {
    ...(p ?? {}),
    snapshot: { ...snap, prs: Array.isArray(snap.prs) ? snap.prs : [] },
    drafts: Array.isArray(p?.drafts) ? (p!.drafts as ReviewDraft[]) : [],
  };
}

export async function fetchReviews(api = PR_REVIEWS_API): Promise<ReviewsPayload> {
  const res = await fetch(`${BASE}${api}`);
  const ct = res.headers.get("content-type") ?? "";
  if (res.ok && !ct.includes("json")) throw new ReviewsUnavailable();
  return normalize(await json<ReviewsPayload>(res));
}

export async function refreshReviews(api = PR_REVIEWS_API): Promise<{ ok: boolean; launched: boolean }> {
  return json(await fetch(`${BASE}${api}/refresh`, { method: "POST" }));
}

export async function runReview(prId: PrId, api = PR_REVIEWS_API): Promise<{ ok: boolean; launched: boolean }> {
  return json(await fetch(`${prPath(prId, api)}/review`, { method: "POST" }));
}

export async function patchFinding(
  prId: PrId,
  fid: string,
  patch: Partial<Pick<ReviewFinding, "selected" | "body" | "title">>,
  api = PR_REVIEWS_API,
): Promise<void> {
  await json(
    await fetch(`${prPath(prId, api)}/findings/${encodeURIComponent(fid)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  );
}

export async function postReview(
  prId: PrId,
  body: { event: ReviewEvent; body?: string; forceApprove?: boolean },
  api = PR_REVIEWS_API,
): Promise<{ ok: boolean }> {
  return json(
    await fetch(`${prPath(prId, api)}/post`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

export async function askAboutPr(prId: PrId, question: string, api = PR_REVIEWS_API): Promise<{ ok: boolean; question: PrQuestion }> {
  return json(
    await fetch(`${prPath(prId, api)}/ask`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question }),
    }),
  );
}

export async function retryAsk(prId: PrId, qid: string, api = PR_REVIEWS_API): Promise<{ ok: boolean }> {
  return json(await fetch(`${prPath(prId, api)}/ask/${encodeURIComponent(qid)}/retry`, { method: "POST" }));
}

export function openReviewsStream(
  onData: (p: ReviewsPayload) => void,
  onOpen: () => void,
  onError: () => void,
  api = PR_REVIEWS_API,
): () => void {
  let es: EventSource | null = null;
  try {
    es = openEventSource(`${BASE}${api}/stream`);
  } catch {
    onError();
    return () => {};
  }
  const handle = (raw: string) => {
    try {
      const p = JSON.parse(raw);
      if (p && typeof p === "object") onData(normalize(p));
    } catch {
      /* ignore malformed frames */
    }
  };
  es.onopen = () => onOpen();
  es.addEventListener("update", (ev) => handle((ev as MessageEvent).data));
  es.onmessage = (ev) => handle(ev.data);
  es.onerror = () => {
    es?.close();
    onError();
  };
  return () => es?.close();
}
