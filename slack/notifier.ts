/**
 * DM notifier: polls the swarm's local API (read-only GETs) and DMs the user
 * about things that are NEW since the last poll:
 *   - PR alerts (ready to merge, checks failed, conflicts, changes requested, auto-update paused)
 *   - features entering a needs-you state (questions, approval, sign-off, failed, blocked)
 *   - every finished test round (pass / partial / fail / blocked, and where it went next)
 *   - review requests from you personally (team-only ones → one digest per 2h)
 *   - review drafts that became ready, and the result once a draft is posted
 *
 * The first pass seeds `.swarm/slack/state.json` silently (no flood on first
 * run). While muted, state still advances (nothing piles up) except the team
 * digest, which waits.
 */
import { site } from "./site.js";
import { ServerDownError } from "./api.js";
import { draftCard, featureNotice, needSignature, testRoundNotice, testRoundSignature, postedCard, prNotice, reviewRequestNotice, runReviewButton, section, actions, teamDigest, linkButton } from "./blocks.js";
import type { BotCtx } from "./bot.js";
import { isMuted } from "./state.js";
import type { ReviewDraft } from "../engine/reviews.js";

export const POLL_MS = 20_000;
export const DIGEST_EVERY_MS = 2 * 60 * 60 * 1000;
/** Kinds the user asked to hear about (auto-update itself is informational). */
const PR_KINDS = new Set(["ready-to-merge", "checks-failed", "conflicts", "changes-requested", "auto-update-paused"]);

function draftSig(d: ReviewDraft): string {
  return `${d.status}|${d.reviewedAt}|${d.stale ? 1 : 0}|${d.error ?? ""}`;
}

export function createNotifier(ctx: BotCtx, opts: { digestTeam?: string } = {}) {
  let serverDown = false;
  let running = false;

  async function send(text: string, blocks: any[]) {
    return ctx.dm(text, blocks);
  }

  async function tick(): Promise<{ sent: number; seeded?: boolean; down?: boolean }> {
    if (running) return { sent: 0 };
    running = true;
    let sent = 0;
    try {
      const [features, prs, reviews] = await Promise.all([ctx.api.features(), ctx.api.prs(), ctx.api.reviews()]);
      if (serverDown) ctx.log("the swarm server is back");
      serverDown = false;
      const s = ctx.store.state;
      const now = Date.now();

      if (!s.seededAt) {
        s.prNotifications = prs.notifications.map((n) => n.id);
        for (const f of features) s.features[f.key] = needSignature(f);
        for (const f of features) s.testRounds[f.key] = testRoundSignature(f);
        for (const r of reviews.snapshot.prs) s.reviewRequests[r.id] = true;
        for (const d of reviews.drafts) s.drafts[d.prId] = { sig: draftSig(d), reviewedAt: d.reviewedAt };
        s.seededAt = new Date().toISOString();
        s.lastDigestAt = s.seededAt;
        ctx.store.save();
        ctx.log(`seeded: ${s.prNotifications.length} PR alerts, ${features.length} features, ${reviews.snapshot.prs.length} review requests (nothing sent)`);
        return { sent: 0, seeded: true };
      }
      const muted = isMuted(s, now);

      // --- PR alerts (oldest first) ------------------------------------------
      const seen = new Set(s.prNotifications);
      for (const n of [...prs.notifications].reverse()) {
        if (seen.has(n.id)) continue;
        s.prNotifications.push(n.id);
        if (muted || !PR_KINDS.has(n.kind)) continue;
        const m = prNotice(n, prs.snapshot.prs.find((p) => p.id === n.prId));
        await send(m.text, m.blocks);
        sent++;
      }

      // --- Features needing you -------------------------------------------------
      const keys = new Set<string>();
      for (const f of features) {
        keys.add(f.key);
        const sig = needSignature(f);
        const prev = s.features[f.key] ?? "";
        s.features[f.key] = sig;
        if (!sig || sig === prev || muted) continue;
        const m = featureNotice(f);
        if (m) {
          await send(m.text, m.blocks);
          sent++;
        }
      }
      for (const k of Object.keys(s.features)) if (!keys.has(k)) delete s.features[k];

      // --- Finished test rounds ---------------------------------------------------
      for (const f of features) {
        const sig = testRoundSignature(f);
        const prev = s.testRounds[f.key];
        s.testRounds[f.key] = sig;
        // undefined = first sight of this feature since the bot started tracking rounds: seed silently.
        if (!sig || sig === prev || prev === undefined || muted) continue;
        const m = testRoundNotice(f);
        if (m) {
          await send(m.text, m.blocks);
          sent++;
        }
      }
      for (const k of Object.keys(s.testRounds)) if (!keys.has(k)) delete s.testRounds[k];

      // --- Review requests --------------------------------------------------
      const reqIds = new Set(reviews.snapshot.prs.map((r) => r.id));
      for (const r of reviews.snapshot.prs) {
        if (s.reviewRequests[r.id]) continue;
        s.reviewRequests[r.id] = true;
        if (r.requestedFrom.includes("me")) {
          if (muted) continue;
          const m = reviewRequestNotice(r);
          await send(m.text, m.blocks);
          sent++;
        } else if (r.requestedFrom.includes("team") && !s.teamPending.includes(r.id)) {
          s.teamPending.push(r.id);
        }
      }
      for (const id of Object.keys(s.reviewRequests)) if (!reqIds.has(id)) delete s.reviewRequests[id];
      s.teamPending = s.teamPending.filter((id) => reqIds.has(id));
      const lastDigest = s.lastDigestAt ? Date.parse(s.lastDigestAt) : 0;
      if (s.teamPending.length && !muted && now - lastDigest >= DIGEST_EVERY_MS) {
        const list = reviews.snapshot.prs.filter((r) => s.teamPending.includes(r.id));
        const m = teamDigest(list, list[0]?.team ?? opts.digestTeam ?? "team");
        await send(m.text, m.blocks);
        sent++;
        s.teamPending = [];
        s.lastDigestAt = new Date(now).toISOString();
      }

      // --- Drafts -----------------------------------------------------------
      for (const d of reviews.drafts) {
        const prev = s.drafts[d.prId];
        const sig = draftSig(d);
        s.drafts[d.prId] = { sig, reviewedAt: d.reviewedAt };
        if (prev?.sig === sig) continue;
        const pr = reviews.snapshot.prs.find((r) => r.id === d.prId);
        const ref = s.draftMessages[d.prId];
        const freshReview = !prev || prev.reviewedAt !== d.reviewedAt;
        try {
          if (d.status === "ready" && freshReview && !d.stale) {
            if (muted) continue;
            const m = draftCard(pr, d);
            s.draftMessages[d.prId] = await send(m.text, m.blocks);
            sent++;
          } else if (ref && (d.status === "ready" || d.status === "posted")) {
            const m = d.status === "posted" ? postedCard(pr, d) : draftCard(pr, d);
            await ctx.web.update(ref.channel, ref.ts, m.text, m.blocks);
            ctx.remember(ref, m.blocks);
          } else if (d.status === "failed" && prev?.sig && !muted) {
            const url = pr?.url ?? site().codeHost.parsePrRef(d.prId)?.url ?? "";
            await send(`Review failed for ${d.prId}`, [
              section(`:x: *Review failed* for <${url}|${d.prId}>\n${d.error ?? ""}`),
              actions("act", [runReviewButton(d.prId, "Re-Run Review"), linkButton("Open PR", url)]),
            ]);
            sent++;
          }
        } catch (err: any) {
          ctx.log(`draft notice for ${d.prId} failed: ${err?.message ?? err}`);
        }
      }
      for (const id of Object.keys(s.drafts)) if (!reviews.drafts.some((d) => d.prId === id)) delete s.drafts[id];
      ctx.store.save();
      ctx.home?.request(); // re-publishes only if what Home shows changed (≤ 1 / 30s)
      return { sent };
    } catch (err: any) {
      if (err instanceof ServerDownError) {
        if (!serverDown) ctx.log("the swarm server is not running — notifications paused until it's back");
        serverDown = true;
        return { sent, down: true };
      }
      ctx.log(`poll failed: ${err?.message ?? err}`);
      return { sent };
    } finally {
      running = false;
    }
  }

  return { tick };
}
