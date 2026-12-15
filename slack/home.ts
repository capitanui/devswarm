/**
 * App Home tab — a button dashboard (no slash commands needed).
 *
 *   homeView(data, opts)   PURE: the swarm's API data → Block Kit `home` view (≤ 100 blocks)
 *   createHome(ctx)        publisher: views.publish for the owner; `publish(flash)`
 *                          now (after app_home_opened / a Home action), `request()`
 *                          debounced to ≤ 1 publish per 30s (from the notifier poll).
 *
 * The team backlog, one's pull requests and review requests are optional
 * modules of the server: Home has a button, a count and a list for one only
 * while the server runs it (`HomeData.views`).
 *
 * Buttons reuse the DM builders and action values (blocks.ts), so a click on
 * Home runs exactly the same handler as in a DM — with the same confirms and
 * the same server-side guards. The outcome of a Home click is shown as a
 * one-off line at the top of the next publish.
 */
import { site } from "./site.js";
import type { Feature } from "../engine/state.js";
import type { PullRequest } from "../engine/prs.js";
import type { ReviewDraft, ReviewRequest } from "../engine/reviews.js";
import { ALL_VIEWS, describeError, type RunRow, type Views } from "./api.js";
import {
  actions,
  blockingOf,
  button,
  classifyNeed,
  clip,
  context,
  divider,
  esc,
  featureButtons,
  header,
  hhmm,
  linkButton,
  postButtons,
  prButtonsFor,
  prLine,
  runReviewButton,
  section,
  shortPr,
  type Need,
} from "./blocks.js";
import type { BotCtx, HomeCtl } from "./bot.js";
import type { Block } from "./slackApi.js";
import { isMuted } from "./state.js";

export const HOME_MAX_BLOCKS = 100;
export const HOME_DEBOUNCE_MS = 30_000;
const MAX_NEEDS = 10;
const MAX_REVIEWS = 8;
const MAX_PRS = 8;
const MAX_AGENTS = 8;

export interface HomeData {
  features: Feature[];
  prs: PullRequest[];
  reviews: { prs: ReviewRequest[]; drafts: ReviewDraft[]; running?: string[] };
  running: RunRow[];
  costUsd?: number;
  /** The optional views the server runs. Unset = all (a caller that renders given data). */
  views?: Views;
}

export interface HomeOpts {
  flash?: string;
  muteUntil?: string;
  panelUrl: string;
  now?: Date;
}

const NEED_ORDER: Record<Need["kind"], number> = { failed: 0, blocked: 1, questions: 2, approval: 3, signoff: 4 };
const NEED_ICON: Record<Need["kind"], string> = { failed: ":x:", blocked: ":no_entry:", questions: ":question:", approval: ":white_check_mark:", signoff: ":dart:" };
const VERDICT: Record<string, string> = { approve: "Approve", comment: "Comment", request_changes: "Request Changes" };

export function isReady(p: PullRequest): boolean {
  return !p.draft && p.mergeState === "clean" && (p.checks.state === "success" || p.checks.state === "none") && p.review.decision !== "changes_requested";
}

/** Lower = needs attention sooner. */
function prRank(p: PullRequest): number {
  if (p.checks.state === "failure") return 0;
  if (p.mergeState === "conflicting") return 1;
  if (p.review.decision === "changes_requested") return 2;
  if (p.mergeState === "behind") return 3;
  if (isReady(p)) return 4;
  return 5;
}

function elapsed(startedAt: string, now: Date): string {
  const s = Math.max(0, Math.round((now.getTime() - Date.parse(startedAt)) / 1000));
  return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`;
}

function more(n: number, what: string, panelUrl: string): Block {
  return section(`_+${n} more ${what}_`, linkButton("Open In Panel", panelUrl));
}

export function homeView(d: HomeData, o: HomeOpts): Block {
  const now = o.now ?? new Date();
  const views = d.views ?? ALL_VIEWS;
  const needs = d.features
    .map((f) => ({ f, need: classifyNeed(f) }))
    .filter((x): x is { f: Feature; need: Need } => !!x.need)
    .sort((a, b) => NEED_ORDER[a.need.kind] - NEED_ORDER[b.need.kind]);
  const openPrs = d.prs.filter((p) => (p.state ?? "open") === "open").sort((a, b) => prRank(a) - prRank(b));
  const mine = d.reviews.prs.filter((r) => r.requestedFrom.includes("me"));
  const team = d.reviews.prs.filter((r) => !r.requestedFrom.includes("me") && r.requestedFrom.includes("team") && !r.authorIsBot);
  const reviewList = [...mine, ...team];
  const muted = !!o.muteUntil && Date.parse(o.muteUntil) > now.getTime();

  const blocks: Block[] = [];
  blocks.push(header(site().name));
  if (o.flash) blocks.push(context(o.flash));
  blocks.push(
    section(
      [
        `*${needs.length}* need${needs.length === 1 ? "s" : ""} you`,
        `*${d.running.length}* agent${d.running.length === 1 ? "" : "s"} running`,
        views.prs ? `*${openPrs.length}* open PR${openPrs.length === 1 ? "" : "s"}${openPrs.filter(isReady).length ? ` (${openPrs.filter(isReady).length} ready to merge)` : ""}` : "",
        views.reviews ? `*${d.reviews.prs.length}* review request${d.reviews.prs.length === 1 ? "" : "s"} (${mine.length} from you)` : "",
        d.costUsd !== undefined ? `*$${d.costUsd.toFixed(2)}* today` : "",
      ]
        .filter(Boolean)
        .join("  ·  "),
    ),
  );
  blocks.push(context(`Updated ${hhmm(now)}${muted ? ` · :zzz: DMs muted until ${hhmm(new Date(o.muteUntil!))}` : ""}`));
  blocks.push(
    actions("home:top", [
      button("Refresh", { v: "home_refresh" }),
      ...(views.backlog
        ? [
            button("Refresh From Tracker", { v: "pool_refresh" }, {
              confirm: { title: "Refresh from the tracker?", text: "Runs the read-only team backlog sync (an agent run) to pick up new and changed tracker issues.", confirm: "Refresh" },
            }),
          ]
        : []),
      ...(views.prs
        ? [
            button("Check PRs", { v: "prs_refresh" }, {
              confirm: { title: "Check your PRs?", text: "Runs the read-only sync of your pull requests against the code host.", confirm: "Check PRs" },
            }),
          ]
        : []),
      ...(views.reviews
        ? [
            button("Check Reviews", { v: "reviews_refresh" }, {
              confirm: { title: "Check review requests?", text: "Runs the read-only review-requests sync against the code host.", confirm: "Check Reviews" },
            }),
          ]
        : []),
      muted ? button("Unmute", { v: "unmute" }) : button("Mute 1h", { v: "mute", minutes: 60 }),
    ]),
  );

  // --- Needs You ----------------------------------------------------------
  blocks.push(divider(), header(`Needs You (${needs.length})`));
  if (!needs.length) blocks.push(context(":sparkles: Nothing needs you right now."));
  for (const { f, need } of needs.slice(0, MAX_NEEDS)) {
    const title = f.issueUrl ? `*<${f.issueUrl}|${esc(f.key)}>* — ${esc(f.title)}` : `*${esc(f.key)}* — ${esc(f.title)}`;
    const preview = need.preview ? `\n${esc(clip(need.preview.replace(/\s+/g, " "), 220))}` : "";
    blocks.push(section(`${NEED_ICON[need.kind]} ${title}\n_${need.reason}_${preview}`));
    const btns = featureButtons(f, need);
    if (btns.length) blocks.push(actions(`need:${f.key}`, btns));
  }
  if (needs.length > MAX_NEEDS) blocks.push(more(needs.length - MAX_NEEDS, "items", o.panelUrl));

  // --- Reviews (module `reviewRequests`) ------------------------------------
  if (views.reviews) blocks.push(divider(), header(`Reviews (${reviewList.length})`));
  if (views.reviews && !reviewList.length) blocks.push(context("No PRs are waiting for your review."));
  const drafts = new Map(d.reviews.drafts.map((x) => [x.prId, x]));
  for (const r of views.reviews ? reviewList.slice(0, MAX_REVIEWS) : []) {
    const dr = drafts.get(r.id);
    const who = r.requestedFrom.includes("me") ? ":bust_in_silhouette: you" : `:busts_in_silhouette: ${r.team?.split("/").pop() ?? "team"}`;
    const reviewing = d.reviews.running?.includes(r.id) || dr?.status === "reviewing";
    let state = "";
    let accessory: Block | undefined = runReviewButton(r.id);
    if (reviewing) {
      state = " · _reviewing…_";
      accessory = undefined;
    } else if (dr?.status === "posting") {
      state = " · _posting…_";
      accessory = undefined;
    } else if (dr?.status === "posted") {
      state = ` · :white_check_mark: posted ${dr.posted?.event?.toLowerCase().replace("_", " ") ?? ""}`;
      accessory = runReviewButton(r.id, "Re-Run Review");
    } else if (dr?.status === "ready" && dr.stale) {
      state = " · :warning: draft stale (new commits)";
      accessory = runReviewButton(r.id, "Re-Run Review");
    } else if (dr?.status === "ready") {
      accessory = undefined;
    } else if (dr?.status === "failed") {
      state = " · :x: review failed";
      accessory = runReviewButton(r.id, "Re-Run Review");
    }
    blocks.push(
      section(`*<${r.url}|${esc(`${r.repo}#${r.number}`)}>* ${esc(clip(r.title, 120))}\n${who} · by ${esc(r.author)}${state}`, accessory),
    );
    if (dr?.status === "ready" && !dr.stale) {
      const counts = ["blocker", "major", "minor", "nit"]
        .map((s) => [s, dr.findings.filter((x) => x.severity === s && x.selected).length] as const)
        .filter(([, n]) => n > 0)
        .map(([s, n]) => `${n} ${s}`)
        .join(", ");
      blocks.push(
        context(
          `:mag: Draft: *${VERDICT[dr.verdict]}* — ${esc(clip(dr.summary, 200))}`,
          `${counts || "no findings selected"}${blockingOf(dr).length ? " · approve blocked by a blocker/major" : ""}`,
        ),
      );
      blocks.push(actions(`rv:${r.id}`, postButtons(dr)));
    }
  }
  if (views.reviews && reviewList.length > MAX_REVIEWS) blocks.push(more(reviewList.length - MAX_REVIEWS, "review requests", o.panelUrl));

  // --- Pull requests (module `myPullRequests`) ------------------------------
  if (views.prs) blocks.push(divider(), header(`Pull Requests (${openPrs.length})`));
  if (views.prs && !openPrs.length) blocks.push(context("You have no open PRs."));
  for (const p of views.prs ? openPrs.slice(0, MAX_PRS) : []) {
    blocks.push(section(`${isReady(p) ? ":white_check_mark: *Ready To Merge* · " : ""}${prLine(p)}`));
    blocks.push(actions(`pr:${p.id}`, [...prButtonsFor(p), linkButton("Open PR", p.url)]));
  }
  if (views.prs && openPrs.length > MAX_PRS) blocks.push(more(openPrs.length - MAX_PRS, "PRs", o.panelUrl));

  // --- Agents -------------------------------------------------------------
  blocks.push(divider(), header(`Agents (${d.running.length} running)`));
  if (!d.running.length) blocks.push(context("No agents running."));
  else
    blocks.push(
      section(
        d.running
          .slice(0, MAX_AGENTS)
          .map((r) => `• *${esc(r.agentName ?? r.label ?? r.name)}*${r.label && r.agentName ? ` — ${esc(r.label)}` : ""}${r.target?.key ? ` · ${esc(shortPr(r.target.key))}` : ""} · ${elapsed(r.startedAt, now)}`)
          .join("\n") + (d.running.length > MAX_AGENTS ? `\n_+${d.running.length - MAX_AGENTS} more_` : ""),
      ),
    );
  if (d.costUsd !== undefined) blocks.push(context(`Cost in the last 24h: $${d.costUsd.toFixed(2)}`));

  return { type: "home", blocks: fit(blocks, o.panelUrl) };
}

/** Hard cap at 100 blocks, ending with an "Open In Panel" pointer. */
function fit(blocks: Block[], panelUrl: string): Block[] {
  if (blocks.length <= HOME_MAX_BLOCKS) return blocks;
  const kept = blocks.slice(0, HOME_MAX_BLOCKS - 1);
  kept.push(more(blocks.length - kept.length, "items", panelUrl));
  return kept;
}

export function serverDownView(err: unknown, flash?: string): Block {
  return {
    type: "home",
    blocks: [
      header(site().name),
      ...(flash ? [context(flash)] : []),
      section(`:electric_plug: ${esc(describeError(err))}`),
      actions("home:top", [button("Refresh", { v: "home_refresh" })]),
    ],
  };
}

export function privateHomeView(): Block {
  return { type: "home", blocks: [section(":lock: This app is private — it only works for its owner.")] };
}

// ---------------------------------------------------------------------------
// Publisher
// ---------------------------------------------------------------------------

export async function loadHomeData(ctx: BotCtx): Promise<HomeData> {
  const [views, features, prs, reviews, runs, usage] = await Promise.all([
    ctx.api.views(),
    ctx.api.features(),
    ctx.api.prs(),
    ctx.api.reviews(),
    ctx.api.runs(),
    ctx.api.usageToday().catch(() => null),
  ]);
  return {
    views,
    features,
    prs: prs.snapshot.prs,
    reviews: { prs: reviews.snapshot.prs, drafts: reviews.drafts, running: reviews.running?.reviews },
    running: runs.running,
    costUsd: usage?.total.costUsd,
  };
}

/** What, if changed, is worth re-publishing Home for (ignores clocks/costs). */
export function homeFingerprint(d: HomeData, muteUntil?: string): string {
  return JSON.stringify([
    d.views ?? ALL_VIEWS,
    d.features.map((f) => [f.key, f.stage, f.gates.filter((g) => g.status === "pending").length, f.questions.filter((q) => !q.answer).length]),
    d.prs.map((p) => [p.id, p.state, p.checks.state, p.mergeState, p.review.decision]),
    d.reviews.prs.map((r) => r.id),
    d.reviews.drafts.map((x) => [x.prId, x.status, x.reviewedAt, x.stale, x.findings.filter((f) => f.selected).length]),
    d.reviews.running ?? [],
    d.running.map((r) => r.id),
    muteUntil ?? "",
  ]);
}

export function createHome(ctx: BotCtx, opts: { panelUrl: string; debounceMs?: number }): HomeCtl {
  const debounce = opts.debounceMs ?? HOME_DEBOUNCE_MS;
  let lastAt = 0;
  let lastPrint = "";
  let timer: NodeJS.Timeout | null = null;
  let busy: Promise<void> = Promise.resolve();

  async function publishNow(flash?: string, onlyIfChanged = false): Promise<void> {
    let view: Block;
    try {
      const data = await loadHomeData(ctx);
      const muteUntil = isMuted(ctx.store.state) ? ctx.store.state.muteUntil : undefined;
      const print = homeFingerprint(data, muteUntil);
      if (onlyIfChanged && !flash && print === lastPrint) return;
      lastPrint = print;
      view = homeView(data, { flash, muteUntil, panelUrl: opts.panelUrl });
    } catch (err) {
      lastPrint = "";
      view = serverDownView(err, flash);
    }
    lastAt = Date.now();
    await ctx.web.publishView(ctx.userId, view);
  }

  const ctl: HomeCtl = {
    publish(flash) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      busy = busy.then(() => publishNow(flash)).catch((e) => ctx.log(`home publish failed: ${e?.message ?? e}`));
      return busy;
    },
    request() {
      if (timer) return;
      const wait = Math.max(0, lastAt + debounce - Date.now());
      timer = setTimeout(() => {
        timer = null;
        busy = busy.then(() => publishNow(undefined, true)).catch((e) => ctx.log(`home publish failed: ${e?.message ?? e}`));
      }, wait);
      timer.unref?.();
    },
  };
  return ctl;
}
