/**
 * "Review Requests" engine CLI.
 *
 * Deterministic: reads/writes `.swarm/reviews/` only. No network — the
 * `review-requests-sync`, `pr-reviewer` and `review-poster` agents talk to
 * the code host (through a connector) and write through this CLI. Contract: engine/reviews.ts.
 *
 * Usage (cwd = repo root):  npx tsx engine/reviews-cli.ts <cmd> [args]
 *
 *   prs                         Print the snapshot {syncedAt, syncRequestedAt, prs}.
 *   pr <PR_ID>                  Print one requested PR ("owner/repo#123"). Exit 1 if unknown.
 *   request-sync                Mark a sync as requested (UI "Refresh").
 *   sync                        stdin {prs:[...]} — the COMPLETE list of PRs awaiting
 *                               review. Replaces the snapshot, derives issueKey,
 *                               stamps syncedAt, clears syncRequestedAt; marks drafts
 *                               stale whose PR head moved. Prints {synced, added,
 *                               dropped, staleDrafts, orphanDrafts}.
 *   drafts                      Print every draft.
 *   draft <PR_ID>               Print one draft. Exit 1 if none.
 *   claim-review <PR_ID> --by <who>
 *                               Start a review: (over)writes the draft as status
 *                               "reviewing" with a claim. Refuses while another review
 *                               claim is < 20 min old, or while a post is in progress.
 *   save-draft <PR_ID> --by <who>
 *                               stdin {headSha, verdict, summary, lenses?, findings[]}.
 *                               verdict approve|comment|request_changes; findings ≤ 12,
 *                               unique ids, severity blocker|major|minor|nit, path,
 *                               title, body, optional line/startLine; selected
 *                               defaults true. status → ready, stale cleared.
 *   update-finding <PR_ID> <FINDING_ID>
 *                               stdin {selected?, body?, title?} — the human's edits
 *                               (only while the draft is ready).
 *   request-post <PR_ID> --event COMMENT|REQUEST_CHANGES|APPROVE [--body "..."] [--force-approve]
 *                               Freeze what will be posted: postRequest {event, body
 *                               (default: summary), findingIds (selected)}; status →
 *                               posting. Refuses unless ready and not stale, and
 *                               refuses APPROVE with a selected blocker/major finding
 *                               unless --force-approve.
 *   claim-post <PR_ID> --by <who> [--head <sha>]
 *                               Lock for the poster (stamps postRequest.claimedAt/By).
 *                               Refuses unless posting, or if claimed < 20 min ago.
 *   posted <PR_ID> --event <E> --comments <N> --url <U>
 *                               status → posted, records posted{}, clears postRequest.
 *                               --url is REQUIRED: the review's html_url read back
 *                               from the code host (get_reviews) — proof the post landed.
 *   post-failed <PR_ID> --reason "..."
 *                               status → ready with error; findings kept, postRequest cleared.
 *
 * Machine-readable output is JSON on stdout. Bad input / refusals exit 1 with
 * the reason on stderr.
 */
import { codeHostOf } from "./codehost.js";
import { loadConfig } from "./config.js";
import { parseIssueKey, parsePrId } from "./prs.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_FINDINGS,
  POST_EVENTS,
  SEVERITIES,
  VERDICTS,
  applyFindingEdit,
  applyPostRequest,
  newReviewingDraft,
  postClaimRefusal,
  reviewRefusal,
  reviewStore,
  type PostEvent,
  type RequestedFrom,
  type ReviewDraft,
  type ReviewFinding,
  type ReviewRequest,
  type ReviewStore,
} from "./reviews.js";
import { nowIso } from "./state.js";

/**
 * What a review CLI is bound to. The default (this file run directly) is the
 * review-requests store; a module's review CLI binds its own store, can extend
 * save-draft with its analysis, and adds its own commands.
 */
export interface ReviewCliOptions {
  store: ReviewStore<any, any>;
  name: string;
  /** Allowed requestedFrom values in `sync`. */
  requestedFrom?: RequestedFrom[];
  /** Extra validation/fields for save-draft: gets the raw stdin object, returns fields to merge into the draft. */
  extendDraft?: (
    raw: any,
    ctx: { prId: string; headSha: string; findings: ReviewFinding[]; existing: ReviewDraft | null },
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /**
   * Post the briefing privately: request-post never puts the summary (or any
   * body) in the review on the code host — only the selected findings, inline.
   */
  privateSummary?: boolean;
  /** Runs after a draft is saved (e.g. update a ledger). */
  afterSave?: (d: ReviewDraft) => Promise<void>;
  /**
   * sync: a PR sent without headSha keeps the detail fields (head/base/sha/size/
   * checks/approvals) of its previous snapshot record, so a poll only fetches
   * details for PRs that changed (see `needs-detail`).
   */
  carryForward?: boolean;
  /** Extra commands. */
  commands?: Record<string, (args: string[]) => Promise<void>>;
}

let S: ReviewStore<any, any> = reviewStore;
let OPTS: ReviewCliOptions = { store: reviewStore, name: "reviews" };
const readReviewSnapshot = () => S.readSnapshot();
const writeReviewSnapshot = (s: any) => S.writeSnapshot(s);
const listDrafts = () => S.listDrafts();
const getDraft = (id: string): Promise<ReviewDraft | null> => S.getDraft(id);
const saveDraft = (d: ReviewDraft) => S.saveDraft(d);
const reconcileDrafts = (snap: any) => S.reconcile(snap);

export function fail(msg: string): never {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
}

export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function parseJsonInput<T>(raw: string, what: string): T {
  const trimmed = raw.trim();
  if (!trimmed) fail(`expected JSON ${what} on stdin, got nothing`);
  try {
    return JSON.parse(trimmed) as T;
  } catch (err: any) {
    return fail(`invalid JSON ${what} on stdin: ${err?.message ?? err}`);
  }
}

export function parseFlags(args: string[]): { flags: Record<string, string>; positionals: string[] } {
  const flags: Record<string, string> = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[a.slice(2)] = next;
        i++;
      } else {
        flags[a.slice(2)] = "true";
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

export function mustPrId(id: string | undefined, usage: string): string {
  if (!id) fail(usage);
  if (!parsePrId(id)) fail(`bad PR id '${id}' (expected owner/repo#number)`);
  return id;
}

async function mustDraft(id: string): Promise<ReviewDraft> {
  const d = await getDraft(id);
  if (!d) fail(`no draft for ${id}`);
  return d;
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

function validatePr(raw: any): ReviewRequest {
  if (!raw || typeof raw !== "object") fail("PR must be an object");
  const parsed = typeof raw.id === "string" ? parsePrId(raw.id) : null;
  if (!parsed) fail(`PR needs id "owner/repo#number", got ${JSON.stringify(raw.id)}`);
  if (typeof raw.title !== "string" || typeof raw.url !== "string") fail(`PR ${raw.id} needs title and url`);
  if (typeof raw.author !== "string" || !raw.author) fail(`PR ${raw.id} needs author (code-host login)`);
  const from = raw.requestedFrom ?? ["me"];
  const allowed: string[] = OPTS.requestedFrom ?? ["me", "team", "reviewed"];
  if (!Array.isArray(from) || from.length === 0 || from.some((x: unknown) => !allowed.includes(x as string)))
    fail(`PR ${raw.id}: requestedFrom must be a non-empty array of ${allowed.map((a) => `"${a}"`).join(" | ")}`);
  return {
    authorIsBot: false,
    ...raw,
    ...parsed,
    requestedFrom: [...new Set(from)] as ReviewRequest["requestedFrom"],
    issueKey: raw.issueKey ?? parseIssueKey(raw.title, raw.headRef),
    refreshedAt: nowIso(),
  };
}

async function cmdPrs(): Promise<void> {
  printJson(await readReviewSnapshot());
}

async function cmdPr(args: string[]): Promise<void> {
  const id = mustPrId(args[0], "usage: pr <owner/repo#number>");
  const pr = (await readReviewSnapshot()).prs.find((p) => p.id === id);
  if (!pr) fail(`PR not found: ${id}`);
  printJson(pr);
}

async function cmdRequestSync(): Promise<void> {
  const snap = await readReviewSnapshot();
  snap.syncRequestedAt = nowIso();
  await writeReviewSnapshot(snap);
  printJson({ ok: true, syncRequestedAt: snap.syncRequestedAt });
}

async function cmdSync(): Promise<void> {
  const input = parseJsonInput<{ prs: unknown[] }>(await readStdin(), "object");
  if (!input || !Array.isArray(input.prs)) fail("sync expects {prs:[...]} on stdin");
  const prev = await readReviewSnapshot();
  const prevById = new Map<string, any>(prev.prs.map((p: any) => [p.id, p]));
  const prs = input.prs.map(validatePr).map((p: any) => {
    const old = prevById.get(p.id);
    if (!OPTS.carryForward || p.headSha || !old) return p;
    const carried: Record<string, unknown> = {};
    for (const k of ["headRef", "baseRef", "headSha", "additions", "deletions", "changedFiles", "checks", "approvals", "draft"])
      if (old[k] !== undefined && p[k] === undefined) carried[k] = old[k];
    return { ...p, ...carried };
  });
  const ids = prs.map((p) => p.id);
  if (new Set(ids).size !== ids.length) fail("sync: duplicate PR ids");
  const before = new Set(prev.prs.map((p: any) => p.id));
  const snap = { syncedAt: nowIso(), prs };
  await writeReviewSnapshot(snap);
  const { stale, orphans } = await reconcileDrafts(snap);
  printJson({
    synced: prs.length,
    added: ids.filter((id) => !before.has(id)),
    dropped: [...before].filter((id) => !ids.includes(id)),
    staleDrafts: stale,
    orphanDrafts: orphans,
  });
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

async function cmdDrafts(): Promise<void> {
  printJson(await listDrafts());
}

async function cmdDraft(args: string[]): Promise<void> {
  printJson(await mustDraft(mustPrId(args[0], "usage: draft <owner/repo#number>")));
}

async function cmdClaimReview(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const usage = "usage: claim-review <PR_ID> --by <who>";
  const id = mustPrId(positionals[0], usage);
  if (!flags.by) fail(usage);
  const pr = (await readReviewSnapshot()).prs.find((p) => p.id === id);
  if (!pr) fail(`refused: ${id} is not in the review-requests snapshot (refresh first)`);
  const existing = await getDraft(id);
  const why = reviewRefusal(existing);
  if (why) fail(`refused: ${why}`);
  const d = newReviewingDraft(id, pr.headSha, flags.by);
  if (existing?.posted) d.posted = existing.posted; // keep "last posted" for the UI
  await saveDraft(d);
  printJson({ ok: true, prId: id, status: d.status, claimedAt: d.claimedAt });
}

function validateFindings(raw: unknown): ReviewFinding[] {
  if (!Array.isArray(raw)) fail("findings must be an array (empty is fine)");
  if (raw.length > MAX_FINDINGS) fail(`at most ${MAX_FINDINGS} findings — keep only the ones that matter`);
  const seen = new Set<string>();
  return raw.map((f: any, i: number) => {
    const where = `findings[${i}]`;
    if (!f || typeof f !== "object") fail(`${where} must be an object`);
    if (typeof f.id !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(f.id)) fail(`${where}.id must be a short id like "f1"`);
    if (seen.has(f.id)) fail(`duplicate finding id: ${f.id}`);
    seen.add(f.id);
    if (!SEVERITIES.includes(f.severity)) fail(`${where}.severity must be ${SEVERITIES.join("|")}`);
    if (typeof f.path !== "string" || !f.path) fail(`${where}.path is required`);
    for (const k of ["title", "body"])
      if (typeof f[k] !== "string" || !f[k].trim()) fail(`${where}.${k} must be a non-empty string`);
    for (const k of ["line", "startLine"])
      if (f[k] !== undefined && (!Number.isInteger(f[k]) || f[k] < 1)) fail(`${where}.${k} must be a positive integer`);
    if (f.startLine !== undefined && (f.line === undefined || f.startLine > f.line))
      fail(`${where}.startLine needs line and must be ≤ line`);
    if (f.selected !== undefined && typeof f.selected !== "boolean") fail(`${where}.selected must be a boolean`);
    const out: ReviewFinding = {
      id: f.id,
      severity: f.severity,
      path: f.path,
      title: f.title.trim(),
      body: f.body,
      selected: f.selected ?? true,
    };
    if (f.line !== undefined) out.line = f.line;
    if (f.startLine !== undefined) out.startLine = f.startLine;
    return out;
  });
}

async function cmdSaveDraft(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const usage = "usage: save-draft <PR_ID> --by <who>  (draft JSON on stdin)";
  const id = mustPrId(positionals[0], usage);
  if (!flags.by) fail(usage);
  const raw = parseJsonInput<any>(await readStdin(), "object");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("save-draft expects a JSON object");
  if (typeof raw.headSha !== "string" || !/^[0-9a-f]{7,40}$/i.test(raw.headSha)) fail("headSha must be a commit sha");
  if (!VERDICTS.includes(raw.verdict)) fail(`verdict must be ${VERDICTS.join("|")}`);
  if (typeof raw.summary !== "string" || !raw.summary.trim()) fail("summary must be a non-empty string");
  if (raw.lenses !== undefined && (!Array.isArray(raw.lenses) || raw.lenses.some((l: unknown) => typeof l !== "string")))
    fail("lenses must be an array of strings");
  const findings = validateFindings(raw.findings ?? []);

  const existing = await getDraft(id);
  if (existing?.status === "posting") fail("refused: a post is in progress for this PR");
  const d: ReviewDraft = {
    prId: id,
    headSha: raw.headSha,
    verdict: raw.verdict,
    summary: raw.summary.trim(),
    findings,
    reviewedAt: nowIso(),
    by: flags.by,
    status: "ready",
  };
  if (raw.lenses?.length) d.lenses = raw.lenses;
  if (existing?.posted) d.posted = existing.posted;
  if (OPTS.extendDraft) Object.assign(d, await OPTS.extendDraft(raw, { prId: id, headSha: raw.headSha, findings, existing }));
  // Stale if the snapshot already shows a newer head than the one reviewed.
  const head = (await readReviewSnapshot()).prs.find((p) => p.id === id)?.headSha;
  if (head && head !== d.headSha && !head.startsWith(d.headSha) && !d.headSha.startsWith(head)) d.stale = true;
  await saveDraft(d);
  if (OPTS.afterSave) await OPTS.afterSave(d);
  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length]));
  printJson({ ok: true, prId: id, status: d.status, verdict: d.verdict, findings: counts, stale: !!d.stale });
}

async function cmdUpdateFinding(args: string[]): Promise<void> {
  const [rawId, findingId] = args;
  const usage = "usage: update-finding <PR_ID> <FINDING_ID>  (stdin {selected?, body?, title?})";
  const id = mustPrId(rawId, usage);
  if (!findingId) fail(usage);
  const edit = parseJsonInput<any>(await readStdin(), "object");
  if (!edit || typeof edit !== "object" || Array.isArray(edit)) fail("update-finding expects a JSON object");
  const d = await mustDraft(id);
  const why = applyFindingEdit(d, findingId, edit);
  if (why) fail(`refused: ${why}`);
  await saveDraft(d);
  printJson({ ok: true, prId: id, finding: d.findings.find((f) => f.id === findingId) });
}

// ---------------------------------------------------------------------------
// Posting
// ---------------------------------------------------------------------------

async function cmdRequestPost(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const usage = 'usage: request-post <PR_ID> --event COMMENT|REQUEST_CHANGES|APPROVE [--body "..."] [--force-approve]';
  const id = mustPrId(positionals[0], usage);
  const event = flags.event as PostEvent;
  if (!POST_EVENTS.includes(event)) fail(usage);
  const d = await mustDraft(id);
  const why = applyPostRequest(d, event, {
    body: flags.body === "true" ? undefined : flags.body,
    forceApprove: flags["force-approve"] === "true",
    privateSummary: OPTS.privateSummary,
  });
  if (why) fail(`refused: ${why}`);
  await saveDraft(d);
  printJson({ ok: true, prId: id, status: d.status, postRequest: d.postRequest });
}

async function cmdClaimPost(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const usage = "usage: claim-post <PR_ID> --by <who> [--head <the PR's head commit, as just read from the code host>]";
  const id = mustPrId(positionals[0], usage);
  if (!flags.by) fail(usage);
  if (flags.head !== undefined && !/^[0-9a-f]{7,40}$/i.test(flags.head)) fail("--head must be a commit sha");
  const d = await getDraft(id);
  const why = postClaimRefusal(d, Date.now(), flags.head);
  if (why || !d?.postRequest) fail(`refused: ${why}`);
  d.postRequest = { ...d.postRequest, claimedAt: nowIso(), claimedBy: flags.by };
  await saveDraft(d);
  printJson({ ok: true, prId: id, postRequest: d.postRequest });
}

async function cmdPosted(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const usage = "usage: posted <PR_ID> --event <EVENT> --comments <N> --url <review html_url read back from the code host> [--skipped <N>]";
  const id = mustPrId(positionals[0], usage);
  if (!POST_EVENTS.includes(flags.event as PostEvent)) fail(usage);
  const n = Number(flags.comments);
  if (!Number.isInteger(n) || n < 0) fail("--comments must be a non-negative integer");
  // "Posted" must mean the code host has it: the poster reads the review back
  // (get_reviews) and passes its html_url. No URL → not verified → refuse, so
  // the draft never claims a post that didn't land.
  const ref = parsePrId(id)!;
  const host = codeHostOf(loadConfig().codeHost);
  if (!flags.url || flags.url === "true" || !host.isReviewUrl(flags.url, ref)) {
    fail(
      `refused: --url must be the address of this PR's review as read back from the code host (${host.reviewUrlShape(ref)}). ` +
        "If the review is not visible on the code host, record post-failed instead.",
    );
  }
  const d = await mustDraft(id);
  if (d.status !== "posting") fail(`refused: draft is '${d.status}', not posting`);
  d.status = "posted";
  const skipped = flags.skipped && flags.skipped !== "true" ? Number(flags.skipped) : 0;
  d.posted = {
    event: flags.event,
    at: nowIso(),
    commentCount: n,
    ...(Number.isInteger(skipped) && skipped > 0 ? { skipped } : {}),
    ...(flags.url && flags.url !== "true" ? { url: flags.url } : {}),
  };
  delete d.postRequest;
  delete d.error;
  await saveDraft(d);
  printJson({ ok: true, prId: id, posted: d.posted });
}

async function cmdPostFailed(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const usage = 'usage: post-failed <PR_ID> --reason "..."';
  const id = mustPrId(positionals[0], usage);
  if (!flags.reason || flags.reason === "true") fail(usage);
  const d = await mustDraft(id);
  if (d.status !== "posting") fail(`refused: draft is '${d.status}', not posting`);
  d.status = "ready";
  d.error = flags.reason;
  delete d.postRequest;
  await saveDraft(d);
  printJson({ ok: true, prId: id, status: d.status, error: d.error });
}

// ---------------------------------------------------------------------------
// Q&A ("ask the reviewer")
// ---------------------------------------------------------------------------

async function cmdQuestions(args: string[]): Promise<void> {
  const id = mustPrId(args[0], "usage: questions <PR_ID>");
  printJson(await S.listQuestions(id));
}

async function cmdAnswer(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const usage = "usage: answer <PR_ID> <QUESTION_ID> [--head <sha>]  (markdown answer on stdin)";
  const id = mustPrId(positionals[0], usage);
  const qid = positionals[1];
  if (!qid) fail(usage);
  const text = (await readStdin()).trim();
  if (!text) fail("answer: empty answer on stdin");
  if (text.length > 20_000) fail("answer: keep it under 20,000 characters");
  const qs = await S.listQuestions(id);
  const q = qs.find((x) => x.id === qid);
  if (!q) fail(`no question ${qid} on ${id}`);
  q.answer = text;
  q.status = "answered";
  q.answeredAt = nowIso();
  if (flags.head && flags.head !== "true") q.headSha = flags.head;
  delete q.error;
  await S.saveQuestions(id, qs);
  printJson({ ok: true, prId: id, id: qid, pending: qs.filter((x) => x.status === "pending").length });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const USAGE =
  "usage: tsx engine/reviews-cli.ts <prs|pr|request-sync|sync|drafts|draft|claim-review|save-draft|update-finding|request-post|claim-post|posted|post-failed|questions|answer> [args]";

export async function runReviewCli(opts: ReviewCliOptions, argv = process.argv.slice(2)): Promise<void> {
  S = opts.store;
  OPTS = opts;
  const [cmd, ...args] = argv;
  if (cmd && opts.commands?.[cmd]) return opts.commands[cmd](args);
  switch (cmd) {
    case "prs":
      return cmdPrs();
    case "pr":
      return cmdPr(args);
    case "request-sync":
      return cmdRequestSync();
    case "sync":
      return cmdSync();
    case "drafts":
      return cmdDrafts();
    case "draft":
      return cmdDraft(args);
    case "claim-review":
      return cmdClaimReview(args);
    case "save-draft":
      return cmdSaveDraft(args);
    case "update-finding":
      return cmdUpdateFinding(args);
    case "request-post":
      return cmdRequestPost(args);
    case "claim-post":
      return cmdClaimPost(args);
    case "posted":
      return cmdPosted(args);
    case "post-failed":
      return cmdPostFailed(args);
    case "questions":
      return cmdQuestions(args);
    case "answer":
      return cmdAnswer(args);
    case undefined:
      fail(usage(opts));
    default:
      fail(`unknown command: ${cmd}\n${usage(opts)}`);
  }
}

function usage(opts: ReviewCliOptions): string {
  const extra = Object.keys(opts.commands ?? {});
  const u = USAGE.replace("engine/reviews-cli.ts", `engine/${opts.name}-cli.ts`);
  return extra.length ? u.replace("> [args]", `|${extra.join("|")}> [args]`) : u;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  runReviewCli({ store: reviewStore, name: "reviews" }).catch((err) => {
    process.stderr.write(`reviews engine error: ${err?.stack ?? err}\n`);
    process.exit(1);
  });
}
