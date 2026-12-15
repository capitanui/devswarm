/**
 * Offline self-test for the Slack bot — no Slack connection needed.
 *
 *   npx tsx slack/selftest.ts            checks + a summary of the live render
 *   npx tsx slack/selftest.ts --print    also print every rendered Block Kit payload
 *   npx tsx slack/selftest.ts --offline  skip the live-API part
 *
 * Part 1 (fakes only): .env parsing, token redaction, Socket Mode envelope/ack
 * handling (hello, ack payloads, duplicate retries, slow handlers, disconnect
 * refresh, reconnect, link_disabled), authorization, button → API mapping,
 * modal validation, and the notifier's seed/notify/update cycle.
 *
 * Part 2 (live, READ-ONLY): GETs the swarm's real local API and renders every
 * message builder, validating Slack's Block Kit limits. The API object is
 * wrapped so any POST throws — nothing is changed on the real server.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { clientToken, serverUrl } from "../engine/server-config.js";
import { DEFAULT_CONFIG } from "../engine/config.js";
import { ALL_VIEWS, NO_VIEWS, swarmApi, type SwarmApi, type Views } from "./api.js";
import { setSiteConfig } from "./site.js";
import {
  draftCard,
  featureNotice,
  inboxBlocks,
  prNotice,
  prsBlocks,
  reviewPostModal,
  reviewRequestNotice,
  reviewsBlocks,
  selectedOf,
  statusBlocks,
  teamDigest,
  helpBlocks,
  answerModal,
  rejectModal,
  pendingGate,
  classifyNeed,
} from "./blocks.js";
import { createCtx, type BotCtx } from "./bot.js";
import { parseDotEnv, redact, SWARM_ROOT } from "./env.js";
import { createRouter } from "./handlers.js";
import { createNotifier } from "./notifier.js";
import { createHome, homeView, loadHomeData } from "./home.js";
import type { Block, SlackWeb } from "./slackApi.js";
import { SocketModeClient, type Envelope, type WsLike } from "./socket.js";

// The installation the fixtures below belong to: an organisation "acme" on a self-hosted code host.
setSiteConfig({ ...DEFAULT_CONFIG, app: { ...DEFAULT_CONFIG.app, name: "Swarm" }, codeHost: { provider: "github", host: "git.example", org: "acme" }, tracker: { ...DEFAULT_CONFIG.tracker, provider: "tracker" } });

const PRINT = process.argv.includes("--print");
const OFFLINE = process.argv.includes("--offline");
let passed = 0;
let failed = 0;

function check(name: string, cond: unknown, detail?: unknown): void {
  if (cond) {
    passed++;
    process.stdout.write(`  ✓ ${name}\n`);
  } else {
    failed++;
    process.stdout.write(`  ✗ ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}\n`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Block Kit limit validation
// ---------------------------------------------------------------------------

function validateBlocks(where: string, blocks: Block[], max = 50): string[] {
  const errs: string[] = [];
  if (blocks.length > max) errs.push(`${where}: ${blocks.length} blocks > ${max}`);
  const walk = (node: any, p: string) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach((n, i) => walk(n, `${p}[${i}]`));
    if (node.type === "section" && node.text?.text?.length > 3000) errs.push(`${p}: section text ${node.text.text.length} > 3000`);
    if (node.type === "header" && node.text?.text?.length > 150) errs.push(`${p}: header > 150`);
    if (node.type === "button") {
      if (node.text?.text?.length > 75) errs.push(`${p}: button text > 75`);
      if (node.value && node.value.length > 2000) errs.push(`${p}: button value > 2000`);
      if (!node.action_id) errs.push(`${p}: button without action_id`);
      if (node.confirm) {
        if (node.confirm.title.text.length > 100) errs.push(`${p}: confirm title > 100`);
        if (node.confirm.text.text.length > 300) errs.push(`${p}: confirm text > 300`);
      }
    }
    if (node.type === "actions" && node.elements?.length > 25) errs.push(`${p}: > 25 action elements`);
    if (node.type === "context" && node.elements?.length > 10) errs.push(`${p}: > 10 context elements`);
    for (const [k, v] of Object.entries(node)) if (typeof v === "object") walk(v, `${p}.${k}`);
  };
  walk(blocks, where);
  // action_ids must be unique within a message
  const ids = JSON.stringify(blocks).match(/"action_id":"[^"]+"/g) ?? [];
  if (new Set(ids).size !== ids.length) errs.push(`${where}: duplicate action_id`);
  return errs;
}

function validateModal(where: string, view: any): string[] {
  const errs = validateBlocks(where, view.blocks, 100);
  if (view.title.text.length > 24) errs.push(`${where}: title > 24`);
  if (view.submit && view.submit.text.length > 24) errs.push(`${where}: submit > 24`);
  if ((view.private_metadata ?? "").length > 3000) errs.push(`${where}: private_metadata > 3000`);
  return errs;
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class FakeWs implements WsLike {
  sent: any[] = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(public url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  emit(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

function fakeWeb() {
  const calls: Array<{ m: string; args: any[] }> = [];
  let ts = 1000;
  const web: SlackWeb = {
    call: async (m, b) => (calls.push({ m, args: [b] }), {} as any),
    scopes: () => ["chat:write", "im:write", "commands"],
    postMessage: async (channel, text, blocks) => (calls.push({ m: "postMessage", args: [channel, text, blocks] }), { channel, ts: String(ts++) }),
    update: async (channel, t, text, blocks) => void calls.push({ m: "update", args: [channel, t, text, blocks] }),
    postEphemeral: async (...a) => void calls.push({ m: "postEphemeral", args: a }),
    openDm: async (u) => (calls.push({ m: "openDm", args: [u] }), "D_USER"),
    openView: async (t, v) => void calls.push({ m: "openView", args: [t, v] }),
    publishView: async (u, v) => void calls.push({ m: "publishView", args: [u, v] }),
    lookupByEmail: async () => "U_ME",
    userByEmail: async () => ({ id: "U_ME", name: "Me" }),
    userInfo: async (id) => ({ id, name: "Me" }),
    openConnection: async () => "wss://fake",
    respond: async (url, body) => void calls.push({ m: "respond", args: [url, body] }),
  };
  return { web, calls };
}

/** In-memory swarm API; records POSTs. */
function fakeApi(data: { features?: any[]; prs?: any; reviews?: any; failPost?: string; views?: Views; triggers?: (body: any) => any[] }) {
  const posts: Array<{ path: string; body: any }> = [];
  const api: SwarmApi = {
    base: "http://fake",
    // These scenarios are of a server that runs the three optional views, unless one says otherwise.
    views: async () => data.views ?? ALL_VIEWS,
    features: async () => data.features ?? [],
    feature: async (k) => {
      const f = (data.features ?? []).find((x) => x.key === k);
      if (!f) throw new Error("not found");
      return f;
    },
    prs: async () => data.prs ?? { snapshot: { prs: [] }, actions: [], notifications: [] },
    reviews: async () => data.reviews ?? { snapshot: { prs: [] }, drafts: [] },
    runs: async () => ({ running: [], recent: [] }),
    usageToday: async () => ({ total: { runs: 0, costUsd: 1.5 } }),
    automation: async () => ({ paused: posts.filter((x) => x.path === "/api/automation/pause").at(-1)?.body.paused === true, rules: [{ id: "review-requests-sync", enabled: true, badge: "every 10m" }, { id: "pr-reviewer", enabled: false, badge: "manual" }] }),
    post: async (p, body) => {
      posts.push({ path: p, body });
      // What the automation rules made of a message (POST /api/automation/slack).
      if (p === "/api/automation/slack") return { ok: true, results: data.triggers?.(body) ?? [] } as any;
      if (data.failPost) {
        const { ApiError } = await import("./api.js");
        throw new ApiError(409, data.failPost);
      }
      return { ok: true } as any;
    },
  };
  return { api, posts };
}

function readOnly(api: SwarmApi): SwarmApi {
  return {
    ...api,
    post: async (p: string) => {
      throw new Error(`selftest refused to POST ${p} to the real server`);
    },
  };
}

function tmpState(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-slack-")), "state.json");
}

function feature(over: any = {}): any {
  return {
    key: "CORE-1",
    title: "Speed up voucher search",
    issueUrl: "https://tracker.example/issue/CORE-1",
    stage: "discovered",
    questions: [],
    gates: [],
    repos: ["shop"],
    work: [],
    testRuns: [],
    logs: [],
    history: [],
    createdAt: "2026-10-20T00:00:00Z",
    updatedAt: "2026-10-20T00:00:00Z",
    ...over,
  };
}

const PR = { id: "acme/shop#100", owner: "acme", repo: "shop", number: 100, title: "CORE-1 batch lookups", url: "https://git.example/acme/shop/pull/100", author: "bob", authorIsBot: false, requestedFrom: ["me"], headSha: "abc1234", refreshedAt: "" };
const DRAFT = (over: any = {}) => ({
  prId: PR.id,
  headSha: "abc1234",
  verdict: "comment",
  summary: "Batches lookups; one naming nit.",
  findings: [
    { id: "f1", severity: "minor", path: "core/A.java", line: 10, title: "Name", body: "Rename x", selected: true },
    { id: "f2", severity: "nit", path: "core/B.java", title: "Spacing", body: "nit", selected: false },
  ],
  reviewedAt: "2026-10-21T08:00:00Z",
  by: "pr-reviewer",
  status: "ready",
  ...over,
});

// ---------------------------------------------------------------------------
// Part 1 — offline
// ---------------------------------------------------------------------------

async function offline(): Promise<void> {
  process.stdout.write("\n[env]\n");
  const env = parseDotEnv('# c\nSLACK_BOT_TOKEN="xoxb-1-2"\nexport SLACK_APP_TOKEN=xapp-1-A # trailing\nEMPTY=\n');
  check("parses quoted, exported and commented values", env.SLACK_BOT_TOKEN === "xoxb-1-2" && env.SLACK_APP_TOKEN === "xapp-1-A" && env.EMPTY === "");
  check("redacts bot and app tokens", !/xoxb-1|xapp-1/.test(redact("bad xoxb-123-abc and xapp-1-XYZ-9")));

  process.stdout.write("\n[socket mode]\n");
  {
    const sockets: FakeWs[] = [];
    const logs: string[] = [];
    const timers: Array<() => void> = [];
    let slow = false;
    let laterRan = false;
    const handled: string[] = [];
    const client = new SocketModeClient({
      openUrl: async () => `wss://fake/${sockets.length}`,
      createSocket: (u) => {
        const s = new FakeWs(u);
        sockets.push(s);
        return s;
      },
      handler: async (env: Envelope) => {
        handled.push(env.envelope_id!);
        if (slow) {
          await sleep(80);
          return { ack: { text: "late" }, after: async () => void (laterRan = true) };
        }
        return { ack: { response_type: "ephemeral", text: "hi" } };
      },
      log: (m) => logs.push(m),
      ackDeadlineMs: 30,
      setTimer: (fn) => timers.push(fn),
    });
    client.start();
    await sleep(5);
    const ws = sockets[0];
    check("opens a socket with the URL from apps.connections.open", ws?.url === "wss://fake/0");
    ws.emit({ type: "hello", num_connections: 1 });
    check("hello marks connected", client.connected);
    ws.emit({ envelope_id: "e1", type: "slash_commands", payload: {}, accepts_response_payload: true });
    await sleep(5);
    check("acks with envelope_id + payload", ws.sent[0]?.envelope_id === "e1" && ws.sent[0]?.payload?.text === "hi", ws.sent[0]);
    ws.emit({ envelope_id: "e1", type: "slash_commands", payload: {}, retry_attempt: 1 });
    await sleep(5);
    check("a retried envelope is re-acked but not re-handled", ws.sent.length === 2 && handled.filter((h) => h === "e1").length === 1);
    ws.emit({ envelope_id: "e2", type: "events_api", payload: {}, accepts_response_payload: false });
    await sleep(5);
    check("no payload when accepts_response_payload=false", ws.sent[2]?.envelope_id === "e2" && !("payload" in ws.sent[2]));
    slow = true;
    ws.emit({ envelope_id: "e3", type: "interactive", payload: {} });
    await sleep(50);
    check("slow handler: acked before Slack's 3s deadline, without payload", ws.sent[3]?.envelope_id === "e3" && !("payload" in ws.sent[3]));
    await sleep(60);
    check("slow handler's follow-up work still runs after the ack", laterRan);
    slow = false;
    ws.emit({ type: "disconnect", reason: "refresh_requested" });
    await sleep(5);
    check("disconnect(refresh) opens a new socket first", sockets.length === 2 && !ws.closed);
    sockets[1].emit({ type: "hello" });
    check("…and closes the old one after the new hello", ws.closed);
    sockets[1].onclose?.({ code: 1006 });
    check("an unexpected close schedules a reconnect", timers.length === 1 && !client.connected);
    timers.shift()!();
    await sleep(5);
    check("reconnect opens a new socket", sockets.length === 3);
    sockets[2].emit({ type: "disconnect", reason: "link_disabled" });
    await sleep(5);
    check("link_disabled stops without reconnecting", sockets.length === 3 && sockets[2].closed);
    check("logs never contain tokens", !logs.some((l) => /xox|xapp/.test(l)));
  }

  process.stdout.write("\n[authorization + actions]\n");
  {
    const gateF = feature({ stage: "awaiting_approval", analysis: "## Plan\nDo it.", gates: [{ id: "g1", type: "approval", stage: "implementing", status: "pending" }] });
    const qF = feature({ key: "CORE-2", stage: "awaiting_answers", questions: [{ id: "q1", text: "Which repo?" }, { id: "q2", text: "Flag name?" }] });
    const { web, calls } = fakeWeb();
    const { api, posts } = fakeApi({ features: [gateF, qF], reviews: { snapshot: { prs: [PR] }, drafts: [DRAFT()] } });
    const ctx = createCtx({ web, api, userId: "U_ME", log: () => {}, stateFile: tmpState() });
    const route = createRouter(ctx);

    const denied: any = await route({ type: "slash_commands", envelope_id: "x", payload: { user_id: "U_OTHER", text: "status" } });
    check("slash command from another user → not authorized", /not authorized/i.test(denied?.ack?.text ?? ""));
    const dropped: any = await route({ type: "interactive", envelope_id: "y", payload: { type: "block_actions", user: { id: "U_OTHER" }, actions: [{ value: JSON.stringify({ v: "gate_approve", key: "CORE-1", gateId: "g1" }) }] } });
    await dropped?.after?.();
    check("interaction from another user is dropped (no API call)", posts.length === 0 && !dropped?.after);

    const help: any = await route({ type: "slash_commands", envelope_id: "h", payload: { user_id: "U_ME", text: "help" } });
    check("/swarm help answers ephemerally in the ack", help?.ack?.response_type === "ephemeral" && help.ack.blocks?.length > 0);
    const mute: any = await route({ type: "slash_commands", envelope_id: "m", payload: { user_id: "U_ME", text: "mute 4h" } });
    check("/swarm mute 4h sets muteUntil", !!ctx.store.state.muteUntil && /muted until/.test(mute.ack.text));
    await route({ type: "slash_commands", envelope_id: "m2", payload: { user_id: "U_ME", text: "mute off" } });
    check("/swarm mute off clears it", !ctx.store.state.muteUntil);

    // Automation: the global switch, and messages that are triggers of automation rules.
    {
      const before = posts.length;
      const paused: any = await route({ type: "slash_commands", envelope_id: "ap", payload: { user_id: "U_ME", text: "automation pause" } });
      check("/swarm automation pause pauses automation", posts.slice(before).some((x) => x.path === "/api/automation/pause" && x.body.paused === true) && /paused/i.test(paused.ack.text));
      const state: any = await route({ type: "slash_commands", envelope_id: "as", payload: { user_id: "U_ME", text: "automation" } });
      check("/swarm automation says it is paused and which rules are in effect", /paused/.test(state.ack.text) && /review-requests-sync/.test(state.ack.text) && !/pr-reviewer/.test(state.ack.text));
      const resumed: any = await route({ type: "slash_commands", envelope_id: "ar", payload: { user_id: "U_ME", text: "automation resume" } });
      check("/swarm automation resume resumes it", posts.at(-1)?.path === "/api/automation/pause" && posts.at(-1)?.body.paused === false && /resumed/i.test(resumed.ack.text));
      const other: any = await route({ type: "slash_commands", envelope_id: "ao", payload: { user_id: "U_OTHER", text: "automation pause" } });
      check("… and not for another user", /not authorized/i.test(other?.ack?.text ?? "") && posts.at(-1)?.body.paused === false);

      const unknown: any = await route({ type: "slash_commands", envelope_id: "u", payload: { user_id: "U_ME", text: "frobnicate now" } });
      check("a word no rule waits for is still an unknown command", /Unknown command/.test(unknown.ack.text) && posts.at(-1)?.path === "/api/automation/slack" && posts.at(-1)?.body.command === true);
      // The scenarios below read what was posted from the start.
      posts.length = before;
    }
    {
      const t = fakeApi({ triggers: (body) => (/^sync\b/.test(body.text) ? [{ rule: "review-requests-sync", outcome: "started", what: "Review requests sync" }] : []) });
      const w = fakeWeb();
      const c = createCtx({ web: w.web, api: t.api, userId: "U_ME", log: () => {}, stateFile: tmpState() });
      const r = createRouter(c);
      const viaCommand: any = await r({ type: "slash_commands", envelope_id: "t1", payload: { user_id: "U_ME", text: "sync reviews" } });
      check("a slash-command argument a rule waits for starts it, and says so", /Started Review requests sync \(rule `review-requests-sync`\)/.test(viaCommand.ack.text));
      const dm: any = await r({ type: "events_api", envelope_id: "t2", payload: { event: { type: "message", channel_type: "im", channel: "D_USER", user: "U_ME", text: "sync please" } } });
      await dm?.after?.();
      check("a direct message is handed to the rules as channel \"dm\"", t.posts.at(-1)?.path === "/api/automation/slack" && t.posts.at(-1)?.body.channel === "dm" && t.posts.at(-1)?.body.user === "U_ME");
      check("… and what it started is answered in the DM", w.calls.some((x) => x.m === "postMessage" && /Started Review requests sync/.test(String(x.args[1]))));
      const inChannel: any = await r({ type: "events_api", envelope_id: "t3", payload: { event: { type: "message", channel_type: "channel", channel: "C_TEAM", user: "U_ME", text: "sync" } } });
      await inChannel?.after?.();
      check("a channel message names its channel", t.posts.at(-1)?.body.channel === "C_TEAM");
      const n = t.posts.length;
      const said = w.calls.filter((x) => x.m === "postMessage").length;
      for (const ev of [
        { type: "message", channel_type: "im", user: "U_OTHER", text: "sync" },
        { type: "message", channel_type: "im", user: "U_ME", bot_id: "B1", text: "sync" },
        { type: "message", channel_type: "im", user: "U_ME", subtype: "message_changed", text: "sync" },
      ]) {
        const res: any = await r({ type: "events_api", envelope_id: "t4", payload: { event: ev } });
        await res?.after?.();
      }
      check("a message from anyone else, from a bot, or an edit is not read", t.posts.length === n);
      const quiet: any = await r({ type: "events_api", envelope_id: "t5", payload: { event: { type: "message", channel_type: "im", user: "U_ME", text: "good morning" } } });
      await quiet?.after?.();
      check("a message no rule matches is answered with nothing", w.calls.filter((x) => x.m === "postMessage").length === said);
    }

    const notice = featureNotice(gateF)!;
    const approveBtn = (notice.blocks.find((b) => b.type === "actions") as any).elements[0];
    check("Approve button carries a confirm dialog", !!approveBtn.confirm);
    const msg = { channel_id: "D_USER", message_ts: "1.1", is_ephemeral: false };
    const r1: any = await route({ type: "interactive", envelope_id: "a1", payload: { type: "block_actions", user: { id: "U_ME" }, container: msg, message: { blocks: notice.blocks }, actions: [{ block_id: "act", value: approveBtn.value }] } });
    await r1.after();
    check("Approve → POST /api/intents approve with the pending gate", posts[0]?.path === "/api/intents" && posts[0].body.kind === "approve" && posts[0].body.gateId === "g1");
    const upd = calls.find((c) => c.m === "update");
    check("…and the message's buttons are replaced by a result line", !!upd && !JSON.stringify(upd.args[3]).includes('"type":"actions"') && /Approved by you/.test(JSON.stringify(upd.args[3])));

    const answerBtn = (featureNotice(qF)!.blocks.find((b) => b.type === "actions") as any).elements[0];
    const r2: any = await route({ type: "interactive", envelope_id: "a2", payload: { type: "block_actions", user: { id: "U_ME" }, trigger_id: "T1", container: msg, actions: [{ value: answerBtn.value }] } });
    await r2.after();
    const view = calls.find((c) => c.m === "openView")?.args[1];
    check("Answer opens a modal with one input per open question", view?.callback_id === "answer" && view.blocks.filter((b: any) => b.type === "input").length === 2);
    const empty: any = await route({ type: "interactive", envelope_id: "a3", payload: { type: "view_submission", user: { id: "U_ME" }, view: { callback_id: "answer", private_metadata: view.private_metadata, state: { values: { "q:q1": { answer: { value: " " } }, "q:q2": { answer: { value: "" } } } } } } });
    check("submitting no answers → inline modal error", empty?.ack?.response_action === "errors");
    const sub: any = await route({ type: "interactive", envelope_id: "a4", payload: { type: "view_submission", user: { id: "U_ME" }, view: { callback_id: "answer", private_metadata: view.private_metadata, state: { values: { "q:q1": { answer: { value: "shop" } }, "q:q2": { answer: { value: "" } } } } } } });
    await sub.after();
    check("one answered question → one answer intent", posts.filter((p) => p.body.kind === "answer").length === 1 && posts.at(-1)!.body.questionId === "q1");

    // Review post: preview, then the selection changes before Submit → refused.
    const card = draftCard(PR as any, DRAFT() as any);
    const postBtns = (card.blocks.find((b) => b.type === "actions") as any).elements;
    check("draft with a selected minor → 'Approve With 1 Comment'", postBtns[0].text.text === "Approve With 1 Comment");
    const r5: any = await route({ type: "interactive", envelope_id: "a5", payload: { type: "block_actions", user: { id: "U_ME" }, trigger_id: "T2", container: msg, actions: [{ value: postBtns[0].value }] } });
    await r5.after();
    const pv = calls.filter((c) => c.m === "openView").at(-1)!.args[1];
    check("Approve opens the exact-preview modal (UI wording)", pv.callback_id === "review_post" && JSON.stringify(pv).includes("Approve shop#100 with 1 comment?"));
    const meta = JSON.parse(pv.private_metadata);
    const changed = { ...meta, findingIds: [] };
    const r6: any = await route({ type: "interactive", envelope_id: "a6", payload: { type: "view_submission", user: { id: "U_ME" }, view: { callback_id: "review_post", private_metadata: JSON.stringify(changed), state: { values: {} } } } });
    check("Submit after the selection changed → not posted, preview replaced", r6.ack?.response_action === "update" && !posts.some((p) => p.path.endsWith("/post")));
    const r7: any = await route({ type: "interactive", envelope_id: "a7", payload: { type: "view_submission", user: { id: "U_ME" }, view: { callback_id: "review_post", private_metadata: pv.private_metadata, state: { values: {} } } } });
    await r7.after();
    const post = posts.find((p) => p.path.endsWith("/post"));
    check("Submit of an unchanged preview → POST …/post {event}", post?.path === "/api/reviews/acme/shop/100/post" && post.body.event === "APPROVE" && post.body.forceApprove === undefined);

    const blocking = draftCard(PR as any, DRAFT({ findings: [{ id: "f1", severity: "major", path: "a", title: "t", body: "b", selected: true }] }) as any);
    const labels = (blocking.blocks.find((b) => b.type === "actions") as any).elements.map((e: any) => e.text.text);
    check("a selected major → no Approve button", !labels.some((l: string) => l.startsWith("Approve")) && labels.includes("Request Changes"));

    // 409 from the server is shown, buttons kept.
    const { api: api409 } = fakeApi({ features: [gateF], failPost: "gate already decided" });
    const w2 = fakeWeb();
    const ctx409 = createCtx({ web: w2.web, api: api409, userId: "U_ME", log: () => {}, stateFile: tmpState() });
    const r8: any = await createRouter(ctx409)({ type: "interactive", envelope_id: "a8", payload: { type: "block_actions", user: { id: "U_ME" }, container: msg, message: { blocks: notice.blocks }, actions: [{ block_id: "act", value: approveBtn.value }] } });
    await r8.after();
    const u2 = JSON.stringify(w2.calls.find((c) => c.m === "update")?.args[3] ?? []);
    check("server refusal (409) → error line, buttons kept", u2.includes("gate already decided") && u2.includes('"type":"actions"'));

    // API down
    const down = createCtx({ web, api: swarmApi("http://127.0.0.1:9"), userId: "U_ME", log: () => {}, stateFile: tmpState() });
    const r9: any = await createRouter(down)({ type: "slash_commands", envelope_id: "d", payload: { user_id: "U_ME", text: "status" } });
    const txt = r9.ack?.text ?? "";
    check("API down → 'server is not running'", /server is not running/.test(txt) || /Working/.test(txt), txt);
  }

  process.stdout.write("\n[app home]\n");
  {
    const gateF = feature({ key: "CORE-92", stage: "awaiting_approval", analysis: "Plan", gates: [{ id: "g9", type: "approval", stage: "implementing", status: "pending" }] });
    const { web, calls } = fakeWeb();
    const { api, posts } = fakeApi({
      features: [gateF],
      prs: { snapshot: { prs: [{ id: "acme/shop#5", owner: "acme", repo: "shop", number: 5, title: "x", url: "https://git.example/x/5", state: "open", draft: false, mergeState: "conflicting", checks: { state: "failure", total: 3, passed: 1, failing: [] }, review: { decision: "none" }, refreshedAt: "" }] }, actions: [], notifications: [] },
      reviews: { snapshot: { prs: [PR] }, drafts: [DRAFT()] },
    });
    const ctx = createCtx({ web, api, userId: "U_ME", log: () => {}, stateFile: tmpState() });
    ctx.home = createHome(ctx, { panelUrl: serverUrl(), debounceMs: 40 });
    const route = createRouter(ctx);

    const other: any = await route({ type: "events_api", envelope_id: "h0", payload: { event: { type: "app_home_opened", tab: "home", user: "U_OTHER" } } });
    await other.after();
    const pv0 = calls.find((c) => c.m === "publishView");
    check("app_home_opened by someone else → private view, published for them only", pv0?.args[0] === "U_OTHER" && /private/.test(JSON.stringify(pv0.args[1])) && !/CORE-92/.test(JSON.stringify(pv0.args[1])));
    const own: any = await route({ type: "events_api", envelope_id: "h1", payload: { event: { type: "app_home_opened", tab: "home", user: "U_ME" } } });
    await own.after();
    const home = calls.filter((c) => c.m === "publishView").at(-1)!;
    const hj = JSON.stringify(home.args[1]);
    check("app_home_opened by the owner → Home dashboard published", home.args[0] === "U_ME" && home.args[1].type === "home" && hj.includes("CORE-92") && hj.includes("Needs You"));
    check("Home has the top buttons and per-item buttons", ["Refresh From Tracker", "Check PRs", "Check Reviews", "Mute 1h", "Approve", "Fix Checks", "Rebase", "Approve With 1 Comment"].every((t) => hj.includes(t)));
    const msgs = await route({ type: "events_api", envelope_id: "h2", payload: { event: { type: "app_home_opened", tab: "messages", user: "U_ME" } } });
    check("the Messages tab opening is ignored", !(msgs as any)?.after);

    // Click Approve on Home → API call, then Home re-published with an outcome line on top.
    const approve = JSON.parse(JSON.stringify(home.args[1].blocks)).flatMap((b: any) => b.elements ?? []).find((e: any) => e.text?.text === "Approve");
    const before = calls.length;
    const click: any = await route({ type: "interactive", envelope_id: "h3", payload: { type: "block_actions", user: { id: "U_ME" }, container: { type: "view", view_id: "V1" }, view: { id: "V1", type: "home" }, actions: [{ block_id: "need:CORE-92", value: approve.value }] } });
    await click.after();
    const after = calls.slice(before);
    const flash = after.find((c) => c.m === "publishView")?.args[1]?.blocks?.[1];
    check("Home click → POST intent, no chat.update", posts.at(-1)?.body.kind === "approve" && !after.some((c) => c.m === "update"));
    check("…and Home is re-published with '✓ Approved … · CORE-92' at the top", flash?.type === "context" && /Approved by you .* · CORE-92/.test(JSON.stringify(flash)));

    // Refresh button + mute toggle from Home.
    const muteBtn = JSON.parse(hj).blocks.flatMap((b: any) => b.elements ?? []).find((e: any) => e.text?.text === "Mute 1h");
    const m1: any = await route({ type: "interactive", envelope_id: "h4", payload: { type: "block_actions", user: { id: "U_ME" }, container: { type: "view" }, view: { type: "home" }, actions: [{ value: muteBtn.value }] } });
    await m1.after();
    const lastHome = JSON.stringify(calls.filter((c) => c.m === "publishView").at(-1)!.args[1]);
    check("Mute 1h from Home → muted, Home shows Unmute", !!ctx.store.state.muteUntil && lastHome.includes("Unmute"));

    // A modal opened from Home carries home:true, so its result is drawn on Home.
    const answerF = feature({ key: "CORE-7", stage: "awaiting_answers", questions: [{ id: "q1", text: "Why?" }] });
    const { api: api2 } = fakeApi({ features: [answerF] });
    const w3 = fakeWeb();
    const ctx3 = createCtx({ web: w3.web, api: api2, userId: "U_ME", log: () => {}, stateFile: tmpState() });
    ctx3.home = createHome(ctx3, { panelUrl: "http://x", debounceMs: 40 });
    const r3 = createRouter(ctx3);
    const open: any = await r3({ type: "interactive", envelope_id: "h5", payload: { type: "block_actions", user: { id: "U_ME" }, trigger_id: "T", container: { type: "view" }, view: { type: "home" }, actions: [{ value: JSON.stringify({ v: "answer_open", key: "CORE-7" }) }] } });
    await open.after();
    const modal = w3.calls.find((c) => c.m === "openView")!.args[1];
    const sub: any = await r3({ type: "interactive", envelope_id: "h6", payload: { type: "view_submission", user: { id: "U_ME" }, view: { callback_id: "answer", private_metadata: modal.private_metadata, state: { values: { "q:q1": { "answer:q1": { value: "because" } } } } } } });
    await sub.after();
    const hv = w3.calls.filter((c) => c.m === "publishView").at(-1)?.args[1];
    check("modal opened from Home → outcome drawn on Home", JSON.parse(modal.private_metadata).home === true && /Answered 1 question/.test(JSON.stringify(hv?.blocks?.[1])));

    // Debounce: several requests within the window → one publish, and none if nothing changed.
    const n0 = calls.filter((c) => c.m === "publishView").length;
    ctx.home.request();
    ctx.home.request();
    ctx.home.request();
    await sleep(90);
    const n1 = calls.filter((c) => c.m === "publishView").length;
    check("request() is debounced (≤ 1 publish per window)", n1 - n0 <= 1, n1 - n0);
    ctx.home.request();
    await sleep(90);
    check("request() skips publishing when nothing changed", calls.filter((c) => c.m === "publishView").length === n1);
  }

  process.stdout.write("\n[optional modules off]\n");
  {
    // The pull-request list and the review requests are optional modules of the server: with one off its
    // address answers 404, and the bot shows an empty list instead of failing.
    const asked: string[] = [];
    const off = (async (url: string | URL | Request) => {
      const pathname = new URL(String(url)).pathname;
      asked.push(pathname);
      return pathname === "/api/features"
        ? new Response("[]", { status: 200, headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ message: "Route not found", error: "Not Found", statusCode: 404 }), { status: 404, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const api = swarmApi("http://127.0.0.1:1", off);
    const [prs, reviews] = await Promise.all([api.prs(), api.reviews()]);
    check("pull-request list off → an empty list, not an error", prs.snapshot.prs.length === 0 && prs.actions.length === 0 && prs.notifications.length === 0);
    check("review requests off → an empty list, not an error", reviews.snapshot.prs.length === 0 && reviews.drafts.length === 0);
    const refused = await api.post("/api/prs/refresh").then(() => "ok", (e: any) => e?.status);
    check("a refresh of a module that is off is told apart (404)", refused === 404 && asked.includes("/api/prs/refresh"));

    // Which views the server runs is asked of GET /api/modules; the bot offers nothing of one that is off.
    const modulesOf = (enabled: string[]) =>
      (async (url: string | URL | Request) => {
        const pathname = new URL(String(url)).pathname;
        const body = pathname === "/api/modules" ? { modules: ["teamPool", "myPullRequests", "reviewRequests"].map((id) => ({ id, enabled: enabled.includes(id), configured: true })) } : [];
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;
    check("views: none on a fresh server", JSON.stringify(await swarmApi("http://127.0.0.1:1", modulesOf([])).views()) === JSON.stringify(NO_VIEWS));
    check("views: a module that is configured but not running does not count", JSON.stringify(await swarmApi("http://127.0.0.1:1", modulesOf(["myPullRequests"])).views()) === JSON.stringify({ backlog: false, prs: true, reviews: false }));
    check("views: all three", JSON.stringify(await swarmApi("http://127.0.0.1:1", modulesOf(["teamPool", "myPullRequests", "reviewRequests"])).views()) === JSON.stringify(ALL_VIEWS));
    check("views: a server without the modules route has none", JSON.stringify(await api.views()) === JSON.stringify(NO_VIEWS));

    const gateF = feature({ key: "CORE-93", stage: "awaiting_approval", analysis: "Plan", gates: [{ id: "g1", type: "approval", stage: "implementing", status: "pending" }] });
    const MODULE_TEXT = ["Refresh From Tracker", "Check PRs", "Check Reviews", "Pull Requests (", "Reviews (", "open PR", "review request", "Run Review"];
    const homeOff = JSON.stringify(homeView(await loadHomeData({ api: fakeApi({ features: [gateF], views: NO_VIEWS }).api } as any), { panelUrl: "http://panel" }));
    check("Home with the three views off: nothing of them, and the lifecycle is all there", MODULE_TEXT.every((t) => !homeOff.includes(t)) && ["Needs You (1)", "CORE-93", "Approve", "Refresh", "Mute 1h", "Agents ("].every((t) => homeOff.includes(t)), MODULE_TEXT.filter((t) => homeOff.includes(t)));
    const each: Array<[keyof Views, string[]]> = [["backlog", ["Refresh From Tracker"]], ["prs", ["Check PRs", "Pull Requests (", "open PR"]], ["reviews", ["Check Reviews", "Reviews (", "review request"]]];
    for (const [view, texts] of each) {
      const only = JSON.stringify(homeView(await loadHomeData({ api: fakeApi({ views: { ...NO_VIEWS, [view]: true } }).api } as any), { panelUrl: "http://panel" }));
      const others = each.filter(([v]) => v !== view).flatMap(([, t]) => t);
      check(`Home with only '${view}' on shows that view and no other`, texts.every((t) => only.includes(t)) && others.every((t) => !only.includes(t)));
    }
    const statusOff = JSON.stringify(statusBlocks({ views: NO_VIEWS, features: [gateF], prs: [], reviews: { prs: [], drafts: [] }, running: [] }));
    check("/swarm status with the views off has no pull-request or review line", !/Pull requests|Reviews/.test(statusOff) && /Needs you/.test(statusOff));
    const helpOff = JSON.stringify(helpBlocks(NO_VIEWS));
    check("/swarm help with the views off lists no command of theirs", !/`prs`|`reviews`|`review |`refresh`/.test(helpOff) && /`inbox`/.test(helpOff) && /`trigger /.test(helpOff));
    check("/swarm help with them on lists them", /`prs`/.test(JSON.stringify(helpBlocks(ALL_VIEWS))) && /re-sync the team backlog, your pull requests and review requests/.test(JSON.stringify(helpBlocks(ALL_VIEWS))));
    check("/swarm help with one on names what refresh re-syncs", /re-sync review requests/.test(JSON.stringify(helpBlocks({ ...NO_VIEWS, reviews: true }))));

    const { api: offApi, posts: offPosts } = fakeApi({ features: [gateF], views: NO_VIEWS });
    const offCtx = createCtx({ web: fakeWeb().web, api: offApi, userId: "U_ME", log: () => {}, stateFile: tmpState() });
    const slash = async (text: string) => JSON.stringify(((await createRouter(offCtx)({ type: "slash_commands", envelope_id: `off-${text}`, payload: { user_id: "U_ME", text } })) as any).ack);
    check("/swarm prs with the module off says so", /module is switched off/.test(await slash("prs")));
    check("/swarm reviews and /swarm review too", /module is switched off/.test(await slash("reviews")) && /module is switched off/.test(await slash("review acme/shop#1")));
    check("/swarm status still answers, without their lines", /Needs you/.test(await slash("status")) && !/Pull requests|Reviews/.test(await slash("status")));
    check("… and none of it posted anything", offPosts.length === 0);
  }

  process.stdout.write("\n[notifier]\n");
  {
    const data: any = {
      features: [feature()],
      prs: { snapshot: { prs: [] }, actions: [], notifications: [{ id: "n0", prId: PR.id, kind: "conflicts", title: "old", body: "", url: PR.url, at: "" }] },
      reviews: { snapshot: { prs: [] }, drafts: [] },
    };
    const { web, calls } = fakeWeb();
    const { api } = fakeApi(data);
    const ctx: BotCtx = createCtx({ web, api, userId: "U_ME", log: () => {}, stateFile: tmpState() });
    const n = createNotifier(ctx);
    const first = await n.tick();
    check("first run seeds silently", first.seeded === true && !calls.some((c) => c.m === "postMessage"));

    data.prs.notifications.unshift({ id: "n1", prId: PR.id, kind: "checks-failed", title: "shop#100: checks failed", body: "failing: build", url: PR.url, at: "" });
    data.features = [feature({ stage: "awaiting_answers", questions: [{ id: "q1", text: "Which repo?" }] })];
    data.reviews = { snapshot: { prs: [PR, { ...PR, id: "acme/mesh#7", repo: "mesh", number: 7, requestedFrom: ["team"], team: "acme/core-team" }] }, drafts: [] };
    const second = await n.tick();
    const texts = calls.filter((c) => c.m === "postMessage").map((c) => c.args[1]);
    check("new PR alert, needs-you feature and personal review request are DMed", second.sent === 3 && texts.some((t) => /checks failed/.test(t)) && texts.some((t) => /CORE-1/.test(t)) && texts.some((t) => /Review requested/.test(t)), texts);
    check("team-only request is held for the digest (not sent yet)", ctx.store.state.teamPending.includes("acme/mesh#7"));
    check("all DMs go to the user's DM channel only", calls.filter((c) => c.m === "postMessage").every((c) => c.args[0] === "D_USER"));

    data.reviews.drafts = [DRAFT()];
    await n.tick();
    const cardMsg = calls.filter((c) => c.m === "postMessage").at(-1)!;
    check("draft becoming ready → draft card DM", /Review ready/.test(cardMsg.args[1]));
    data.reviews.drafts = [DRAFT({ status: "posted", posted: { event: "APPROVE", at: "2026-10-21T08:05:00Z", commentCount: 1, url: "https://git.example/x" } })];
    await n.tick();
    const up = calls.filter((c) => c.m === "update").at(-1);
    check("draft posted → the same message is updated with the result", !!up && up.args[1] === ctx.store.state.draftMessages[PR.id]?.ts && /Posted \*Approve\*/.test(JSON.stringify(up.args[3])));
    const quiet = await n.tick();
    check("no changes → nothing sent", quiet.sent === 0);

    ctx.store.state.lastDigestAt = new Date(Date.now() - 3 * 3600_000).toISOString();
    const dig = await n.tick();
    check("digest goes out once 2h have passed", dig.sent === 1 && /new Core Team review request/.test(calls.filter((c) => c.m === "postMessage").at(-1)!.args[1]));
  }
}

// ---------------------------------------------------------------------------
// Part 2 — live render against the real local API (GET only)
// ---------------------------------------------------------------------------

async function live(): Promise<void> {
  const base = serverUrl();
  process.stdout.write(`\n[live render — read-only GETs against ${base}]\n`);
  const api = readOnly(swarmApi(base, fetch, () => clientToken(SWARM_ROOT)));
  let features, prs, reviews, runs, usage;
  try {
    [features, prs, reviews, runs, usage] = await Promise.all([api.features(), api.prs(), api.reviews(), api.runs(), api.usageToday()]);
  } catch (err: any) {
    process.stdout.write(`  (skipped: ${err.message})\n`);
    return;
  }
  const out: Array<{ name: string; payload: unknown }> = [];
  const errs: string[] = [];
  const add = (name: string, blocks: Block[], max = 50) => {
    out.push({ name, payload: blocks });
    errs.push(...validateBlocks(name, blocks, max));
  };

  const needs = features.filter((f) => classifyNeed(f));
  for (const f of needs) {
    const m = featureNotice(f);
    if (m) add(`feature ${f.key} (${f.stage})`, m.blocks);
    const view = answerModal(f, { key: f.key });
    if (view) {
      out.push({ name: `answer modal ${f.key}`, payload: view });
      errs.push(...validateModal(`answer modal ${f.key}`, view));
    }
    const g = pendingGate(f);
    if (g) {
      const rv = rejectModal(f, { key: f.key, gateId: g.id });
      errs.push(...validateModal(`reject modal ${f.key}`, rv));
    }
  }
  for (const n of prs.notifications.slice(0, 6)) add(`pr alert ${n.kind} ${n.prId}`, prNotice(n, prs.snapshot.prs.find((p) => p.id === n.prId)).blocks);
  const personal = reviews.snapshot.prs.filter((r) => r.requestedFrom.includes("me"));
  for (const r of personal.slice(0, 3)) add(`review request ${r.id}`, reviewRequestNotice(r).blocks);
  const team = reviews.snapshot.prs.filter((r) => !r.requestedFrom.includes("me"));
  if (team.length) add(`team digest (${team.length})`, teamDigest(team, team[0].team ?? "team").blocks);
  const ready = reviews.drafts.filter((d) => d.status === "ready");
  for (const d of reviews.drafts.slice(0, 20)) {
    const pr = reviews.snapshot.prs.find((r) => r.id === d.prId);
    add(`draft card ${d.prId} (${d.status})`, draftCard(pr, d).blocks);
  }
  for (const d of ready.slice(0, 3)) {
    const [owner, rest] = d.prId.split("/");
    const ref = { repo: rest.split("#")[0], number: Number(rest.split("#")[1]), owner };
    for (const event of ["APPROVE", "COMMENT", "REQUEST_CHANGES"] as const) {
      const view = reviewPostModal(ref, d, { prId: d.prId, event, headSha: d.headSha, findingIds: selectedOf(d).map((f) => f.id) });
      out.push({ name: `post modal ${d.prId} ${event}`, payload: view });
      errs.push(...validateModal(`post modal ${d.prId} ${event}`, view));
    }
  }
  add("/swarm help", helpBlocks());
  add("/swarm inbox", inboxBlocks(features));
  add("/swarm prs", prsBlocks(prs.snapshot.prs));
  add("/swarm reviews", reviewsBlocks(reviews.snapshot.prs, reviews.drafts, reviews.running?.reviews));
  add(
    "/swarm status",
    statusBlocks({
      features,
      prs: prs.snapshot.prs,
      reviews: { prs: reviews.snapshot.prs, drafts: reviews.drafts },
      running: runs.running,
      costUsd: usage.total.costUsd,
    }),
  );

  // App Home, rendered exactly as it would be published.
  const homeData = await loadHomeData({ api } as any);
  for (const flash of [undefined, ":white_check_mark: Approved by you 09:41 · CORE-92"]) {
    const view = homeView(homeData, { flash, panelUrl: base });
    const hb = view.blocks as Block[];
    const name = `app home${flash ? " (with outcome line)" : ""} — ${hb.length} blocks`;
    out.push({ name, payload: view });
    errs.push(...validateBlocks(name, hb, 100));
  }

  process.stdout.write(
    `  data: ${features.length} features (${needs.length} need you), ${prs.snapshot.prs.length} PRs, ${prs.notifications.length} PR alerts, ` +
      `${reviews.snapshot.prs.length} review requests (${personal.length} personal), ${reviews.drafts.length} drafts (${ready.length} ready), ${runs.running.length} running, $${usage.total.costUsd.toFixed(2)} 24h\n`,
  );
  check(`rendered ${out.length} payloads within Block Kit limits`, errs.length === 0, errs.slice(0, 10));
  if (PRINT) {
    for (const o of out) process.stdout.write(`\n--- ${o.name}\n${JSON.stringify(o.payload, null, 2)}\n`);
  } else {
    const homeOut = out.find((o) => o.name.startsWith("app home"));
    if (homeOut) process.stdout.write(`  ${homeOut.name}\n`);
    const sample = out.find((o) => o.name.startsWith("draft card")) ?? out[0];
    if (sample) process.stdout.write(`\n  sample — ${sample.name}:\n${JSON.stringify(sample.payload, null, 2).split("\n").map((l) => `    ${l}`).join("\n")}\n`);
    process.stdout.write("\n  (run with --print to see every payload; paste into https://app.slack.com/block-kit-builder to preview)\n");
  }
}

await offline();
if (!OFFLINE) await live();
process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
