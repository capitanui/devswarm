/**
 * Review sections — UI server routes and background sync.
 *
 * Variants share this code:
 *   - "Review requests"  /api/reviews  (engine/reviews.ts): the optional core
 *     module `reviewRequests` (this file's `serverModule`), loaded only
 *     while that module is on;
 *   - a review section of another module (a pack's), under its own base and
 *     store (registerReviewVariant / startReviewVariantJobs) — it imports
 *     this file itself, whether or not `reviewRequests` is on.
 *
 * Routes (under the variant's base; :owner/:repo/:number name one PR):
 *   GET   <base>                                   → { snapshot, drafts, running, syncing, …extra }
 *   POST  <base>/refresh                           → launch the read-only sync agent
 *   POST  <base>/:owner/:repo/:number/review       → launch the reviewer (draft only, never posts)
 *   PATCH <base>/:owner/:repo/:number/findings/:fid ← {selected?, body?, title?}
 *   POST  <base>/:owner/:repo/:number/post         ← {event, body?, forceApprove?}; freezes the
 *                                                    postRequest, then launches review-poster
 *   GET   <base>/stream                            → SSE `update` events with the payload
 *
 * Refusals (stale draft, approve with blockers, review already running, …)
 * come from the same pure helpers the CLIs use and return 409 with the reason.
 * A reviewer/poster that exits without recording an outcome is cleaned up so a
 * draft never sits "reviewing"/"posting" forever.
 */
import fs from "node:fs";

import type { FastifyInstance } from "fastify";

import type { ServerModule } from "./modules.ts";
import type { RunTarget } from "./runs.ts";

import { parsePrId } from "../../engine/prs.ts";
import {
  POST_CLAIM_STALE_MS,
  POST_EVENTS,
  REVIEW_CLAIM_STALE_MS,
  applyFindingEdit,
  applyPostRequest,
  readReviewsConfig,
  reviewRefusal,
  reviewStore,
  type PostEvent,
  type ReviewStore,
} from "../../engine/reviews.ts";
import { nowIso } from "../../engine/state.ts";
import { loadConfig } from "../../engine/config.ts";
import { evaluateReviewPost, type ItemRef } from "../../engine/automation.ts";
import type { AutomationRuntime } from "./automation.ts";
import { describeSchedule, every, syncSchedule, syncWindowOpen } from "./schedule.ts";

export interface ReviewDeps {
  spawnJob: (
    job: string,
    prompt: string,
    opts?: {
      logName?: string;
      onExit?: () => void;
      model?: string;
      label?: string;
      agent?: string;
      target?: RunTarget;
    },
  ) => boolean;
  isJobRunning: (job: string) => boolean;
  parseInterval: (s: string | undefined) => number;
  log: (msg: string) => void;
  /** The automation runtime (./automation.ts): when the sync runs, whether new requests are reviewed at once and whether a draft is posted without a person are its rules. */
  automation?: AutomationRuntime;
  launchedRun?: (name: string) => string | undefined;
}

/** Everything that differs between review sections. */
export interface ReviewVariant {
  /** Short name for logs, e.g. "review requests". */
  name: string;
  apiBase: string;
  cli: string;
  store: ReviewStore<any, any>;
  syncJob: string;
  syncAgent: string;
  syncLabel: string;
  reviewerAgent: string;
  reviewerLabel: string;
  /** Job-name prefix; the PR id is appended. */
  reviewerJobPrefix: string;
  posterJobPrefix: string;
  /** Extra prompt for the reviewer / poster (which spec, which CLI). */
  reviewerPrompt: (prId: string) => string;
  /** Extra context for the pr-explainer in this section (e.g. which fact tools exist). */
  explainerHint?: string;
  syncPrompt: () => string;
  /**
   * Sync cadence in ms (NaN → shared schedule), for a section whose sync has
   * no automation rule (its job is not declared: engine/modules.ts `jobs`).
   * A declared job runs when its rule says, and this is not read.
   */
  syncIntervalMs?: (deps: ReviewDeps) => Promise<number>;
  /** The decision point of posting this section's drafts (engine/automation.ts), when a policy may post them. */
  postDecision?: string;
  /**
   * For a rule that starts the section's reviewer without naming a request
   * (the reviewer "after" the section's sync, with no `items`): the requests
   * to review now, by the section's own judgement — which are new, which
   * moved, how many at once. Without it such a rule starts nothing: the
   * reviewer works one named request.
   */
  autoReviews?: (api: ReviewApi) => Promise<string[]>;
  /**
   * The summary is a private briefing for the human: never posted. Posting
   * sends only the selected findings, each on its line (or file), never in the
   * review body / PR conversation.
   */
  privateSummary?: boolean;
  /** Extra payload fields (e.g. the cross-PR ledger). */
  extraPayload?: () => Promise<Record<string, unknown>>;
  /** Extra dirs/files to watch for SSE pushes (directories). */
  extraWatchDirs?: string[];
}

/** Handle the variant hooks get to start reviews. */
export interface ReviewApi {
  deps: ReviewDeps;
  variant: ReviewVariant;
  isReviewing: (prId: string) => boolean;
  launchReview: (prId: string, reason: string) => Promise<{ launched: boolean; error?: string }>;
}

function safe(prId: string): string {
  return prId.replace(/[^A-Za-z0-9]+/g, "-");
}

const EVENT_LABEL: Record<PostEvent, string> = {
  COMMENT: "Post Review (Comment)",
  REQUEST_CHANGES: "Post Review (Request Changes)",
  APPROVE: "Post Review (Approve)",
};

type PrParams = { owner: string; repo: string; number: string };

function prIdOf(p: PrParams): string | null {
  const id = `${p.owner}/${p.repo}#${p.number}`;
  return parsePrId(id) ? id : null;
}

function makeApi(deps: ReviewDeps, v: ReviewVariant) {
  const store = v.store;
  const reviewerJob = (prId: string) => `${v.reviewerJobPrefix}-${safe(prId)}`;
  const posterJob = (prId: string) => `${v.posterJobPrefix}-${safe(prId)}`;
  const askJob = (prId: string) => `pr-explainer-${v.apiBase.split("/").pop()}-${safe(prId)}`;

  const explainerPrompt = (prId: string) =>
    [
      `Run the swarm's pr-explainer for PR ${prId}. cwd is the repo root. The review CLI for this PR is \`${v.cli}\`.`,
      `Answer EVERY question with status "pending" in \`${v.cli} questions ${prId}\`, each with \`${v.cli} answer ${prId} <id> --head <sha>\` (markdown on stdin).`,
      v.explainerHint ?? "",
      "READ-ONLY: never post to the code host, never edit code, never change the draft. Then stop.",
    ]
      .filter(Boolean)
      .join(" ");

  /** After an explainer run: re-run for questions asked meanwhile; fail the ones it skipped twice. */
  async function afterExplainer(prId: string, attempt: number): Promise<void> {
    const qs = await store.listQuestions(prId);
    const pending = qs.filter((q) => q.status === "pending");
    if (!pending.length) return;
    if (attempt < 2 && launchExplainer(prId, attempt + 1)) return;
    for (const q of pending) {
      q.status = "failed";
      q.error = "The answering agent exited without an answer — see its run in Agents, then ask again.";
    }
    await store.saveQuestions(prId, qs);
  }

  function launchExplainer(prId: string, attempt = 1): boolean {
    const ok = deps.spawnJob(askJob(prId), explainerPrompt(prId), {
      model: "sonnet",
      agent: "pr-explainer",
      label: "Answer PR Questions",
      target: { type: "pr", key: prId },
      onExit: () => void afterExplainer(prId, attempt),
    });
    if (ok) deps.log(`pr-explainer launched on ${prId}`);
    return ok;
  }

  const reviewerPrompt = (prId: string) =>
    [
      v.reviewerPrompt(prId),
      `Start with \`${v.cli} claim-review ${prId} --by ${v.reviewerAgent}\`; if it refuses, stop.`,
      "READ-ONLY on the code host: never post comments, reviews or approvals — only write the draft.",
      `Save it with \`${v.cli} save-draft ${prId} --by ${v.reviewerAgent}\`, then stop.`,
    ].join(" ");

  const posterPrompt = (prId: string, event: PostEvent) =>
    [
      `Run the swarm's review-poster for PR ${prId} ONLY, following it exactly. cwd is the repo root.`,
      `The review CLI for this PR is \`${v.cli}\` — use it for every command.`,
      `Start by reading the PR from the code host (its state and head.sha), then \`${v.cli} claim-post ${prId} --by review-poster --head <that head.sha>\`; if it refuses, stop.`,
      v.privateSummary
        ? `INLINE ONLY: post the findings in postRequest.findingIds, each as an inline comment on its line (or a file-level comment when it has no line), as ONE review on the code host (event ${event}) on the draft's headSha. The review body is EXACTLY postRequest.body (the comment to the author the human approved — may be empty); if it is empty and the code host refuses an empty body, retry once with postRequest.fallbackBody verbatim. NEVER add the draft's summary, the analysis or any finding text to the body — a line the code host rejects is retried as a file comment, then skipped (record it with --skipped).`
        : `Post EXACTLY the draft's postRequest (event ${event}, its body, and only the findings in postRequest.findingIds) as ONE review on the code host on the draft's headSha — nothing else.`,
      `Then VERIFY: read the PR's reviews back (get_reviews) and find yours on the headSha; record \`${v.cli} posted … --url <its html_url>\` only if it is there (the CLI refuses without that URL), otherwise \`${v.cli} post-failed\`. Then stop.`,
    ].join(" ");

  async function payload() {
    const [snapshot, drafts, extra, questions] = await Promise.all([
      store.readSnapshot(),
      store.listDrafts(),
      v.extraPayload?.() ?? {},
      store.allQuestions(),
    ]);
    const ids = new Set<string>([...snapshot.prs.map((p: any) => p.id), ...drafts.map((d: any) => d.prId)]);
    return {
      snapshot,
      drafts,
      running: {
        reviews: [...ids].filter((id) => deps.isJobRunning(reviewerJob(id))),
        posts: [...ids].filter((id) => deps.isJobRunning(posterJob(id))),
        asks: Object.keys(questions).filter((id) => deps.isJobRunning(askJob(id))),
      },
      questions,
      syncing: deps.isJobRunning(v.syncJob),
      ...extra,
    };
  }

  /** After a reviewer run: a draft still "reviewing" means it died before saving. */
  async function afterReviewer(prId: string): Promise<void> {
    const d = await store.getDraft(prId);
    if (d?.status !== "reviewing") return;
    d.status = "failed";
    d.error = "The reviewer exited without saving a draft — see its activity log, then re-run.";
    await store.saveDraft(d);
    deps.log(`${v.reviewerAgent} on ${prId} exited without a draft`);
  }

  /** After a poster run: still "posting" means no outcome was recorded. */
  async function afterPoster(prId: string): Promise<void> {
    const d = await store.getDraft(prId);
    if (d?.status === "posted") {
      // Landed on the code host. The sync that follows (so approvals / requested-from reflect it in minutes, not
      // at the next scheduled sync) is a rule — "<sync job>, after review-poster" — carried out by the automation
      // runtime when the poster's run ends; nothing is chained here. (A pack's section gets it by declaring
      // `also: after review-poster` on its sync job.)
      return;
    }
    if (d?.status !== "posting") return;
    d.status = "ready";
    d.error = d.postRequest?.claimedAt
      ? "The poster exited without recording an outcome — check the PR on the code host before posting again."
      : "The poster exited before claiming the post; nothing was posted.";
    delete d.postRequest;
    await store.saveDraft(d);
    deps.log(`review-poster on ${prId} exited without an outcome`);
  }

  /** Drafts left reviewing/posting by a run this server no longer tracks (e.g. after a restart). */
  async function recoverAbandoned(): Promise<void> {
    const now = Date.now();
    // Questions left pending by a run this server no longer tracks.
    for (const [prId, qs] of Object.entries(await store.allQuestions())) {
      const stuck = qs.some((q) => q.status === "pending" && now - Date.parse(q.askedAt) > 2 * 60_000);
      if (stuck && !deps.isJobRunning(askJob(prId))) launchExplainer(prId);
    }
    for (const d of await store.listDrafts()) {
      if (d.status === "reviewing" && !deps.isJobRunning(reviewerJob(d.prId))) {
        if (now - Date.parse(d.claimedAt ?? d.reviewedAt) > REVIEW_CLAIM_STALE_MS) await afterReviewer(d.prId);
      } else if (d.status === "posting" && !deps.isJobRunning(posterJob(d.prId))) {
        const since = d.postRequest?.claimedAt ?? d.postRequest?.requestedAt;
        if (!since || now - Date.parse(since) > POST_CLAIM_STALE_MS) await afterPoster(d.prId);
      }
    }
  }

  const api: ReviewApi = {
    deps,
    variant: v,
    isReviewing: (prId) => deps.isJobRunning(reviewerJob(prId)),
    async launchReview(prId, reason) {
      const why = reviewRefusal(await store.getDraft(prId));
      if (why) return { launched: false, error: why };
      const launched = deps.spawnJob(reviewerJob(prId), reviewerPrompt(prId), {
        agent: v.reviewerAgent,
        label: reason === "manual" ? v.reviewerLabel : `${v.reviewerLabel} (Auto)`,
        target: { type: "pr", key: prId },
        onExit: () => void afterReviewer(prId),
      });
      if (launched) deps.log(`${v.reviewerAgent} launched on ${prId} (${reason})`);
      return { launched };
    },
  };

  function launchSync(reason: string): boolean {
    const launched = deps.spawnJob(v.syncJob, v.syncPrompt(), {
      model: "haiku",
      agent: v.syncAgent,
      label: reason === "manual refresh" ? `${v.syncLabel} (Manual)` : v.syncLabel,
      onExit: () => {
        void (async () => {
          const s = await store.readSnapshot();
          if (s.syncRequestedAt) {
            delete s.syncRequestedAt;
            await store.writeSnapshot(s);
          }
        })().catch((e) => deps.log(`${v.name} after-sync failed: ${e?.message ?? e}`));
      },
    });
    if (launched) deps.log(`${v.name} sync launched (${reason})`);
    return launched;
  }

  /** Start the poster for a draft whose post request was just set. Undoes the request when the run cannot start. */
  async function launchPoster(prId: string, event: PostEvent): Promise<boolean> {
    const launched = deps.spawnJob(posterJob(prId), posterPrompt(prId, event), {
      model: "haiku",
      agent: "review-poster",
      label: EVENT_LABEL[event],
      target: { type: "pr", key: prId },
      onExit: () => void afterPoster(prId),
    });
    if (!launched) {
      // Couldn't start — undo the request so the draft isn't stuck "posting".
      await afterPoster(prId);
      return false;
    }
    deps.log(`review-poster ${event} launched on ${prId}`);
    return true;
  }

  return { store, reviewerJob, posterJob, askJob, posterPrompt, payload, afterPoster, recoverAbandoned, launchSync, launchExplainer, launchPoster, api };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function registerReviewVariant(app: FastifyInstance, deps: ReviewDeps, v: ReviewVariant): Promise<void> {
  const x = makeApi(deps, v);
  const B = v.apiBase;

  app.get(B, async () => x.payload());

  app.post(`${B}/refresh`, async () => {
    const snap = await x.store.readSnapshot();
    snap.syncRequestedAt = nowIso();
    await x.store.writeSnapshot(snap);
    const launched = x.launchSync("manual refresh");
    return { ok: true, launched, alreadyRunning: !launched };
  });

  app.post<{ Params: PrParams }>(`${B}/:owner/:repo/:number/review`, async (req, reply) => {
    const prId = prIdOf(req.params);
    if (!prId) {
      reply.code(400);
      return { ok: false, error: "bad PR id" };
    }
    if (!(await x.store.readSnapshot()).prs.some((p: any) => p.id === prId)) {
      reply.code(404);
      return { ok: false, error: `PR not in this section: ${prId} (refresh first)` };
    }
    const r = await x.api.launchReview(prId, "manual");
    if (r.error) {
      reply.code(409);
      return { ok: false, error: r.error };
    }
    return { ok: true, launched: r.launched, alreadyRunning: !r.launched };
  });

  app.post<{ Params: PrParams; Body: { question?: unknown } }>(`${B}/:owner/:repo/:number/ask`, async (req, reply) => {
    const prId = prIdOf(req.params);
    const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
    if (!prId || !question) {
      reply.code(400);
      return { ok: false, error: !prId ? "bad PR id" : "question must be a non-empty string" };
    }
    if (question.length > 4000) {
      reply.code(400);
      return { ok: false, error: "keep the question under 4000 characters" };
    }
    if (!(await x.store.readSnapshot()).prs.some((p: any) => p.id === prId) && !(await x.store.getDraft(prId))) {
      reply.code(404);
      return { ok: false, error: `PR not in this section: ${prId}` };
    }
    const qs = await x.store.listQuestions(prId);
    const q = { id: `q${Date.now().toString(36)}`, question, askedAt: nowIso(), status: "pending" as const };
    qs.push(q);
    await x.store.saveQuestions(prId, qs);
    // Single-flight per PR: a run in progress picks it up on its re-check when it exits.
    const launched = deps.isJobRunning(x.askJob(prId)) ? false : x.launchExplainer(prId);
    return { ok: true, question: q, launched };
  });

  app.post<{ Params: PrParams & { qid: string } }>(`${B}/:owner/:repo/:number/ask/:qid/retry`, async (req, reply) => {
    const prId = prIdOf(req.params);
    if (!prId) {
      reply.code(400);
      return { ok: false, error: "bad PR id" };
    }
    const qs = await x.store.listQuestions(prId);
    const q = qs.find((y) => y.id === req.params.qid);
    if (!q) {
      reply.code(404);
      return { ok: false, error: "question not found" };
    }
    q.status = "pending";
    delete q.error;
    await x.store.saveQuestions(prId, qs);
    const launched = deps.isJobRunning(x.askJob(prId)) ? false : x.launchExplainer(prId);
    return { ok: true, launched };
  });

  app.patch<{ Params: PrParams & { fid: string } }>(`${B}/:owner/:repo/:number/findings/:fid`, async (req, reply) => {
    const prId = prIdOf(req.params);
    const body = req.body;
    if (!prId || !body || typeof body !== "object" || Array.isArray(body)) {
      reply.code(400);
      return { ok: false, error: !prId ? "bad PR id" : "body must be a JSON object" };
    }
    const d = await x.store.getDraft(prId);
    if (!d) {
      reply.code(404);
      return { ok: false, error: `no draft for ${prId}` };
    }
    const why = applyFindingEdit(d, req.params.fid, body as Record<string, unknown>);
    if (why) {
      reply.code(why.startsWith("finding not found") ? 404 : why.includes("must be") || why === "nothing to change" ? 400 : 409);
      return { ok: false, error: why };
    }
    await x.store.saveDraft(d);
    return { ok: true, finding: d.findings.find((f: any) => f.id === req.params.fid) };
  });

  app.post<{ Params: PrParams }>(`${B}/:owner/:repo/:number/post`, async (req, reply) => {
    const prId = prIdOf(req.params);
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (!prId) {
      reply.code(400);
      return { ok: false, error: "bad PR id" };
    }
    if (typeof b.event !== "string" || !(POST_EVENTS as readonly string[]).includes(b.event)) {
      reply.code(400);
      return { ok: false, error: `event must be ${POST_EVENTS.join("|")}` };
    }
    if (b.body !== undefined && typeof b.body !== "string") {
      reply.code(400);
      return { ok: false, error: "body must be a string" };
    }
    if (b.forceApprove !== undefined && typeof b.forceApprove !== "boolean") {
      reply.code(400);
      return { ok: false, error: "forceApprove must be a boolean" };
    }
    const event = b.event as PostEvent;
    const d = await x.store.getDraft(prId);
    if (!d) {
      reply.code(404);
      return { ok: false, error: `no draft for ${prId} — run the review first` };
    }
    if (deps.isJobRunning(x.posterJob(prId))) {
      reply.code(409);
      return { ok: false, error: "a post is already running for this PR" };
    }
    const why = applyPostRequest(d, event, {
      body: b.body as string | undefined,
      forceApprove: b.forceApprove === true,
      privateSummary: v.privateSummary,
    });
    if (why) {
      reply.code(409);
      return { ok: false, error: why };
    }
    await x.store.saveDraft(d);
    const launched = await x.launchPoster(prId, event);
    if (!launched) {
      reply.code(409);
      return { ok: false, error: "could not launch the poster; nothing was posted" };
    }
    return { ok: true, launched, postRequest: d.postRequest };
  });

  app.get(`${B}/stream`, async (req, reply) => {
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.write(": connected\n\n");

    let closed = false;
    let debounceTimer: NodeJS.Timeout | null = null;

    const pushUpdate = async () => {
      if (closed) return;
      try {
        reply.raw.write(`event: update\ndata: ${JSON.stringify(await x.payload())}\n\n`);
      } catch (err) {
        req.log.error({ err }, `failed to push ${v.name} SSE update`);
      }
    };

    const scheduleUpdate = () => {
      if (closed) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void pushUpdate();
      }, 200);
    };

    const watchers: fs.FSWatcher[] = [];
    for (const dir of [x.store.dir, x.store.draftsDir, x.store.questionsDir, ...(v.extraWatchDirs ?? [])]) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        const w = fs.watch(dir, () => scheduleUpdate());
        w.on("error", (err) => req.log.warn({ err, dir }, "fs.watch error"));
        watchers.push(w);
      } catch (err) {
        req.log.warn({ err, dir }, "could not watch dir");
      }
    }

    const heartbeat = setInterval(() => {
      if (!closed) reply.raw.write(`: heartbeat ${Date.now()}\n\n`);
    }, 25_000);

    void pushUpdate();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      if (debounceTimer) clearTimeout(debounceTimer);
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          /* ignore */
        }
      }
    };
    req.raw.on("close", cleanup);
    reply.raw.on("close", cleanup);
    return reply;
  });
}

// ---------------------------------------------------------------------------
// Background sync
// ---------------------------------------------------------------------------

/**
 * Periodic read-only sync. Scheduled from the snapshot's syncedAt (not
 * uptime), with a per-launch gate so a run that fails to write doesn't
 * relaunch every tick. Pauses at weekends with the shared schedule; Refresh
 * still runs one. Also cleans up abandoned drafts.
 */
/**
 * Per variant, for the life of the process: when the sync was last launched.
 * Not in the closure below, which is rebuilt each time a config change
 * re-arms the jobs — that would forget a launch and start the sync again at
 * once. (What follows a sync — reviewing each new request — is a rule:
 * "<reviewer>, after <sync job>, for each new item".)
 */
const syncGuards = new Map<string, { launchedAt: number }>();

/** A review request as what the automation rules read. */
const requestItem = (p: any): ItemRef => ({
  kind: "review-request",
  key: p.id,
  facts: {
    repo: `${p.owner}/${p.repo}`,
    repos: p.repo,
    author: p.author,
    labels: p.labels ?? [],
    requestedFrom: p.requestedFrom ?? [],
    changedLines: p.additions !== undefined || p.deletions !== undefined ? (p.additions ?? 0) + (p.deletions ?? 0) : undefined,
    changedFiles: p.changedFiles,
    version: p.headSha ?? "",
  },
});

/**
 * What of a review section the automation rules start and decide: its sync
 * (on its schedule), its reviewer (for one request: after a sync, on an
 * event, from a webhook or Slack) and the posting of a finished draft (the
 * section's `postDecision`, off unless a rule switches it on).
 */
function registerReviewAutomation(deps: ReviewDeps, v: ReviewVariant, x: ReturnType<typeof makeApi>): void {
  const rt = deps.automation;
  if (!rt) return;
  rt.registerStarter(v.syncJob, {
    lastRunAt: async () => {
      const at = (await x.store.readSnapshot()).syncedAt;
      return at ? Date.parse(at) : undefined;
    },
    items: async () => (await x.store.readSnapshot()).prs.map(requestItem),
    newItemEvent: "review.requested",
    start: async ({ by, item }) => {
      if (deps.isJobRunning(v.syncJob)) return { started: false, reason: "the sync is already running" };
      // After the poster: only when it posted a draft of this section (its run also ends when it posted nothing, or posted for another section).
      if (by.kind === "after" && by.detail === "after review-poster" && (!item?.key || (await x.store.getDraft(item.key))?.status !== "posted")) return { started: false, reason: "no review of this section was posted" };
      return x.launchSync(by.kind === "after" ? "after post" : "interval") ? { started: true, runId: deps.launchedRun?.(v.syncJob) } : { started: false, reason: "the sync could not be started" };
    },
  });
  rt.registerStarter(v.reviewerAgent, {
    runNames: [new RegExp(`^${v.reviewerJobPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)],
    start: async ({ item }) => {
      const prId = item?.key;
      if (!prId && v.autoReviews) {
        // No request was named: the section says which are due.
        const due = await v.autoReviews(x.api);
        const launched: string[] = [];
        for (const id of due) {
          const r = await x.api.launchReview(id, "auto");
          if (r.launched) launched.push(id);
          else deps.log(`${v.name}: automatic review of ${id} not started: ${r.error ?? "the reviewer could not be started"}`);
        }
        if (!launched.length) return { started: false, reason: due.length ? "the reviewer could not be started" : "no request is due for a review" };
        const runId = launched.length === 1 ? deps.launchedRun?.(x.reviewerJob(launched[0])) : undefined;
        return { started: true, ...(runId ? { runId } : {}) };
      }
      if (!prId || !parsePrId(prId)) return { started: false, reason: "it reviews one pull request: none was named (owner/repo#number)" };
      const request = (await x.store.readSnapshot()).prs.find((p: any) => p.id === prId);
      const draft = await x.store.getDraft(prId);
      // One review per commit: a draft of the head the request is at is not made again by a rule.
      if (draft && !draft.stale && draft.status !== "failed" && (!request?.headSha || draft.headSha === request.headSha)) return { started: false, reason: `already reviewed at this commit (draft ${draft.status})` };
      const r = await x.api.launchReview(prId, "auto");
      return r.launched ? { started: true, runId: deps.launchedRun?.(x.reviewerJob(prId)) } : { started: false, reason: r.error ?? "the reviewer could not be started" };
    },
  });
  if (!v.postDecision) return;
  const me = () => loadConfig().identity.codeHostLogin;
  const find = async (prId: string | undefined) => ({
    draft: prId ? await x.store.getDraft(prId) : null,
    request: prId ? ((await x.store.readSnapshot()).prs.find((p: any) => p.id === prId) ?? null) : null,
  });
  rt.registerDecision(v.postDecision, {
    async candidates() {
      return (await x.store.listDrafts()).filter((d: any) => d.status === "ready").map((d: any): ItemRef => ({ kind: "review-request", key: d.prId, facts: { version: `${d.headSha}:${d.reviewedAt ?? ""}` } }));
    },
    async evaluate(_p, item, rule) {
      const { draft, request } = await find(item.key);
      const ev = evaluateReviewPost(draft, request, rule.policy, me());
      const what = ev.action ? `post the review of ${item.key} as ${ev.action.event === "APPROVE" ? `an approval${ev.action.findingIds.length ? ` with ${ev.action.findingIds.length} comment(s)` : ""}` : "a request for changes"}` : `post the review of ${item.key}`;
      return { pass: ev.pass, conditions: ev.conditions, what };
    },
    async perform(_p, item, rule) {
      const prId = item.key as string;
      const { draft, request } = await find(prId);
      // Read again at the moment of posting: the draft or the pull request may have changed since it was evaluated.
      const ev = evaluateReviewPost(draft, request, rule.policy, me());
      if (!draft || !ev.pass || !ev.action) throw new Error(ev.conditions.find((c) => !c.ok)?.label ?? "the policy no longer holds");
      if (deps.isJobRunning(x.posterJob(prId))) throw new Error("a post is already running for this pull request");
      const post = new Set(ev.action.findingIds);
      for (const f of draft.findings) f.selected = post.has(f.id);
      const why = applyPostRequest(draft, ev.action.event, { privateSummary: v.privateSummary });
      if (why) throw new Error(why);
      // Nobody read this draft: the poster has to show the commit it found on the code host when it claims the post (`claim-post --head`), and the engine refuses one that is not the draft's.
      if (draft.postRequest) draft.postRequest.automatic = true;
      await x.store.saveDraft(draft);
      if (!(await x.launchPoster(prId, ev.action.event))) throw new Error("could not launch the poster; nothing was posted");
      const runId = deps.launchedRun?.(x.posterJob(prId));
      return { ...(runId ? { runId } : {}), what: `posted the review of ${prId} as ${ev.action.event === "APPROVE" ? "an approval" : "a request for changes"}${post.size ? ` with ${post.size} comment(s)` : ""}` };
    },
  });
}

/** Per variant, for the life of the process: which variants registered with the automation runtime. */
const registered = new Set<string>();

export async function startReviewVariantJobs(deps: ReviewDeps, v: ReviewVariant, rearm = false): Promise<void> {
  const x = makeApi(deps, v);
  if (!registered.has(v.name)) {
    registered.add(v.name);
    registerReviewAutomation(deps, v, x);
  }
  await x.recoverAbandoned().catch((e) => deps.log(`${v.name} recovery failed: ${e?.message ?? e}`));

  // A sync with an automation rule runs when the rule says. One without (a section whose job is not declared) keeps its own cadence here.
  const ruled = !!deps.automation?.rule(v.syncJob);
  let syncMs = ruled || !v.syncIntervalMs ? 0 : await v.syncIntervalMs(deps);
  if (Number.isNaN(syncMs)) syncMs = syncSchedule().intervalMs;
  const guard = syncGuards.get(v.name) ?? { launchedAt: 0 };
  syncGuards.set(v.name, guard);
  const tick = async () => {
    await x.recoverAbandoned();
    if (!(syncMs > 0) || !syncWindowOpen() || deps.isJobRunning(v.syncJob)) return;
    const snap = await x.store.readSnapshot();
    const now = Date.now();
    const age = snap.syncedAt ? now - Date.parse(snap.syncedAt) : Infinity;
    if (age >= syncMs && now - guard.launchedAt >= syncMs && x.launchSync("interval")) guard.launchedAt = now;
  };
  every(() => void tick().catch((e) => deps.log(`${v.name} tick failed: ${e?.message ?? e}`)), 30_000);
  if (!rearm) deps.log(ruled ? `${v.name}: sync by its automation rule (${v.syncJob})` : syncMs > 0 ? `${v.name}: sync every ${Math.round(syncMs / 60_000)}m (haiku)${syncSchedule().weekdaysOnly ? ", Mon–Fri only" : ""} (${describeSchedule()})` : `${v.name} sync disabled`);
  void tick().catch((e) => deps.log(`${v.name} tick failed: ${e?.message ?? e}`));
}

// ---------------------------------------------------------------------------
// The review-requests variant
// ---------------------------------------------------------------------------

const REVIEWS_CLI = "npx tsx engine/reviews-cli.ts";

export const PR_REVIEWS: ReviewVariant = {
  name: "review requests",
  apiBase: "/api/reviews",
  cli: REVIEWS_CLI,
  store: reviewStore,
  syncJob: "review-requests-sync",
  syncAgent: "review-requests-sync",
  syncLabel: "Collect Review Requests",
  reviewerAgent: "pr-reviewer",
  reviewerLabel: "Review PR",
  reviewerJobPrefix: "pr-reviewer",
  posterJobPrefix: "review-poster",
  syncPrompt: () =>
    [
      "Run ONE pass of the swarm's review-requests-sync job, following your agent definition exactly. cwd is the repo root.",
      `READ-ONLY on the code host. Write the result with \`${REVIEWS_CLI} sync\`; if the code host is unreachable, do NOT call sync. Then stop.`,
    ].join(" "),
  reviewerPrompt: (prId) =>
    `Run the swarm's pr-reviewer for PR ${prId} ONLY, following it exactly. cwd is the repo root.`,
  postDecision: "review.post",
};

export const registerReviews = (app: FastifyInstance, deps: ReviewDeps) => registerReviewVariant(app, deps, PR_REVIEWS);
export const startReviewJobs = (deps: ReviewDeps, rearm = false) => startReviewVariantJobs(deps, PR_REVIEWS, rearm);

/**
 * The module's server entry (engine/modules.ts `reviewRequests`): loaded, and its routes and timers set up, only
 * while it is on. The review machinery above is also what a pack's own review section is built from
 * (`registerReviewVariant`), whether or not this module is on.
 */
export const serverModule: ServerModule = {
  id: "reviewRequests",
  register: (app, ctx) => registerReviews(app, ctx),
  startJobs: (ctx, rearm) => startReviewJobs(ctx, rearm),
};
