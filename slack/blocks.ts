/**
 * Block Kit builders — functions from the swarm's API data to Slack JSON. Pure
 * apart from `site()`: the product name, tracker and code host of the config.
 * No I/O here, so `selftest.ts` can render them against real local data.
 *
 * Every button that changes state or posts to the code host or the tracker carries a Block
 * Kit `confirm` dialog. Posting a review goes one step further: the button
 * opens a modal that previews EXACTLY what will be posted (the same wording as
 * the web UI's PostConfirm), and only its Submit posts.
 *
 * Slack limits respected here: section text 3000, header 150, button text 75,
 * button value 2000, confirm title 100 / text 300 / buttons 30, 50 blocks per
 * message, 100 per modal, modal title/submit 24.
 */
import { site } from "./site.js";
import type { Feature, Gate } from "../engine/state.js";
import { isSignoff, stageAgent, stageLabel, stageOf } from "../engine/lifecycle.js";
import type { PrNotification, PullRequest } from "../engine/prs.js";
import type { ReviewDraft, ReviewFinding, ReviewRequest } from "../engine/reviews.js";
import { ALL_VIEWS, type Views } from "./api.js";
import type { Block } from "./slackApi.js";

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function clip(s: string | undefined, max: number): string {
  const t = (s ?? "").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function oneLine(s: string | undefined, max = 200): string {
  return clip((s ?? "").replace(/\s+/g, " "), max);
}

const plain = (text: string, max = 75) => ({ type: "plain_text", text: clip(text, max) || " ", emoji: true });

export const section = (text: string, accessory?: Block): Block => ({
  type: "section",
  text: { type: "mrkdwn", text: clip(text, 3000) || " " },
  ...(accessory ? { accessory } : {}),
});
export const header = (text: string): Block => ({ type: "header", text: plain(text, 150) });
export const context = (...texts: string[]): Block => ({
  type: "context",
  elements: texts.filter(Boolean).slice(0, 10).map((t) => ({ type: "mrkdwn", text: clip(t, 3000) })),
});
export const divider = (): Block => ({ type: "divider" });
export const actions = (blockId: string, elements: Block[]): Block => ({
  type: "actions",
  block_id: blockId,
  elements: elements.slice(0, 25),
});

export interface ConfirmSpec {
  title: string;
  text: string;
  confirm: string;
  danger?: boolean;
}

export function confirmObj(c: ConfirmSpec): Block {
  return {
    title: plain(c.title, 100),
    text: { type: "mrkdwn", text: clip(c.text, 300) },
    confirm: plain(c.confirm, 30),
    deny: plain("Cancel", 30),
    ...(c.danger ? { style: "danger" } : {}),
  };
}

/** Action payload carried in a button's value. `v` = verb the router dispatches on. */
export type ActionValue = { v: string } & Record<string, unknown>;

export function button(
  text: string,
  value: ActionValue,
  opts: { style?: "primary" | "danger"; confirm?: ConfirmSpec } = {},
): Block {
  const v = JSON.stringify(value);
  if (v.length > 2000) throw new Error(`button value too long for ${value.v}`);
  return {
    type: "button",
    text: plain(text),
    action_id: `${value.v}:${Math.abs(hash(v)).toString(36)}`,
    value: v,
    ...(opts.style ? { style: opts.style } : {}),
    ...(opts.confirm ? { confirm: confirmObj(opts.confirm) } : {}),
  };
}

export function linkButton(text: string, url: string): Block {
  return { type: "button", text: plain(text), action_id: `link:${Math.abs(hash(url)).toString(36)}`, url, value: '{"v":"link"}' };
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}

export function hhmm(d = new Date()): string {
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

/** Replace the actions block `blockId` (or all actions blocks) with a result line. */
export function markActed(blocks: Block[] | undefined, line: string, blockId?: string): Block[] {
  const src = blocks ?? [];
  const out: Block[] = [];
  let replaced = false;
  for (const b of src) {
    if (b.type === "actions" && (!blockId || b.block_id === blockId)) {
      if (!replaced) out.push(context(line));
      replaced = true;
      continue;
    }
    out.push(b);
  }
  if (!replaced) out.push(context(line));
  return out;
}

/** Keep the message (and its buttons) but add/replace an error line under them. */
export function withError(blocks: Block[] | undefined, line: string): Block[] {
  const out = (blocks ?? []).filter((b) => b.block_id !== "err");
  out.push({ ...context(`:warning: ${line}`), block_id: "err" });
  return out;
}

// ---------------------------------------------------------------------------
// Features — what needs the human (mirrors ui/client/src/attention.ts)
// ---------------------------------------------------------------------------

export type NeedKind = "failed" | "blocked" | "questions" | "approval" | "signoff";

export interface Need {
  kind: NeedKind;
  reason: string;
  preview?: string;
  gate?: Gate;
}

export function pendingGate(f: Feature): Gate | undefined {
  return f.gates.find((g) => g.status === "pending");
}

export function classifyNeed(f: Feature): Need | null {
  if (f.stage === "done" || (f.stage as string) === "canceled" || f.stage === "candidate" || f.stage === "backlog") return null;
  const open = f.questions.filter((q) => !q.answer);
  const gate = pendingGate(f);
  if (f.stage === "failed") return { kind: "failed", reason: "Failed — Retry or Fix", preview: f.error };
  if (f.stage === "blocked") return { kind: "blocked", reason: "Blocked", preview: f.error ?? f.history[f.history.length - 1]?.note };
  const lc = site().lifecycle;
  const def = stageOf(lc, f.stage);
  if (def?.kind === "question" || open.length > 0) {
    const n = open.length || 1;
    return { kind: "questions", reason: `${n} Question${n === 1 ? "" : "s"} To Answer`, preview: open[0]?.text };
  }
  if (isSignoff(def))
    return { kind: "signoff", reason: `${stageLabel(lc, f.stage)} — Validate & Sign Off`, preview: f.testRuns[f.testRuns.length - 1]?.summary, gate };
  if (def?.kind === "gate" || gate) {
    // Where an approval leads: what the pending gate says, else what the stage says.
    const to = gate?.stage ?? def?.next;
    return { kind: "approval", reason: `${def?.kind === "gate" ? stageLabel(lc, f.stage) : "Approval Needed"}${to ? ` — Approve To Move On To ${stageLabel(lc, to)}` : ""}`, preview: f.analysis?.replace(/^#+\s*/gm, ""), gate };
  }
  return null;
}

/** Stable signature: changes when something NEW needs the human. */
export function needSignature(f: Feature): string {
  const n = classifyNeed(f);
  if (!n) return "";
  const open = f.questions.filter((q) => !q.answer).map((q) => q.id).join(",");
  return `${n.kind}|${f.stage}|${n.gate?.id ?? ""}|${open}`;
}

const NEED_ICON: Record<NeedKind, string> = { failed: ":x:", blocked: ":no_entry:", questions: ":question:", approval: ":white_check_mark:", signoff: ":dart:" };

function featureTitle(f: Feature): string {
  const t = esc(f.title);
  return f.issueUrl ? `*<${f.issueUrl}|${esc(f.key)}>* — ${t}` : `*${esc(f.key)}* — ${t}`;
}

/** Buttons for a feature's needs-you state. */
export function featureButtons(f: Feature, need: Need): Block[] {
  const key = f.key;
  const g = need.gate;
  switch (need.kind) {
    case "questions":
      return [button("Answer", { v: "answer_open", key }, { style: "primary" })];
    case "approval":
      if (!g) return [];
      return [
        button("Approve", { v: "gate_approve", key, gateId: g.id }, {
          style: "primary",
          confirm: {
            title: `Approve ${key}?`,
            text: `Approves the gate for *${esc(key)}*: it moves on to ${esc(stageLabel(site().lifecycle, g.stage))} (\`${g.stage}\`).`,
            confirm: "Approve",
          },
        }),
        button("Reject", { v: "gate_reject_open", key, gateId: g.id }, { style: "danger" }),
      ];
    case "signoff":
      if (!g) return [];
      return [
        button("Sign Off", { v: "gate_approve", key, gateId: g.id }, {
          style: "primary",
          confirm: {
            title: `Sign off ${key}?`,
            text: `You validated the change. Signs off *${esc(key)}*: it moves on to ${esc(stageLabel(site().lifecycle, g.stage))} (\`${g.stage}\`).`,
            confirm: "Sign Off",
          },
        }),
        button("Reject", { v: "gate_reject_open", key, gateId: g.id }, { style: "danger" }),
      ];
    case "failed":
    case "blocked":
      return [
        button("Retry", { v: "retry", key }, {
          style: "primary",
          confirm: { title: `Retry ${key}?`, text: `Re-runs the step *${esc(key)}* was on before it ${need.kind === "blocked" ? "was blocked" : "failed"}.`, confirm: "Retry" },
        }),
      ];
    default:
      return [];
  }
}

export function featureNotice(f: Feature): { text: string; blocks: Block[] } | null {
  const need = classifyNeed(f);
  if (!need) return null;
  const blocks: Block[] = [section(`${NEED_ICON[need.kind]} *${need.reason}*\n${featureTitle(f)}`)];
  const open = f.questions.filter((q) => !q.answer);
  if (need.kind === "questions" && open.length) {
    blocks.push(section(open.slice(0, 3).map((q, i) => `*${i + 1}.* ${esc(oneLine(q.text, 600))}`).join("\n") + (open.length > 3 ? `\n_…and ${open.length - 3} more_` : "")));
  } else if (need.preview) {
    blocks.push(section(`>${esc(clip(need.preview.replace(/\n{2,}/g, "\n"), 400)).replace(/\n/g, "\n>")}`));
  }
  blocks.push(context(`stage \`${f.stage}\`${f.repos.length ? ` · repos ${f.repos.join(", ")}` : ""}`));
  const btns = featureButtons(f, need);
  if (f.issueUrl) btns.push(linkButton(`Open In ${trackerName()}`, f.issueUrl));
  if (btns.length) blocks.push(actions("act", btns));
  return { text: `${f.key}: ${need.reason}`, blocks };
}

// ---------------------------------------------------------------------------
// Test rounds
// ---------------------------------------------------------------------------

/** "<round>|<result>" of the latest finished round, "" when none has finished. */
export function testRoundSignature(f: Feature): string {
  const it = f.testReport?.iterations.at(-1);
  return it && it.result !== "running" ? `${it.n}|${it.result}` : "";
}

const ROUND_ICON: Record<string, string> = { pass: ":white_check_mark:", partial: ":large_yellow_circle:", fail: ":x:", blocked: ":no_entry:" };
/** What a finished round did with the work item, in words: from the round's result and the stage it went to. */
function roundNext(result: string, nextStage: string): string {
  if (nextStage === "blocked") return "needs you";
  const lc = site().lifecycle;
  const agent = stageAgent(lc, nextStage);
  const to = `${stageLabel(lc, nextStage)}${agent ? ` (${agent})` : ""}`;
  return result === "fail" ? `bug report sent back to ${to}; tests re-run after the fix` : `handed on to ${to}`;
}

export function testRoundNotice(f: Feature): { text: string; blocks: Block[] } | null {
  const it = f.testReport?.iterations.at(-1);
  if (!it || it.result === "running") return null;
  const tally = (["pass", "fail", "blocked", "skipped"] as const)
    .map((st) => [st, it.cases.filter((c) => c.status === st).length] as const)
    .filter(([, n]) => n > 0)
    .map(([st, n]) => `${n} ${st}`)
    .join(" · ");
  const failing = it.cases.filter((c) => c.status === "fail").slice(0, 4);
  const blocks: Block[] = [
    section(`${ROUND_ICON[it.result] ?? ""} *Test round ${it.n}: ${it.result}*\n${featureTitle(f)}`),
    section(
      [tally, it.summary ? esc(clip(it.summary, 500)) : "", ...failing.map((c) => `• :x: \`${esc(c.layer)}\` ${esc(oneLine(c.name, 150))}`)]
        .filter(Boolean)
        .join("\n"),
    ),
    context(it.nextStage ? `→ \`${it.nextStage}\` · ${roundNext(it.result, it.nextStage)}` : `stage \`${f.stage}\``),
  ];
  if (f.issueUrl) blocks.push(actions("act", [linkButton(`Open In ${trackerName()}`, f.issueUrl)]));
  return { text: `${f.key}: test round ${it.n} ${it.result}`, blocks };
}

// ---------------------------------------------------------------------------
// PRs
// ---------------------------------------------------------------------------

/** The tracker's name with a capital, for button labels. */
const trackerName = (): string => {
  const t = site().tracker;
  return t ? t[0].toUpperCase() + t.slice(1) : "Tracker";
};

export function shortPr(prId: string): string {
  return site().codeHost.shortPrId(prId);
}

const PR_KIND_META: Record<string, { icon: string }> = {
  "ready-to-merge": { icon: ":white_check_mark:" },
  "checks-failed": { icon: ":x:" },
  conflicts: { icon: ":warning:" },
  "changes-requested": { icon: ":raised_hand:" },
  "auto-update": { icon: ":arrows_counterclockwise:" },
  "auto-update-paused": { icon: ":double_vertical_bar:" },
};

const PR_ACTION_TEXT: Record<string, { label: string; text: string }> = {
  "fix-checks": { label: "Fix Checks", text: "The pr-doctor agent reads the failing CI, reproduces it locally, fixes it and pushes to the PR branch." },
  "update-branch": { label: "Update Branch", text: "Merges the base branch into the PR branch on the code host (no local rebase)." },
  rebase: { label: "Rebase", text: "Rebases the PR branch onto its base locally, resolves conflicts, re-verifies and force-pushes with --force-with-lease." },
  "address-review": { label: "Address Review", text: "The pr-doctor agent fixes the unresolved review threads and pushes to the PR branch." },
};

export function prActionButton(prId: string, kind: keyof typeof PR_ACTION_TEXT, primary = false): Block {
  const meta = PR_ACTION_TEXT[kind];
  return button(meta.label, { v: "pr_action", prId, kind }, {
    style: primary ? "primary" : undefined,
    confirm: { title: `${meta.label} ${shortPr(prId)}?`, text: meta.text, confirm: meta.label },
  });
}

/** Relevant doctor actions for a PR in its current state. */
export function prButtonsFor(pr: Pick<PullRequest, "id" | "checks" | "mergeState" | "review" | "fromFork">): Block[] {
  const out: Block[] = [];
  if (pr.checks.state === "failure" && !pr.fromFork) out.push(prActionButton(pr.id, "fix-checks", true));
  if (pr.mergeState === "conflicting" && !pr.fromFork) out.push(prActionButton(pr.id, "rebase"));
  if (pr.mergeState === "behind") out.push(prActionButton(pr.id, "update-branch"));
  if (pr.review.decision === "changes_requested" && !pr.fromFork) out.push(prActionButton(pr.id, "address-review"));
  return out;
}

export function prNotice(n: PrNotification, pr?: PullRequest): { text: string; blocks: Block[] } {
  const icon = PR_KIND_META[n.kind]?.icon ?? ":bell:";
  const blocks: Block[] = [section(`${icon} *<${n.url}|${esc(n.title)}>*\n${esc(oneLine(n.body, 600))}`)];
  const btns: Block[] = [];
  if (n.kind === "checks-failed") btns.push(prActionButton(n.prId, "fix-checks", true));
  if (n.kind === "conflicts") btns.push(prActionButton(n.prId, "rebase", true));
  if (n.kind === "changes-requested") btns.push(prActionButton(n.prId, "address-review", true));
  if (n.kind === "auto-update-paused") btns.push(prActionButton(n.prId, "update-branch", true), prActionButton(n.prId, "rebase"));
  if (pr?.fromFork) btns.splice(0, btns.length, ...btns.filter((b) => (b as any).text.text === "Update Branch"));
  btns.push(linkButton("Open PR", n.url));
  blocks.push(actions("act", btns));
  return { text: n.title, blocks };
}

export function prLine(pr: PullRequest): string {
  const ci = { success: ":large_green_circle:", failure: ":red_circle:", pending: ":large_yellow_circle:", none: ":white_circle:" }[pr.checks.state];
  const merge = pr.mergeState === "clean" ? "" : ` · ${pr.mergeState}`;
  const rev = pr.review.decision === "none" ? "" : ` · ${pr.review.decision.replace(/_/g, " ")}`;
  return `${ci} *<${pr.url}|${esc(shortPr(pr.id))}>* ${esc(oneLine(pr.title, 120))}${pr.draft ? " _(draft)_" : ""}\n${pr.checks.passed}/${pr.checks.total} checks${merge}${rev}`;
}

// ---------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------

const SEV_ICON: Record<string, string> = { blocker: ":red_circle:", major: ":large_orange_circle:", minor: ":large_yellow_circle:", nit: ":white_circle:" };
const EVENT_LABEL: Record<string, string> = { COMMENT: "Comment", REQUEST_CHANGES: "Request Changes", APPROVE: "Approve" };
const VERDICT_LABEL: Record<string, string> = { approve: "Approve", comment: "Comment", request_changes: "Request Changes" };
export type PostEvent = "COMMENT" | "REQUEST_CHANGES" | "APPROVE";

export function findingRef(f: ReviewFinding): string {
  if (!f.line) return f.path;
  return f.startLine && f.startLine !== f.line ? `${f.path}:${f.startLine}-${f.line}` : `${f.path}:${f.line}`;
}

function reqTitle(r: Pick<ReviewRequest, "url" | "repo" | "number" | "title">): string {
  return `*<${r.url}|${esc(`${r.repo}#${r.number}`)}>* ${esc(oneLine(r.title, 150))}`;
}

export function runReviewButton(prId: string, label = "Run Review"): Block {
  return button(label, { v: "review_run", prId }, {
    style: "primary",
    confirm: {
      title: `Review ${shortPr(prId)}?`,
      text: "Runs the AI reviewer on this PR. It only writes a *draft* — nothing is posted to the code host until you choose what to post.",
      confirm: "Run Review",
    },
  });
}

export function reviewRequestNotice(r: ReviewRequest): { text: string; blocks: Block[] } {
  const size = r.additions !== undefined ? ` · +${r.additions}/−${r.deletions ?? 0} in ${r.changedFiles ?? "?"} files` : "";
  return {
    text: `Review requested: ${r.repo}#${r.number}`,
    blocks: [
      section(`:eyes: *Review requested from you*\n${reqTitle(r)}`),
      context(`by ${esc(r.author)}${r.authorIsBot ? " (bot)" : ""}${size}${r.issueKey ? ` · ${r.issueKey}` : ""}`),
      actions("act", [runReviewButton(r.id), linkButton("Open PR", r.url)]),
    ],
  };
}

export function teamDigest(rs: ReviewRequest[], team: string): { text: string; blocks: Block[] } {
  const name = site().codeHost.teamLabel(team);
  const text = `${rs.length} new ${name} review request${rs.length === 1 ? "" : "s"}`;
  const lines = rs.slice(0, 15).map((r) => `• ${reqTitle(r)} — ${esc(r.author)}`);
  return {
    text,
    blocks: [
      section(`:inbox_tray: *${text}*\n${lines.join("\n")}${rs.length > 15 ? `\n_…and ${rs.length - 15} more_` : ""}`),
      context("Run `/swarm reviews` to pick one to review."),
    ],
  };
}

export function selectedOf(d: ReviewDraft): ReviewFinding[] {
  return d.findings.filter((f) => f.selected);
}

export function blockingOf(d: ReviewDraft): ReviewFinding[] {
  return selectedOf(d).filter((f) => f.severity === "blocker" || f.severity === "major");
}

/** The post buttons the web UI would enable for this draft. */
export function postButtons(d: ReviewDraft): Block[] {
  const sel = selectedOf(d);
  const blocking = blockingOf(d);
  const minor = sel.length - blocking.length;
  const out: Block[] = [];
  if (blocking.length === 0) {
    out.push(button(minor > 0 ? `Approve With ${minor} Comment${minor === 1 ? "" : "s"}` : "Approve", { v: "review_post_open", prId: d.prId, event: "APPROVE" }, { style: "primary" }));
  }
  if (sel.length > 0) {
    out.push(button("Post Comments", { v: "review_post_open", prId: d.prId, event: "COMMENT" }));
    out.push(button("Request Changes", { v: "review_post_open", prId: d.prId, event: "REQUEST_CHANGES" }, { style: "danger" }));
  }
  return out;
}

export function draftCard(r: ReviewRequest | undefined, d: ReviewDraft): { text: string; blocks: Block[] } {
  const parsed = site().codeHost.parsePrRef(d.prId);
  const ref = r ?? ({ url: parsed?.url ?? "", repo: parsed?.repo ?? d.prId, number: parsed?.number ?? 0, title: "" } as ReviewRequest);
  const counts = ["blocker", "major", "minor", "nit"]
    .map((s) => [s, d.findings.filter((f) => f.severity === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${s}`)
    .join(" · ");
  const blocks: Block[] = [
    section(`:mag: *${d.status === "posted" ? "Review posted" : d.status === "ready" ? "Review ready" : "Review draft"} — ${VERDICT_LABEL[d.verdict]}*\n${reqTitle(ref)}`),
    section(esc(clip(d.summary, 1200))),
  ];
  if (d.findings.length) {
    const shown = d.findings.slice(0, 8);
    blocks.push(
      section(
        shown
          .map((f) => `${f.selected ? "" : "~"}${SEV_ICON[f.severity]} \`${esc(findingRef(f))}\` — ${esc(oneLine(f.title, 160))}${f.selected ? "" : "~ _(not selected)_"}`)
          .join("\n") + (d.findings.length > 8 ? `\n_…and ${d.findings.length - 8} more in the web UI_` : ""),
      ),
    );
  }
  blocks.push(context(`${counts || "no findings"}${d.lenses?.length ? ` · lenses: ${d.lenses.join(", ")}` : ""} · head \`${d.headSha.slice(0, 7)}\``));
  if (d.stale) {
    blocks.push(section(":warning: The PR has new commits since this review — re-run it before posting."));
    blocks.push(actions("act", [runReviewButton(d.prId, "Re-Run Review"), linkButton("Open PR", ref.url)]));
  } else if (d.status === "ready") {
    if (d.error) blocks.push(context(`:warning: ${esc(d.error)}`));
    blocks.push(context(":warning: Post buttons publish on the code host under *your* account. You'll see exactly what will be posted first."));
    blocks.push(actions("act", [...postButtons(d), linkButton("Open PR", ref.url)]));
  }
  return { text: `Review ready for ${ref.repo}#${ref.number}: ${VERDICT_LABEL[d.verdict]}`, blocks };
}

export function postedCard(r: ReviewRequest | undefined, d: ReviewDraft): { text: string; blocks: Block[] } {
  const card = draftCard(r, { ...d, status: "posted", stale: false });
  const p = d.posted;
  const line = p
    ? `:white_check_mark: Posted *${EVENT_LABEL[p.event] ?? p.event}* with ${p.commentCount} comment${p.commentCount === 1 ? "" : "s"} at ${hhmm(new Date(p.at))}${p.url ? ` · <${p.url}|view on the code host>` : ""}`
    : ":white_check_mark: Posted";
  return { text: card.text.replace("Review ready", "Review posted"), blocks: [...card.blocks.filter((b) => b.type !== "actions"), context(line)] };
}

/** The web UI's confirm question, verbatim. */
export function postQuestion(r: { repo: string; number: number }, event: PostEvent, n: number): string {
  const ref = `${r.repo}#${r.number}`;
  return event === "APPROVE"
    ? n > 0
      ? `Approve ${ref} with ${n} comment${n === 1 ? "" : "s"}?`
      : `Approve ${ref}?`
    : `Post ${n} comment${n === 1 ? "" : "s"} as ${EVENT_LABEL[event]} on ${ref}?`;
}

export interface PostModalMeta {
  prId: string;
  home?: boolean;
  subject?: string;
  event: PostEvent;
  headSha: string;
  findingIds: string[];
  channel?: string;
  ts?: string;
  responseUrl?: string;
}

/** Modal previewing EXACTLY what will be posted; Submit = post. */
export function reviewPostModal(r: { repo: string; number: number }, d: ReviewDraft, meta: PostModalMeta): Block {
  const sel = selectedOf(d);
  const blocks: Block[] = [
    section(`*${esc(postQuestion(r, meta.event, sel.length))}*`),
    context(":warning: This posts publicly on the code host under *your* account. Exactly this will be posted:"),
    section(`*${EVENT_LABEL[meta.event]}* — overall comment:\n${d.summary.trim() ? esc(clip(d.summary, 2800)) : "_(no overall comment)_"}`),
  ];
  for (const [i, f] of sel.slice(0, 40).entries()) {
    blocks.push(divider());
    blocks.push(section(`*${i + 1}.* ${SEV_ICON[f.severity]} \`${esc(findingRef(f))}\` — *${esc(oneLine(f.title, 200))}*\n${esc(clip(f.body, 2600))}`));
  }
  const submit = meta.event === "APPROVE" ? "Approve on the code host" : "Post on the code host";
  return {
    type: "modal",
    callback_id: "review_post",
    private_metadata: JSON.stringify(meta),
    title: plain(meta.event === "APPROVE" ? "Approve PR" : meta.event === "COMMENT" ? "Post Comments" : "Request Changes", 24),
    submit: plain(submit, 24),
    close: plain("Cancel", 24),
    blocks: blocks.slice(0, 100),
  };
}

/** A read-only modal (used to replace a preview that went out of date). */
export function infoModal(title: string, text: string): Block {
  return { type: "modal", title: plain(title, 24), close: plain("Close", 24), blocks: [section(text)] };
}

// ---------------------------------------------------------------------------
// Modals: answers, gate rejection
// ---------------------------------------------------------------------------

export interface SourceMeta {
  key: string;
  home?: boolean;
  subject?: string;
  gateId?: string;
  channel?: string;
  ts?: string;
  responseUrl?: string;
}

export function answerModal(f: Feature, meta: SourceMeta): Block | null {
  const open = f.questions.filter((q) => !q.answer).slice(0, 20);
  if (!open.length) return null;
  const blocks: Block[] = [section(featureTitle(f))];
  for (const q of open) {
    if (q.context) blocks.push(context(esc(clip(q.context, 2000))));
    blocks.push({
      type: "input",
      block_id: `q:${q.id}`,
      optional: true,
      label: plain(clip(q.text, 2000), 2000),
      element: { type: "plain_text_input", action_id: `answer:${q.id}`, multiline: true },
    });
  }
  return {
    type: "modal",
    callback_id: "answer",
    private_metadata: JSON.stringify(meta),
    title: plain(`Answer ${f.key}`, 24),
    submit: plain("Send Answers", 24),
    close: plain("Cancel", 24),
    blocks,
  };
}

export function rejectModal(f: Feature, meta: SourceMeta): Block {
  return {
    type: "modal",
    callback_id: "gate_reject",
    private_metadata: JSON.stringify(meta),
    title: plain(`Reject ${f.key}`, 24),
    submit: plain("Reject", 24),
    close: plain("Cancel", 24),
    blocks: [
      section(`${featureTitle(f)}\nRejecting sends it back with your note.`),
      {
        type: "input",
        block_id: "note",
        optional: true,
        label: plain("Note for the agents", 2000),
        element: { type: "plain_text_input", action_id: "note", multiline: true },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// /swarm replies
// ---------------------------------------------------------------------------

/** What `/swarm refresh` re-syncs under these views, in words; "" when none of them is on. */
export function refreshTargets(views: Views): string {
  const what = [views.backlog ? "the team backlog" : "", views.prs ? "your pull requests" : "", views.reviews ? "review requests" : ""].filter(Boolean);
  return what.length > 1 ? `${what.slice(0, -1).join(", ")} and ${what[what.length - 1]}` : what[0] ?? "";
}

/** The commands of `/swarm`. Those of an optional view the server does not run are not listed. */
export function helpBlocks(views: Views = ALL_VIEWS): Block[] {
  const shown = [views.prs ? "pull requests" : "", views.reviews ? "reviews" : ""].filter(Boolean);
  return [
    section(`*${esc(site().name)}* — \`/swarm <command>\``),
    section(
      [
        `\`status\` — what needs you, running agents, ${shown.length ? `${shown.join(", ")}, ` : ""}today's cost`,
        "`inbox` — needs-you list with buttons",
        views.prs ? "`prs` — your open pull requests" : "",
        views.reviews ? "`reviews` — pull requests waiting for your review" : "",
        views.reviews ? "`review <owner/repo#n | repo#n>` — run the reviewer on one pull request" : "",
        "`trigger <KEY>` — run a feature's next step now",
        refreshTargets(views) ? `\`refresh\` — re-sync ${refreshTargets(views)}` : "",
        "`mute [1h|4h|off]` — pause DMs",
        "`automation [pause|resume]` — what runs by itself; stop or resume all of it",
      ]
        .filter(Boolean)
        .join("\n"),
    ),
    context("Every button that changes something asks you to confirm first."),
  ];
}

export function inboxBlocks(features: Feature[], max = 12): Block[] {
  const items = features
    .map((f) => ({ f, need: classifyNeed(f) }))
    .filter((x): x is { f: Feature; need: Need } => !!x.need)
    .sort((a, b) => ORDER[a.need.kind] - ORDER[b.need.kind]);
  if (!items.length) return [section(":sparkles: Nothing needs you right now.")];
  const blocks: Block[] = [section(`*${items.length} thing${items.length === 1 ? "" : "s"} need${items.length === 1 ? "s" : ""} you*`)];
  for (const { f, need } of items.slice(0, max)) {
    blocks.push(divider());
    blocks.push(section(`${NEED_ICON[need.kind]} ${featureTitle(f)}\n_${need.reason}_${need.preview ? ` — ${esc(oneLine(need.preview, 160))}` : ""}`));
    const btns = featureButtons(f, need);
    if (btns.length) blocks.push(actions(`act:${f.key}`, btns));
  }
  if (items.length > max) blocks.push(context(`…and ${items.length - max} more in the web UI`));
  return blocks.slice(0, 50);
}

const ORDER: Record<NeedKind, number> = { failed: 0, blocked: 1, questions: 2, approval: 3, signoff: 4 };

export function prsBlocks(prs: PullRequest[], max = 12): Block[] {
  const open = prs.filter((p) => (p.state ?? "open") === "open");
  if (!open.length) return [section("You have no open PRs.")];
  const blocks: Block[] = [section(`*${open.length} open PR${open.length === 1 ? "" : "s"}*`)];
  for (const pr of open.slice(0, max)) {
    const btns = prButtonsFor(pr);
    blocks.push(section(prLine(pr)));
    if (btns.length) blocks.push(actions(`act:${pr.id}`, btns));
  }
  if (open.length > max) blocks.push(context(`…and ${open.length - max} more in the web UI`));
  return blocks.slice(0, 50);
}

export function reviewsBlocks(reqs: ReviewRequest[], drafts: ReviewDraft[], running: string[] = [], max = 12): Block[] {
  if (!reqs.length) return [section("No PRs are waiting for your review.")];
  const byId = new Map(drafts.map((d) => [d.prId, d]));
  const sorted = [...reqs].sort((a, b) => Number(b.requestedFrom.includes("me")) - Number(a.requestedFrom.includes("me")));
  const mine = reqs.filter((r) => r.requestedFrom.includes("me")).length;
  const blocks: Block[] = [section(`*${reqs.length} PR${reqs.length === 1 ? "" : "s"} waiting for review* (${mine} requested from you)`)];
  for (const r of sorted.slice(0, max)) {
    const d = byId.get(r.id);
    const who = r.requestedFrom.includes("me") ? ":bust_in_silhouette: you" : `:busts_in_silhouette: ${r.team?.split("/").pop() ?? "team"}`;
    let state = "";
    let btn: Block | null = runReviewButton(r.id);
    if (running.includes(r.id) || d?.status === "reviewing") {
      state = " · _reviewing…_";
      btn = null;
    } else if (d?.status === "posting") {
      state = " · _posting…_";
      btn = null;
    } else if (d?.status === "posted") {
      state = ` · posted ${d.posted?.event ?? ""}`;
      btn = runReviewButton(r.id, "Re-Run Review");
    } else if (d?.status === "ready") {
      state = d.stale ? " · draft stale" : ` · draft: ${VERDICT_LABEL[d.verdict]}`;
      btn = d.stale ? runReviewButton(r.id, "Re-Run Review") : button("Show Draft", { v: "review_show", prId: r.id });
    }
    blocks.push(section(`${reqTitle(r)}\n${who} · by ${esc(r.author)}${state}`, btn ?? undefined));
  }
  if (reqs.length > max) blocks.push(context(`…and ${reqs.length - max} more in the web UI`));
  return blocks.slice(0, 50);
}

export interface StatusInput {
  features: Feature[];
  prs: PullRequest[];
  reviews: { prs: ReviewRequest[]; drafts: ReviewDraft[] };
  running: Array<{ label?: string; agentName?: string; target?: { key?: string } }>;
  costUsd?: number;
  muteUntil?: string;
  /** The optional views the server runs; a line is shown only for one that is on. Unset = all. */
  views?: Views;
}

export function statusBlocks(s: StatusInput): Block[] {
  const views = s.views ?? ALL_VIEWS;
  const needs = s.features.map(classifyNeed).filter(Boolean) as Need[];
  const byKind = (k: NeedKind) => needs.filter((n) => n.kind === k).length;
  const open = s.prs.filter((p) => (p.state ?? "open") === "open");
  const ready = open.filter((p) => !p.draft && p.mergeState === "clean" && (p.checks.state === "success" || p.checks.state === "none") && p.review.decision !== "changes_requested");
  const mine = s.reviews.prs.filter((r) => r.requestedFrom.includes("me")).length;
  const draftsReady = s.reviews.drafts.filter((d) => d.status === "ready" && !d.stale && s.reviews.prs.some((r) => r.id === d.prId)).length;
  const run = s.running.slice(0, 8).map((r) => `${r.label ?? r.agentName ?? "agent"}${r.target?.key ? ` (${r.target.key})` : ""}`);
  return [
    section(
      [
        `*Needs you:* ${needs.length}${needs.length ? ` — ${byKind("questions")} questions · ${byKind("approval")} approvals · ${byKind("signoff")} sign-offs · ${byKind("failed")} failed · ${byKind("blocked")} blocked` : ""}`,
        `*Agents running:* ${s.running.length}${run.length ? ` — ${run.join(", ")}` : ""}`,
        !views.prs ? "" : `*Pull requests:* ${open.length} open · ${ready.length} ready to merge · ${open.filter((p) => p.checks.state === "failure").length} failing · ${open.filter((p) => p.mergeState === "conflicting").length} conflicting`,
        !views.reviews ? "" : `*Reviews:* ${s.reviews.prs.length} requested (${mine} from you) · ${draftsReady} draft${draftsReady === 1 ? "" : "s"} ready to post`,
        s.costUsd !== undefined ? `*Cost (24h):* $${s.costUsd.toFixed(2)}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    ),
    ...(s.muteUntil && Date.parse(s.muteUntil) > Date.now() ? [context(`:zzz: DMs muted until ${hhmm(new Date(s.muteUntil))}`)] : []),
  ];
}
