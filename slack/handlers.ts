/**
 * Envelope router: `/swarm` slash commands, button clicks (block_actions) and
 * modal submissions (view_submission).
 *
 * AUTHORIZATION: every slash command and interaction is checked against the one
 * configured user id first. Anyone else gets "not authorized" (commands) or is
 * dropped (interactions) — nothing is read or changed on their behalf.
 *
 * Everything that changes state goes through the swarm's local API, after a
 * Slack confirm dialog (buttons) or an explicit modal Submit (answers, reject
 * note, review post preview).
 */
import { site } from "./site.js";
import { ALL_VIEWS, ApiError, describeError, reviewPath, ServerDownError, type Views } from "./api.js";
import {
  answerModal,
  blockingOf,
  context,
  draftCard,
  helpBlocks,
  hhmm,
  infoModal,
  inboxBlocks,
  markActed,
  prsBlocks,
  rejectModal,
  reviewPostModal,
  reviewsBlocks,
  runReviewButton,
  section,
  selectedOf,
  statusBlocks,
  actions,
  button,
  linkButton,
  shortPr,
  type ActionValue,
  type PostEvent,
  type PostModalMeta,
  type SourceMeta,
} from "./blocks.js";
import type { BotCtx } from "./bot.js";
import { privateHomeView } from "./home.js";
import type { Envelope, HandlerResult } from "./socket.js";
import type { Block } from "./slackApi.js";
import type { MessageRef } from "./state.js";

const SLASH_FAST_MS = 1800;

export function createRouter(ctx: BotCtx) {
  return async function route(env: Envelope): Promise<HandlerResult | void> {
    if (env.type === "slash_commands") return onSlash(ctx, env.payload ?? {});
    if (env.type === "interactive") return onInteractive(ctx, env.payload ?? {});
    if (env.type === "events_api") return onEvent(ctx, env.payload ?? {});
    return {};
  };
}

// ---------------------------------------------------------------------------
// Events — app_home_opened; and, when the app's manifest has the optional
// message scopes (README.md "Message triggers"), the messages the allowed
// user writes: they are handed to the swarm's automation rules.
// ---------------------------------------------------------------------------

type TriggerResult = { rule: string; outcome: string; reason?: string; what: string };

/** What the rules a message matched did, in words. Empty when it matched none. */
export function triggerReply(results: TriggerResult[]): string {
  return results
    .map((r) =>
      r.outcome === "started"
        ? `:arrow_forward: Started ${r.what} (rule \`${r.rule}\`).`
        : r.outcome === "dry-run"
          ? `:test_tube: Dry run: would have started ${r.what} (rule \`${r.rule}\`).`
          : r.outcome === "asked"
            ? `:inbox_tray: ${r.what} waits for you in the Inbox (rule \`${r.rule}\` asks first).`
            : `:information_source: Did not start ${r.what} (rule \`${r.rule}\`): ${r.reason ?? r.outcome}.`,
    )
    .join("\n");
}

/** A message the allowed user wrote, in the DM with the bot or in a channel the bot is in. Anyone else's is not read. */
async function onMessage(ctx: BotCtx, ev: any): Promise<HandlerResult> {
  if (ev.subtype || ev.bot_id || typeof ev.text !== "string" || !ev.text.trim()) return {};
  if (ev.user !== ctx.userId) return {};
  const channel = ev.channel_type === "im" ? "dm" : String(ev.channel ?? "");
  return {
    after: async () => {
      const res = await ctx.api.post<{ results?: TriggerResult[] }>("/api/automation/slack", { user: ev.user, channel, text: ev.text });
      const text = triggerReply(res.results ?? []);
      // The bot only ever posts into the DM with its user.
      if (text) await ctx.dm(text, [section(text)]);
    },
  };
}

async function onEvent(ctx: BotCtx, p: any): Promise<HandlerResult> {
  const ev = p.event ?? {};
  if (ev.type === "message") return onMessage(ctx, ev);
  if (ev.type !== "app_home_opened" || ev.tab !== "home" || typeof ev.user !== "string") return {};
  if (ev.user !== ctx.userId) {
    ctx.log("app_home_opened by another user → private view");
    return { after: () => ctx.web.publishView(ev.user, privateHomeView()) };
  }
  return { after: async () => ctx.home?.publish() };
}

// ---------------------------------------------------------------------------
// /swarm
// ---------------------------------------------------------------------------

type Reply = { text: string; blocks?: Block[] };

const ephemeral = (r: Reply) => ({ response_type: "ephemeral", text: r.text, ...(r.blocks ? { blocks: r.blocks } : {}) });

async function onSlash(ctx: BotCtx, p: any): Promise<HandlerResult> {
  if (p.user_id !== ctx.userId) {
    ctx.log(`denied /swarm from another user`);
    return { ack: ephemeral({ text: `:no_entry: You're not authorized to use this ${site().name} bot.` }) };
  }
  const work = runCommand(ctx, String(p.text ?? "").trim()).catch((err): Reply => ({ text: `:warning: ${describeError(err)}` }));
  const quick = await Promise.race([work, new Promise<null>((r) => setTimeout(() => r(null), SLASH_FAST_MS))]);
  if (quick) return { ack: ephemeral(quick) };
  return {
    ack: ephemeral({ text: ":hourglass_flowing_sand: Working…" }),
    after: async () => {
      const r = await work;
      if (p.response_url) await ctx.web.respond(p.response_url, { ...ephemeral(r), replace_original: true });
    },
  };
}

export async function runCommand(ctx: BotCtx, text: string): Promise<Reply> {
  const [cmd = "help", ...rest] = text.split(/\s+/).filter(Boolean);
  const arg = rest.join(" ");
  switch (cmd.toLowerCase()) {
    case "help":
      return { text: `${site().name} commands`, blocks: helpBlocks(await viewsOrAll(ctx)) };
    case "status": {
      const [views, features, prs, reviews, runs, usage] = await Promise.all([
        ctx.api.views(),
        ctx.api.features(),
        ctx.api.prs(),
        ctx.api.reviews(),
        ctx.api.runs(),
        ctx.api.usageToday().catch(() => null),
      ]);
      return {
        text: `${site().name} status`,
        blocks: statusBlocks({
          views,
          features,
          prs: prs.snapshot.prs,
          reviews: { prs: reviews.snapshot.prs, drafts: reviews.drafts },
          running: runs.running,
          costUsd: usage?.total.costUsd,
          muteUntil: ctx.store.state.muteUntil,
        }),
      };
    }
    case "inbox":
      return { text: "Needs you", blocks: inboxBlocks(await ctx.api.features()) };
    case "prs":
      if (!(await ctx.api.views()).prs) return { text: moduleOff("Your pull requests") };
      return { text: "Your pull requests", blocks: prsBlocks((await ctx.api.prs()).snapshot.prs) };
    case "reviews": {
      if (!(await ctx.api.views()).reviews) return { text: moduleOff("Review requests") };
      const r = await ctx.api.reviews();
      return { text: "Review requests", blocks: reviewsBlocks(r.snapshot.prs, r.drafts, r.running?.reviews) };
    }
    case "review": {
      if (!(await ctx.api.views()).reviews) return { text: moduleOff("Review requests") };
      if (!arg) return { text: "Usage: `/swarm review <owner/repo#n | repo#n>`" };
      const r = await ctx.api.reviews();
      const pr = findPr(r.snapshot.prs, arg);
      if (!pr) return { text: `:mag: ${arg} isn't in your review requests. Try \`/swarm refresh\` first.` };
      return {
        text: `Review ${pr.id}`,
        blocks: [section(`*<${pr.url}|${pr.repo}#${pr.number}>* ${pr.title}`), actions("act", [runReviewButton(pr.id), linkButton("Open PR", pr.url)])],
      };
    }
    case "trigger": {
      const key = arg.toUpperCase();
      if (!site().isKey(key)) return { text: "Usage: `/swarm trigger <KEY>` (an issue key of your tracker, or LOCAL-<n>)" };
      const f = await ctx.api.feature(key);
      return {
        text: `Trigger ${key}`,
        blocks: [
          section(`*${key}* — ${f.title}\nstage \`${f.stage}\``),
          actions("act", [
            button("Run Next Step", { v: "trigger", key }, {
              style: "primary",
              confirm: { title: `Run ${key} now?`, text: `Runs the next step for *${key}* (stage \`${f.stage}\`) now. Human gates are never skipped.`, confirm: "Run" },
            }),
          ]),
        ],
      };
    }
    case "refresh": {
      const results = await Promise.allSettled([
        ctx.api.post("/api/pool/refresh"),
        ctx.api.post("/api/prs/refresh"),
        ctx.api.post("/api/reviews/refresh"),
      ]);
      const down = results.find((r) => r.status === "rejected" && r.reason instanceof ServerDownError);
      if (down) throw (down as PromiseRejectedResult).reason;
      const names = ["team backlog", "my pull requests", "review requests"];
      // Each of the three is an optional module of the server: one that is off answers 404 and is left out.
      const off = (r: PromiseSettledResult<unknown>) => r.status === "rejected" && r.reason instanceof ApiError && r.reason.status === 404;
      const shown = results.map((r, i) => ({ r, name: names[i] })).filter((x) => !off(x.r));
      if (!shown.length) return { text: ":information_source: Nothing to refresh: the team backlog, pull request and review request modules are switched off (Settings → Modules)." };
      return {
        text: `:arrows_counterclockwise: Refreshing ${shown
          .map(({ r, name }) => `${name}${r.status === "fulfilled" ? ((r.value as any)?.alreadyRunning ? " (already running)" : (r.value as any)?.launched === false && (r.value as any)?.reason ? ` (not started: ${(r.value as any).reason})` : "") : ` (failed: ${describeError(r.reason)})`}`)
          .join(", ")}.`,
      };
    }
    case "mute": {
      const s = ctx.store.state;
      const a = arg.toLowerCase();
      if (a === "off") {
        delete s.muteUntil;
        ctx.store.save();
        return { text: ":bell: DMs back on." };
      }
      const m = /^(\d+)\s*(m|h)?$/.exec(a || "1h");
      if (!m) return { text: "Usage: `/swarm mute [1h|4h|30m|off]`" };
      const ms = Number(m[1]) * (m[2] === "m" ? 60_000 : 3_600_000);
      if (ms <= 0 || ms > 7 * 86_400_000) return { text: "Mute for between 1 minute and 7 days." };
      s.muteUntil = new Date(Date.now() + ms).toISOString();
      ctx.store.save();
      return { text: `:zzz: DMs muted until ${hhmm(new Date(s.muteUntil))}. \`/swarm mute off\` to resume.` };
    }
    case "automation": {
      const a = arg.toLowerCase();
      if (a === "pause" || a === "resume") {
        await ctx.api.post("/api/automation/pause", { paused: a === "pause" });
        return { text: a === "pause" ? ":double_vertical_bar: Automation paused: nothing is started or decided automatically until `/swarm automation resume`. What you start yourself still runs." : ":arrow_forward: Automation resumed." };
      }
      const state = await ctx.api.automation();
      const on = state.rules.filter((r) => r.enabled && r.badge !== "manual" && r.badge !== "person" && !r.id.startsWith("stage:"));
      return {
        text: `${state.paused ? ":double_vertical_bar: Automation is *paused*." : ":arrow_forward: Automation is running."} ${on.length} rule${on.length === 1 ? "" : "s"} in effect${on.length ? `: ${on.map((r) => `\`${r.id}\` (${r.badge})`).join(", ")}` : ""}.\n\`/swarm automation pause\` · \`/swarm automation resume\``,
      };
    }
    default: {
      // Not a command of the bot: an automation rule may be waiting for exactly these words.
      const res = await ctx.api.post<{ results?: TriggerResult[] }>("/api/automation/slack", { user: ctx.userId, channel: "dm", text, command: true }).catch(() => ({ results: [] as TriggerResult[] }));
      const done = triggerReply(res.results ?? []);
      if (done) return { text: done };
      return { text: `Unknown command \`${cmd}\`.`, blocks: helpBlocks(await viewsOrAll(ctx)) };
    }
  }
}

/** What a command of an optional view answers while the server does not run that view. */
const moduleOff = (title: string): string => `:information_source: ${title}: this module is switched off (Settings → Modules).`;

/** The views the server runs; all of them when it cannot be asked (the help text is shown either way). */
async function viewsOrAll(ctx: BotCtx): Promise<Views> {
  return ctx.api.views().catch(() => ALL_VIEWS);
}

function findPr<T extends { id: string; repo: string; number: number }>(prs: T[], q: string): T | undefined {
  // A pasted PR address → "owner/repo#n" (engine/codehost.ts knows the host's URL shape).
  const parsed = /^https?:\/\//.test(q.trim()) ? site().codeHost.parsePrRef(q.trim()) : null;
  const s = parsed ? `${parsed.slug}#${parsed.number}` : q.trim();
  if (s.includes("/")) return prs.find((p) => p.id.toLowerCase() === s.toLowerCase());
  const m = /^([^#\s]+)#(\d+)$/.exec(s);
  return m ? prs.find((p) => p.repo.toLowerCase() === m[1].toLowerCase() && p.number === Number(m[2])) : undefined;
}

// ---------------------------------------------------------------------------
// Interactions
// ---------------------------------------------------------------------------

/** Where a click came from, so the result can be drawn onto it. */
interface Source {
  /** Clicked on the App Home tab (no message to update — re-publish Home instead). */
  home?: boolean;
  /** What the action was about, for the Home outcome line (e.g. "PROJ-92"). */
  subject?: string;
  ref?: MessageRef;
  ephemeral: boolean;
  responseUrl?: string;
  blocks?: Block[];
  blockId?: string;
}

function subjectOf(v: ActionValue | null): string | undefined {
  if (!v) return undefined;
  if (typeof v.key === "string") return v.key;
  if (typeof v.prId === "string") return shortPr(v.prId);
  return undefined;
}

function sourceOf(ctx: BotCtx, p: any, v: ActionValue | null): Source {
  const c = p.container ?? {};
  if (c.type === "view" && p.view?.type === "home") return { home: true, ephemeral: false, subject: subjectOf(v) };
  const ref = c.channel_id && c.message_ts ? { channel: c.channel_id, ts: c.message_ts } : undefined;
  const blocks = p.message?.blocks ?? (ref ? ctx.recall(ref) : undefined);
  if (ref && blocks) ctx.remember(ref, blocks);
  return { ref, ephemeral: !!c.is_ephemeral, responseUrl: p.response_url, blocks, blockId: p.actions?.[0]?.block_id };
}

/** Replace the clicked buttons with `line` (or add an error line, keeping buttons). */
async function drawResult(ctx: BotCtx, src: Source, line: string, isError = false): Promise<void> {
  if (src.home) {
    const about = src.subject ? ` · ${src.subject}` : "";
    await ctx.home?.publish(isError ? `:warning: ${line}${about}` : `${line}${about}`);
    return;
  }
  ctx.home?.request(); // a DM action may change what Home shows
  const base = src.blocks ?? (src.ref ? ctx.recall(src.ref) : undefined);
  if (!base) {
    // Nothing to redraw (e.g. an ephemeral list we never saw): just tell the user.
    if (src.responseUrl) await ctx.web.respond(src.responseUrl, { response_type: "ephemeral", replace_original: false, text: line });
    else if (src.ref) await ctx.web.postEphemeral(src.ref.channel, ctx.userId, line);
    return;
  }
  const blocks = isError
    ? [...base.filter((b) => b.block_id !== "err"), { ...context(`:warning: ${line}`), block_id: "err" }]
    : markActed(base, line, src.blockId);
  if (src.ephemeral || !src.ref) {
    if (src.responseUrl) await ctx.web.respond(src.responseUrl, { replace_original: true, text: line, blocks });
    return;
  }
  await ctx.web.update(src.ref.channel, src.ref.ts, line, blocks);
  ctx.remember(src.ref, blocks);
}

async function onInteractive(ctx: BotCtx, p: any): Promise<HandlerResult> {
  if (p.user?.id !== ctx.userId) {
    ctx.log(`dropped ${p.type ?? "interaction"} from another user`);
    return {};
  }
  if (p.type === "block_actions") {
    const a = p.actions?.[0];
    let value: ActionValue | null = null;
    try {
      value = a?.value ? JSON.parse(a.value) : null;
    } catch {
      value = null;
    }
    if (!value || value.v === "link") return {};
    const src = sourceOf(ctx, p, value);
    // Modals must open within 3s of the click (trigger_id); do them before acking returns.
    if (value.v === "answer_open" || value.v === "gate_reject_open" || value.v === "review_post_open") {
      return { after: () => openModal(ctx, value!, p.trigger_id, src) };
    }
    return { after: () => doAction(ctx, value!, src) };
  }
  if (p.type === "view_submission") return onSubmit(ctx, p);
  return {};
}

const by = () => `by you ${hhmm()}`;

async function doAction(ctx: BotCtx, v: ActionValue, src: Source): Promise<void> {
  try {
    switch (v.v) {
      case "gate_approve": {
        await ctx.api.post("/api/intents", { kind: "approve", key: v.key, gateId: v.gateId });
        return drawResult(ctx, src, `:white_check_mark: Approved ${by()}`);
      }
      case "retry":
        await ctx.api.post("/api/intents", { kind: "retry", key: v.key });
        return drawResult(ctx, src, `:repeat: Retry started ${by()}`);
      case "trigger":
        await ctx.api.post("/api/intents", { kind: "trigger", key: v.key });
        return drawResult(ctx, src, `:arrow_forward: Next step started ${by()}`);
      case "pr_action": {
        const r = await ctx.api.post<{ created?: boolean; launched?: boolean }>("/api/prs/actions", { prId: v.prId, kind: v.kind });
        const what = String(v.kind).replace(/-/g, " ");
        return drawResult(ctx, src, r.created === false ? `:hourglass: ${what} is already queued for ${shortPr(String(v.prId))}` : `:wrench: ${what} queued ${by()}`);
      }
      case "review_run": {
        const r = await ctx.api.post<{ alreadyRunning?: boolean }>(`${reviewPath(String(v.prId))}/review`);
        return drawResult(ctx, src, r.alreadyRunning ? ":hourglass: A review is already running" : `:mag: Review started ${by()} — I'll DM you the draft`);
      }
      case "home_refresh":
        return void (await ctx.home?.publish());
      case "pool_refresh":
      case "prs_refresh":
      case "reviews_refresh": {
        const path = { pool_refresh: "/api/pool/refresh", prs_refresh: "/api/prs/refresh", reviews_refresh: "/api/reviews/refresh" }[v.v];
        const what = { pool_refresh: "Tracker refresh", prs_refresh: "PR check", reviews_refresh: "Review check" }[v.v];
        let r: { launched?: boolean; alreadyRunning?: boolean; reason?: string };
        try {
          r = await ctx.api.post<{ launched?: boolean; alreadyRunning?: boolean; reason?: string }>(path);
        } catch (err) {
          // The route belongs to an optional module of the server.
          if (err instanceof ApiError && err.status === 404) return drawResult(ctx, src, `:information_source: ${what}: its module is switched off (Settings → Modules)`);
          throw err;
        }
        // Neither started nor already going: the server says why (a capability no connector provides, …).
        if (r.launched === false && !r.alreadyRunning && r.reason) return drawResult(ctx, src, `${what} was not started: ${r.reason}`, true);
        return drawResult(ctx, src, r.alreadyRunning ? `:hourglass: ${what} already running` : `:arrows_counterclockwise: ${what} started ${by()}`);
      }
      case "mute": {
        const minutes = Math.min(Math.max(Number(v.minutes) || 60, 1), 7 * 24 * 60);
        ctx.store.state.muteUntil = new Date(Date.now() + minutes * 60_000).toISOString();
        ctx.store.save();
        return drawResult(ctx, src, `:zzz: DMs muted until ${hhmm(new Date(ctx.store.state.muteUntil))}`);
      }
      case "unmute":
        delete ctx.store.state.muteUntil;
        ctx.store.save();
        return drawResult(ctx, src, ":bell: DMs back on");
      case "review_show": {
        const r = await ctx.api.reviews();
        const d = r.drafts.find((x) => x.prId === v.prId);
        if (!d) return drawResult(ctx, src, "No draft for this PR yet.", true);
        const card = draftCard(r.snapshot.prs.find((x) => x.id === d.prId), d);
        ctx.store.state.draftMessages[d.prId] = await ctx.dm(card.text, card.blocks);
        ctx.store.save();
        if (src.home) return drawResult(ctx, src, `:envelope: Draft sent to your ${site().name} DM`);
        return;
      }
      default:
        ctx.log(`unknown action ${v.v}`);
    }
  } catch (err) {
    await drawResult(ctx, src, describeError(err), true);
  }
}

async function openModal(ctx: BotCtx, v: ActionValue, triggerId: string, src: Source): Promise<void> {
  const meta = src.home
    ? { home: true, subject: src.subject }
    : { channel: src.ref?.channel, ts: src.ref?.ts, responseUrl: src.ephemeral ? src.responseUrl : undefined };
  try {
    if (v.v === "review_post_open") {
      const r = await ctx.api.reviews();
      const d = r.drafts.find((x) => x.prId === v.prId);
      const pr = r.snapshot.prs.find((x) => x.id === v.prId);
      if (!d) return drawResult(ctx, src, "No draft for this PR.", true);
      if (d.status !== "ready") return drawResult(ctx, src, `The draft is ${d.status}, not ready to post.`, true);
      if (d.stale) return drawResult(ctx, src, "The PR has new commits since the review — re-run it before posting.", true);
      const event = v.event as PostEvent;
      if (event === "APPROVE" && blockingOf(d).length) {
        return drawResult(ctx, src, "Can't approve while a blocker/major finding is selected — deselect it in the web UI.", true);
      }
      const [owner, rest] = d.prId.split("/");
      const ref = pr ?? { repo: rest.split("#")[0], number: Number(rest.split("#")[1]), owner };
      const m: PostModalMeta = { prId: d.prId, event, headSha: d.headSha, findingIds: selectedOf(d).map((f) => f.id), ...meta };
      await ctx.web.openView(triggerId, reviewPostModal(ref, d, m));
      return;
    }
    const f = await ctx.api.feature(String(v.key));
    if (v.v === "answer_open") {
      const view = answerModal(f, { key: f.key, ...meta });
      if (!view) return drawResult(ctx, src, "All questions are already answered.");
      await ctx.web.openView(triggerId, view);
      return;
    }
    if (v.v === "gate_reject_open") {
      await ctx.web.openView(triggerId, rejectModal(f, { key: f.key, gateId: String(v.gateId), ...meta }));
    }
  } catch (err) {
    await drawResult(ctx, src, describeError(err), true);
  }
}

function sourceFromMeta(ctx: BotCtx, m: { channel?: string; ts?: string; responseUrl?: string; home?: boolean; subject?: string }): Source {
  if (m.home) return { home: true, ephemeral: false, subject: m.subject };
  const ref = m.channel && m.ts ? { channel: m.channel, ts: m.ts } : undefined;
  return { ref, ephemeral: !!m.responseUrl, responseUrl: m.responseUrl, blocks: ref ? ctx.recall(ref) : undefined };
}

async function onSubmit(ctx: BotCtx, p: any): Promise<HandlerResult> {
  const view = p.view ?? {};
  let meta: any = {};
  try {
    meta = JSON.parse(view.private_metadata || "{}");
  } catch {
    return {};
  }
  const values = view.state?.values ?? {};
  const src = sourceFromMeta(ctx, meta);

  if (view.callback_id === "answer") {
    const answers = Object.entries(values)
      .filter(([blockId]) => blockId.startsWith("q:"))
      .map(([blockId, v]: [string, any]) => ({ questionId: blockId.slice(2), answer: String((Object.values(v ?? {})[0] as any)?.value ?? "").trim() }))
      .filter((a) => a.answer);
    if (!answers.length) {
      const first = Object.keys(values).find((k) => k.startsWith("q:"));
      return { ack: { response_action: "errors", errors: first ? { [first]: "Answer at least one question." } : {} } };
    }
    return {
      ack: {},
      after: async () => {
        const failed: string[] = [];
        for (const a of answers) {
          try {
            await ctx.api.post("/api/intents", { kind: "answer", key: (meta as SourceMeta).key, ...a });
          } catch (err) {
            failed.push(`${a.questionId}: ${describeError(err)}`);
          }
        }
        if (failed.length) await drawResult(ctx, src, `Some answers failed — ${failed.join("; ")}`, true);
        else await drawResult(ctx, src, `:speech_balloon: Answered ${answers.length} question${answers.length === 1 ? "" : "s"} ${by()}`);
      },
    };
  }

  if (view.callback_id === "gate_reject") {
    const note = String(values.note?.note?.value ?? "").trim() || undefined;
    return {
      ack: {},
      after: async () => {
        try {
          await ctx.api.post("/api/intents", { kind: "reject", key: meta.key, gateId: meta.gateId, note });
          await drawResult(ctx, src, `:x: Rejected ${by()}${note ? ` — “${note.slice(0, 120)}”` : ""}`);
        } catch (err) {
          await drawResult(ctx, src, describeError(err), true);
        }
      },
    };
  }

  if (view.callback_id === "review_post") {
    const m = meta as PostModalMeta;
    // Re-check that the draft is still exactly what the preview showed.
    let problem: string | null = null;
    try {
      const r = await ctx.api.reviews();
      const d = r.drafts.find((x) => x.prId === m.prId);
      const sel = d ? selectedOf(d).map((f) => f.id) : [];
      if (!d || d.status !== "ready") problem = `The draft is ${d?.status ?? "gone"} now.`;
      else if (d.stale || d.headSha !== m.headSha) problem = "The PR has new commits since this preview — re-run the review.";
      else if (sel.join() !== m.findingIds.join()) problem = "The selected findings changed since this preview — open it again.";
    } catch (err) {
      problem = describeError(err);
    }
    if (problem) {
      // Nothing is posted; swap the preview for the reason (and note it on the message).
      return { ack: { response_action: "update", view: infoModal("Not posted", `:warning: ${problem}`) }, after: () => drawResult(ctx, src, `Not posted — ${problem}`, true) };
    }
    return {
      ack: {},
      after: async () => {
        try {
          await ctx.api.post(`${reviewPath(m.prId)}/post`, { event: m.event });
          const label = { APPROVE: "Approve", COMMENT: "Comments", REQUEST_CHANGES: "Request Changes" }[m.event];
          if (src.ref) {
            ctx.store.state.draftMessages[m.prId] = src.ref;
            ctx.store.save();
          }
          await drawResult(ctx, src, `:outbox_tray: Posting ${label} ${by()} — I'll update this when it's on the code host`);
        } catch (err) {
          await drawResult(ctx, src, err instanceof ApiError ? err.message : describeError(err), true);
        }
      },
    };
  }
  return {};
}
