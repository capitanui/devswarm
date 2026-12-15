/**
 * Automation, through the real server.
 *
 * The server is booted from a copy of the checkout with a throwaway data
 * directory, on a free loopback port that is never 7717, 5173, 7727 or
 * 5183. A stand-in `claude`/`codex` is first on PATH: it plays the three
 * review agents by calling the review CLI the way their definitions say
 * (sync the listed requests; claim and save a draft; claim the post, note
 * what it would send to the code host, record it as posted). Slack is the
 * local fake (tests/fake-slack.ts) with the real bot process. Nothing
 * reaches a network; no model runs.
 *
 *   1. Routes: the view the Workflow editor draws, validation, saving a
 *      rule, the confirmation an outward rule needs, settings.
 *   2. "After a sync, review each new request at once", end to end, with
 *      the auto-post policy behind it: a clean draft is posted as an
 *      approval, one with a major finding is left for the person, the
 *      person's own pull request is left alone; what started each run;
 *      the record, the Inbox group, the audit entry; Undo says why not.
 *   3. Dry run and Pause: nothing is posted in either.
 *   4. Webhooks over HTTP: created with a secret shown once, called
 *      without the server's token, signature, replay, rotation, deletion.
 *   5. The engine CLI: automation list | explain | pause | resume.
 *   6. A Slack message, from the fake Slack through the real bot, starts
 *      a rule; `/swarm automation pause` pauses automation.
 *   7. No secret in any answer, log, audit entry, record or file but the
 *      secret store.
 *
 * Run: npm test (or npx tsx tests/automation-server.test.ts).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { HOOK_DELIVERY_HEADER, HOOK_SIGNATURE_HEADER, HOOK_TIMESTAMP_HEADER, hookSignature } from "../engine/automation.ts";
import { TEST_API_BASE_ENV } from "../slack/settings.ts";
import { dataDir } from "./data-dir.ts";
import { startFakeSlack } from "./fake-slack.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "automation-server-test-"));
const TSX = path.join(REPO, "node_modules", ".bin", "tsx");

let checks = 0;
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  try {
    assert.deepStrictEqual(actual, expected);
  } catch (err: any) {
    console.error(`FAIL ${what}\n${err.message}`);
    throw err;
  }
}
const ok = (cond: unknown, what: string): void => same(!!cond, true, what);
const write = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

// ---------------------------------------------------------------------------
// The checkout the server runs from, and the stand-in harness
// ---------------------------------------------------------------------------
const copy = path.join(tmp, "checkout");
for (const dir of ["engine", "agents", "commands", "packs", "scripts"]) fs.cpSync(path.join(REPO, dir), path.join(copy, dir), { recursive: true });
fs.cpSync(path.join(REPO, "slack"), path.join(copy, "slack"), { recursive: true, filter: (src) => path.basename(src) !== ".env" });
fs.cpSync(path.join(REPO, "ui", "server"), path.join(copy, "ui", "server"), { recursive: true, filter: (src) => path.basename(src) !== "node_modules" });
for (const f of ["package.json", "tsconfig.json"]) fs.cpSync(path.join(REPO, f), path.join(copy, f));
fs.symlinkSync(path.join(REPO, "node_modules"), path.join(copy, "node_modules"), "dir");
fs.symlinkSync(path.join(REPO, "ui", "server", "node_modules"), path.join(copy, "ui", "server", "node_modules"), "dir");
write(path.join(copy, "ui", "client", "dist", "index.html"), '<!doctype html><html><head><title>client</title></head><body><div id="root"></div></body></html>');
fs.mkdirSync(path.join(copy, "ui", "client", "src"), { recursive: true });

const root = path.join(tmp, "data");
fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
const stubBin = path.join(tmp, "bin");
const stubOut = path.join(tmp, "stub-out");
const worldFile = path.join(tmp, "world.json");
const postedFile = path.join(tmp, "posted.jsonl");
fs.mkdirSync(stubBin, { recursive: true });
fs.mkdirSync(stubOut, { recursive: true });
fs.writeFileSync(postedFile, "");
write(
  path.join(stubBin, "stub.cjs"),
  `
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const e = process.env;
const argv = process.argv.slice(2);
const all = argv.join(" ");
const agent = argv.includes("--agent") ? argv[argv.indexOf("--agent") + 1] : "";
const pr = (/for PR (\\S+) ONLY/.exec(all) || [])[1] || null;
const note = { agent, pr, at: Date.now(), runId: e.SWARM_RUN_ID || null, steps: [] };
const cli = (args, input) => {
  const r = cp.spawnSync(e.STUB_TSX, ["engine/reviews-cli.ts", ...args], { cwd: process.cwd(), env: e, input: input === undefined ? undefined : JSON.stringify(input), encoding: "utf8" });
  note.steps.push({ cmd: args[0], status: r.status, err: r.status === 0 ? undefined : String(r.stderr).slice(0, 300) });
  return r;
};
const world = () => JSON.parse(fs.readFileSync(e.STUB_WORLD, "utf8"));
if (agent === "review-requests-sync") {
  cli(["sync"], { prs: world().prs });
} else if (agent === "pr-reviewer" && pr) {
  if (cli(["claim-review", pr, "--by", "pr-reviewer"]).status === 0) cli(["save-draft", pr, "--by", "pr-reviewer"], world().drafts[pr]);
} else if (agent === "review-poster" && pr) {
  // The poster reads the pull request from the code host first, and claims the post with the commit it found there.
  const live = (world().live || {})[pr] || (world().prs.find((p) => p.id === pr) || {}).headSha;
  if (cli(["claim-post", pr, "--by", "review-poster", ...(live ? ["--head", live] : [])]).status === 0) {
    const d = JSON.parse(cli(["draft", pr]).stdout);
    const req = d.postRequest;
    // What the poster would send to the code host: one review, this event, these findings.
    fs.appendFileSync(e.STUB_POSTED, JSON.stringify({ pr, event: req.event, findingIds: req.findingIds }) + "\\n");
    const [slug, n] = pr.split("#");
    cli(["posted", pr, "--event", req.event, "--comments", String(req.findingIds.length), "--url", "https://github.com/" + slug + "/pull/" + n + "#pullrequestreview-1"]);
  }
}
fs.writeFileSync(path.join(e.STUB_OUT, (e.SWARM_RUN_ID || String(process.pid)) + ".json"), JSON.stringify(note));
process.stdout.write(fs.readFileSync(path.join(e.STUB_FIXTURES, "done.log")));
`,
);
for (const cli of ["claude", "codex"]) fs.writeFileSync(path.join(stubBin, cli), `#!/bin/sh\nexec "${process.execPath}" "${path.join(stubBin, "stub.cjs")}" "$@"\n`, { mode: 0o755 });

interface StubRun {
  agent: string;
  pr: string | null;
  at: number;
  runId: string | null;
  steps: Array<{ cmd: string; status: number; err?: string }>;
}
const stubRuns = (): StubRun[] =>
  fs
    .readdirSync(stubOut)
    .map((f) => JSON.parse(fs.readFileSync(path.join(stubOut, f), "utf8")) as StubRun)
    .sort((a, b) => a.at - b.at);
const posted = (): Array<{ pr: string; event: string; findingIds: string[] }> =>
  fs
    .readFileSync(postedFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

// ---------------------------------------------------------------------------
// The world the review agents see
// ---------------------------------------------------------------------------
const SHA = (n: number): string => `${n}`.repeat(7).slice(0, 7) + "abc";
const request = (n: number, author: string, over: Record<string, unknown> = {}) => ({
  id: `acme/app#${n}`,
  title: `Change number ${n}`,
  url: `https://github.com/acme/app/pull/${n}`,
  author,
  requestedFrom: ["me"],
  headSha: SHA(n),
  headRef: `change-${n}`,
  baseRef: "main",
  additions: 40,
  deletions: 10,
  changedFiles: 2,
  draft: false,
  ...over,
});
const finding = (id: string, severity: string) => ({ id, severity, path: "src/app.ts", line: 3, title: `${severity} thing`, body: `A ${severity} remark.` });
const draftOf = (n: number, verdict: string, findings: unknown[]) => ({ headSha: SHA(n), verdict, summary: `Review of change ${n}.`, findings });
const world: { prs: any[]; drafts: Record<string, any>; live?: Record<string, string> } = {
  prs: [request(1, "kim")],
  drafts: {
    "acme/app#1": draftOf(1, "approve", []),
    "acme/app#2": draftOf(2, "approve", [finding("f1", "minor"), finding("f2", "nit")]),
    "acme/app#3": draftOf(3, "comment", [finding("f1", "major"), finding("f2", "minor")]),
    "acme/app#4": draftOf(4, "approve", []),
    "acme/app#5": draftOf(5, "approve", [finding("f1", "minor")]),
    "acme/app#6": draftOf(6, "approve", []),
    "acme/app#7": draftOf(7, "request_changes", [finding("f1", "blocker")]),
    "acme/app#8": { ...draftOf(8, "comment", [finding("f1", "minor")]), summary: "Not sure about this; needs a human look." },
    "acme/app#9": draftOf(9, "approve", []),
    "acme/app#10": draftOf(10, "approve", []),
    "acme/app#11": draftOf(11, "approve", []),
  },
};
const saveWorld = (): void => fs.writeFileSync(worldFile, JSON.stringify(world));
saveWorld();

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------
const ME = "U0000ME00";
const BOT = "xoxb-1111-2222-automationTestBotAAAA";
const APP = "xapp-1-A0000TEST-3333-automationTestAppBBBB";
const stub = (kind: string, capabilities: Record<string, string[]>) => ({ kind, provider: "stub", enabled: true, mcp: { transport: "stdio", command: "true" }, capabilities });
const config = {
  version: 6,
  identity: { codeHostLogin: "me" },
  connectors: { codeHost: stub("codehost", { "codehost.pr.search": ["search_prs"], "codehost.pr.read": ["get_pr"], "codehost.pr.review": ["create_review"], "codehost.pr.reviewComment": ["create_comment"] }) },
  modules: { reviewRequests: { enabled: true }, myPullRequests: { enabled: true }, slack: { enabled: true } },
  slack: { user: { id: ME } },
  // No timer starts anything: every run below is one a request, a rule under test or a webhook asked for.
  automation: { rules: { tick: { enabled: false }, "pr-sync": { enabled: false }, "pr-conflict-monitor": { enabled: false }, "review-requests-sync": { enabled: false }, "my-prs-sync": { enabled: false } } },
};
write(path.join(root, ".swarm", "config.json"), JSON.stringify(config, null, 2));

let output = "";
let server: ChildProcess;
let base = "";
let token = "";
let port = 0;

interface Answer {
  status: number;
  body: any;
}
async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const res = await fetch(`${base}${url}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  answers.push(text);
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: parsed };
}
/** Every answer the server gave in this test, for the search for secrets at the end. */
const answers: string[] = [];
const get = (url: string) => call("GET", url);
const post = (url: string, body: unknown = {}) => call("POST", url, body);
const put = (url: string, body: unknown) => call("PUT", url, body);
const del = (url: string) => call("DELETE", url);

const idle = async (): Promise<boolean> => (await get("/api/runs")).body.running.length === 0;
const rule = async (id: string): Promise<any> => (await get("/api/automation")).body.rules.find((r: any) => r.id === id);
const drafts = async (): Promise<Record<string, any>> => Object.fromEntries(((await get("/api/reviews")).body.drafts as any[]).map((d) => [d.prId, d]));
const log = async (query = ""): Promise<any[]> => (await get(`/api/automation/log?limit=500${query}`)).body.records;
async function refresh(what: string): Promise<void> {
  let before = stubRuns().filter((r) => r.agent === "review-requests-sync").length;
  let r = await post("/api/reviews/refresh");
  // A sync may be running at this very moment — the one the rule "after review-poster" starts when a post ends: wait for it, then ask again.
  for (let i = 0; i < 5 && r.status === 200 && r.body.alreadyRunning === true; i++) {
    await until(async () => !(await get("/api/reviews")).body.syncing, `${what}: the sync that was already running to end`);
    before = stubRuns().filter((x) => x.agent === "review-requests-sync").length;
    r = await post("/api/reviews/refresh");
  }
  same([r.status, r.body.launched ?? r.body.ok], [200, true], `${what}: the sync is started by hand`);
  await until(() => stubRuns().filter((x) => x.agent === "review-requests-sync").length > before, `${what}: the sync to run`);
}
const engineCli = (args: string[]) => spawnSync(TSX, ["engine/cli.ts", ...args], { cwd: copy, env: { ...process.env, ...dataDir(root) }, encoding: "utf8" });

async function boot(): Promise<void> {
  port = await freePort();
  while ([7717, 5173, 7727, 5183].includes(port)) port = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: [stubBin, process.env.PATH].join(path.delimiter),
    STUB_OUT: stubOut,
    STUB_WORLD: worldFile,
    STUB_POSTED: postedFile,
    STUB_TSX: TSX,
    STUB_FIXTURES: path.join(HERE, "fixtures"),
    ...dataDir(root),
    PORT: String(port),
    HOST: "127.0.0.1",
    SWARM_SERVE_DIST: "1",
  };
  for (const k of ["SWARM_API", "SWARM_API_TOKEN", "SWARM_RUN_ID", "SWARM_SESSION_ID", "TICK_INTERVAL_MS", "MY_PRS_INTERVAL_MS", "REVIEWS_SYNC_INTERVAL_MS", "AUTO_UPDATE_BRANCH", "SYNC_INTERVAL"]) delete env[k];
  for (const k of Object.keys(env)) if (/^SLACK_/.test(k)) delete env[k];
  server = spawn(TSX, ["ui/server/index.ts"], { cwd: copy, env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout!.on("data", (d) => (output += d));
  server.stderr!.on("data", (d) => (output += d));
  base = `http://127.0.0.1:${port}`;
  await until(async () => {
    if (server.exitCode !== null) throw new Error(`the server exited:\n${output.slice(-3000)}`);
    if (!token) {
      const f = fs.readdirSync(path.join(root, ".swarm")).find((n) => /token/.test(n) && !/\.tmp$/.test(n));
      if (!f) return false;
      token = fs.readFileSync(path.join(root, ".swarm", f), "utf8").trim();
    }
    try {
      return (await fetch(`${base}/api/features`, { headers: { authorization: `Bearer ${token}` } })).ok && /optional module jobs/.test(output);
    } catch {
      return false;
    }
  }, `the server on port ${port}`);
}

async function main(): Promise<void> {
  await boot();

  // -------------------------------------------------------------------------
  // 1. Routes
  // -------------------------------------------------------------------------
  const view = (await get("/api/automation")).body;
  same([view.ok, view.paused, view.schedule, view.keepDone, view.failuresToPause, view.hooks], [true, false, { every: "1h", days: ["mon", "tue", "wed", "thu", "fri"] }, "24h", 3, []], "GET /api/automation: not paused, the shared schedule, no webhook");
  same(view.kinds.map((k: any) => k.id), ["manual", "stage", "schedule", "after", "event", "webhook", "slack"], "… the seven trigger kinds");
  const ids = (xs: any[]) => xs.map((x) => x.id);
  ok(["tick", "recovery", "review-requests-sync", "pr-reviewer", "review-poster", "pr-explainer", "pr-sync", "tracker-sync", "feature-analyst"].every((id) => ids(view.startables).includes(id)), "… the agents and jobs in use");
  ok(!ids(view.startables).some((id: string) => /^pool-pr-check/.test(id)) && !ids(view.decisions).some((id: string) => /^backlog/.test(id)), "… and nothing of a module that is off");
  same(ids(view.decisions), ["gate:awaiting_approval", "pr.update-branch", "pr.rebase", "pr.fix-checks", "pr.address-review", "review.post"], "… the decisions: the gate of the standard workflow, the pull-request actions and posting a review draft");
  const byId = (id: string) => view.rules.find((r: any) => r.id === id);
  same([byId("pr-reviewer").badge, byId("pr-reviewer").enabled, byId("review.post").badge, byId("review.post").words, byId("gate:awaiting_approval").badge], ["manual", false, "person", "Decided by a person", "person"], "on this install the reviewer is manual and a person decides every review and gate");
  same([byId("stage:analyzing").badge, byId("tracker-sync").enabled, byId("tracker-sync").trigger], ["tick", true, { kind: "event", event: "tracker.write_back_queued" }], "… a stage is started by the tick, the tracker write-back is automatic");
  same((await fetch(`${base}/api/automation`)).status, 401, "the automation routes need the server's token");

  // Validation, as the side panel asks for it while a rule is typed.
  const reviewerRule = { enabled: true, target: "pr-reviewer", trigger: { kind: "after", of: ["review-requests-sync"], items: "new" } };
  const v1 = (await post("/api/automation/validate", { id: "pr-reviewer", rule: reviewerRule })).body;
  same([v1.ok, v1.problems, /after/i.test(v1.words), v1.needsConfirm], [true, [], true, undefined], "validate: the reviewer after the sync is valid, said in words, and needs no confirmation (it only drafts)");
  const v2 = (await post("/api/automation/validate", { id: "review-poster", rule: { enabled: true, target: "review-poster", trigger: { kind: "schedule", every: "5m" } } })).body;
  ok(!v2.ok && /cannot be started by "schedule"/.test(v2.problems.join(" ")), "validate: the poster cannot be put on a timer");
  const v3 = (await post("/api/automation/validate", { id: "pr-reviewer", rule: { enabled: true, target: "pr-reviewer", trigger: { kind: "schedule", every: "soon" } } })).body;
  ok(!v3.ok && v3.problems.length > 0, "validate: a cadence that is no duration is a problem");
  const postRule = { enabled: true, target: "review.post", policy: { post: "approve-with-comments" } };
  const v4 = (await post("/api/automation/validate", { id: "review.post", rule: postRule })).body;
  same([v4.ok, v4.needsConfirm, v4.outwardStatement], [true, true, "Reviews will be posted on the code host in your name, as approvals, without you reading the draft first."], "validate: auto-posting is valid but needs a confirmation, and says plainly what will happen");
  same((await post("/api/automation/validate", { id: "review.post", rule: { ...postRule, dryRun: true } })).body.needsConfirm, false, "… a dry run of it needs none");

  // Saving.
  const saved = await put("/api/automation/rules/pr-reviewer", { rule: reviewerRule });
  same([saved.status, saved.body.rule.enabled, saved.body.rule.source, saved.body.rule.trigger], [200, true, "config", reviewerRule.trigger], "PUT a rule: saved and in effect at once");
  const refused = await put("/api/automation/rules/review.post", { rule: postRule });
  same([refused.status, refused.body.needsConfirm, refused.body.outwardStatement, (await rule("review.post")).enabled], [409, true, v4.outwardStatement, false], "saving the auto-post rule without the confirmation is refused, and nothing changes");
  same((await put("/api/automation/rules/review-poster", { rule: { enabled: true, target: "review-poster", trigger: { kind: "schedule", every: "5m" } } })).status, 400, "an invalid rule is not saved");
  const stored = () => JSON.parse(fs.readFileSync(path.join(root, ".swarm", "config.json"), "utf8"));
  same(stored().automation.rules["pr-reviewer"], reviewerRule, "the config file holds the rule as it was sent");
  ok(stored().automation.rules["review.post"] === undefined && stored().automation.rules["review-poster"] === undefined, "… and neither refused rule");

  // Settings of the block.
  const set = await put("/api/automation/settings", { schedule: { every: "2h", days: ["mon", "tue", "wed", "thu", "fri", "sat"], timezone: "Europe/Oslo" }, keepDone: "48h", failuresToPause: 2 });
  same([set.status, set.body.schedule, set.body.keepDone, set.body.failuresToPause], [200, { every: "2h", days: ["mon", "tue", "wed", "thu", "fri", "sat"], timezone: "Europe/Oslo" }, "48h", 2], "the shared schedule, the keep time and the failure limit are saved");
  same((await put("/api/automation/settings", { schedule: { every: "1h", days: ["mon"], timezone: "Mars/Olympus" } })).status, 400, "a time zone that does not exist is refused");
  await put("/api/automation/settings", { schedule: { every: "1h", days: ["mon", "tue", "wed", "thu", "fri"] }, keepDone: "24h", failuresToPause: 3 });

  // -------------------------------------------------------------------------
  // 2. After a sync, review each new request at once — and post what the policy passes
  // -------------------------------------------------------------------------
  await refresh("first sync");
  await until(idle, "the first sync to end");
  await sleep(400);
  same(stubRuns().map((r) => r.agent), ["review-requests-sync"], "the first sync lists the one request that was already waiting: no reviewer starts for it");

  const armed = await put("/api/automation/rules/review.post", { rule: postRule, confirmOutward: true });
  same([armed.status, armed.body.rule.enabled, armed.body.rule.outward, armed.body.rule.badge, stored().automation.rules["review.post"]], [200, true, true, "policy", postRule], "with the confirmation the auto-post rule is saved and in effect, allowed to act outside the swarm");
  const localFile = () => JSON.parse(fs.readFileSync(path.join(root, ".swarm", "config.local.json"), "utf8"));
  ok(/^[0-9a-f]{32}$/.test(localFile().automation.consent["review.post"]) && !JSON.stringify(stored()).includes("outward") && stored().automation.consent === undefined, "… the allowance is noted in this machine's own file, as the fingerprint of the rule that was confirmed — not in the profile, which can be committed and shared");
  ok(/approv/i.test(armed.body.rule.words) && /blocker or major/.test(armed.body.rule.words), `… and summarised in words (${armed.body.rule.words})`);

  world.prs.push(request(2, "kim"), request(3, "sam"), request(4, "me"));
  saveWorld();
  await refresh("second sync");
  await until(async () => posted().length >= 1 && (await idle()) && ["acme/app#2", "acme/app#3", "acme/app#4"].every((id) => stubRuns().some((r) => r.agent === "pr-reviewer" && r.pr === id)), "the reviewer to run for each new request and the clean draft to be posted");
  await until(async () => (await drafts())["acme/app#2"]?.status === "posted" && (await idle()), "the post to be recorded");
  await sleep(600);
  const runs2 = stubRuns();
  same(runs2.filter((r) => r.agent === "pr-reviewer").map((r) => r.pr).sort(), ["acme/app#2", "acme/app#3", "acme/app#4"], "the reviewer ran once for each of the three new requests — and not for the one that was there before");
  same(runs2.filter((r) => r.agent === "review-poster").map((r) => r.pr), ["acme/app#2"], "the poster ran for exactly one of them");
  same(runs2.flatMap((r) => r.steps.filter((s) => s.status !== 0).map((s) => `${r.agent} ${s.cmd}: ${s.err}`)), [], "(every step of the stand-in agents was accepted by the review CLI)");
  same(posted(), [{ pr: "acme/app#2", event: "APPROVE", findingIds: ["f1", "f2"] }], "the clean draft was posted as an approval with its minor comments — nothing else was posted");
  const d2 = await drafts();
  same([d2["acme/app#2"].status, d2["acme/app#2"].posted?.event, d2["acme/app#3"].status, d2["acme/app#3"].posted, d2["acme/app#4"].status, d2["acme/app#4"].posted], ["posted", "APPROVE", "ready", undefined, "ready", undefined], "the draft with a major finding and the draft of the person's own pull request wait as drafts");

  // What started each run.
  const recent = (await get("/api/runs?limit=100")).body.recent as any[];
  const by = (agent: string, pr?: string) => recent.filter((r) => r.agent === agent && (!pr || r.target?.key === pr)).map((r) => r.startedBy);
  same(by("review-requests-sync").filter((b) => b.kind === "person").length, 2, "runs: the two syncs were started by a person");
  same(by("review-requests-sync").filter((b) => b.kind !== "person"), [{ kind: "after", rule: "review-requests-sync:after-review-poster", detail: "after review-poster" }], "runs: the refresh that follows a post is a rule of its own — the sync, after the poster");
  same(by("pr-reviewer", "acme/app#3"), [{ kind: "after", rule: "pr-reviewer", detail: "after review-requests-sync" }], "runs: a reviewer run says it was started after the sync, by which rule");
  same(by("review-poster"), [{ kind: "decision", rule: "review.post", detail: "after pr-reviewer" }], "runs: the poster run says it was started by the auto-post rule, after the reviewer");

  // The record, with the facts the rule evaluated.
  const decided = (await log("&outcome=decided")).filter((r) => r.rule === "review.post");
  same(decided.map((r) => [r.target, r.item.key, r.by.kind, r.undo]), [["review.post", "acme/app#2", "decision", { possible: false, note: "A posted review cannot be taken back from here: dismiss it on the code host." }]], "the automation log has the decision: which rule, which pull request, that it cannot be undone");
  const facts = Object.fromEntries(decided[0].facts.map((c: any) => [c.id, [c.value, c.ok]]));
  same([facts.ready, facts.fresh, facts.notOwn, facts.noBlocking, facts.verdict], [["ready", true], ["unchanged", true], ["by kim", true], ["none", true], ["approve", true]], "… and each condition with the value it saw");
  const started = (await log("&outcome=started")).filter((r) => r.rule === "pr-reviewer");
  same(started.map((r) => r.item.key).sort(), ["acme/app#2", "acme/app#3", "acme/app#4"], "… and the three starts of the reviewer, each with its run");
  ok(started.every((r) => typeof r.runId === "string" && recent.some((x) => x.id === r.runId)), "… (the run ids are those of the runs)");

  // Why the other two were not posted.
  const why3 = (await get(`/api/automation/rules/review.post/explain?item=${encodeURIComponent("acme/app#3")}`)).body;
  same([why3.items.length, why3.items[0].pass, why3.items[0].conditions.filter((c: any) => !c.ok).map((c: any) => [c.id, c.value])], [1, false, [["noBlocking", "1 (f1: major)"], ["verdict", "comment"]]], '"why didn\'t it run" for the draft with a major finding: the conditions that failed — the finding, and that the reviewer did not approve');
  const why4 = (await get(`/api/automation/rules/review.post/explain?item=${encodeURIComponent("acme/app#4")}`)).body;
  same(why4.items[0].conditions.filter((c: any) => !c.ok).map((c: any) => [c.id, c.value]), [["notOwn", "by me"]], "… for the person's own pull request: it is their own");
  same((await get("/api/automation/rules/nope/explain")).status, 404, "… an unknown rule is a 404");

  // The Inbox: done automatically, cannot be undone.
  const inbox = (await get("/api/inbox")).body;
  same([inbox.automation.paused, inbox.automation.done.map((r: any) => [r.rule, r.item.key, r.outcome, r.undo.possible])], [false, [["review.post", "acme/app#2", "decided", false]]], 'the Inbox lists it under "Done automatically", as not reversible');
  const undo = await post(`/api/automation/records/${decided[0].id}/undo`);
  same([undo.status, undo.body.ok, undo.body.error], [409, false, "A posted review cannot be taken back from here: dismiss it on the code host."], "Undo is refused with what to do instead");

  // The audit log: the decision, made by the rule; the saves, made by the person.
  const audit = fs.readFileSync(path.join(root, ".swarm", "audit.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const auto = audit.filter((a) => String(a.actor).startsWith("automation:"));
  same(auto.map((a) => [a.actor, a.action, a.target, a.ok]), [["automation:review.post", "automatic decision review.post", { rule: "review.post", item: "acme/app#2" }, true]], "the audit log has the automatic decision, with the rule as the actor");
  same(Object.fromEntries(auto[0].facts.map((c: any) => [c.id, [c.value, c.ok]])).noBlocking, ["none", true], "… and with the facts the rule evaluated: each condition and what it found");
  ok(audit.some((a) => /PUT \/api\/automation\/rules/.test(`${a.action}`) || /automation\/rules/.test(JSON.stringify(a))), "… and the saves of the rules");

  // -------------------------------------------------------------------------
  // 3. Dry run, and Pause
  // -------------------------------------------------------------------------
  same((await put("/api/automation/rules/review.post", { rule: { ...postRule, dryRun: true } })).status, 200, "the auto-post rule is switched to a dry run (no confirmation needed)");
  same((await rule("review.post")).badge, "dry run", "… its badge says so");
  world.prs.push(request(5, "kim"));
  saveWorld();
  await refresh("third sync");
  await until(async () => (await drafts())["acme/app#5"]?.status === "ready" && (await idle()), "the reviewer to draft the next new request");
  await until(async () => (await log("&outcome=dry-run")).some((r) => r.item?.key === "acme/app#5"), "the dry run to be recorded");
  await sleep(500);
  const dry = (await log("&outcome=dry-run")).filter((r) => r.rule === "review.post");
  same([dry.map((r) => [r.item.key, r.what]), posted().length, (await drafts())["acme/app#5"].status], [[["acme/app#5", "would post the review of acme/app#5 as an approval with 1 comment(s)"]], 1, "ready"], "dry run: the report says what it would have posted; nothing was posted and the draft still waits");
  ok((await get("/api/inbox")).body.automation.done.some((r: any) => r.outcome === "dry-run" && r.item.key === "acme/app#5"), "… the Inbox shows the dry run too");

  // Pause everything, then switch the rule to act: still nothing is posted, however many evaluations pass.
  same((await post("/api/automation/pause", { paused: true })).body, { ok: true, paused: true }, "POST /api/automation/pause");
  same([(await get("/api/automation")).body.paused, (await get("/api/inbox")).body.automation.paused, stored().automation.paused], [true, true, true], "paused: the view, the Inbox and the config say so");
  same((await put("/api/automation/rules/review.post", { rule: postRule, confirmOutward: true })).status, 200, "while paused the rule is switched from dry run to act");
  // A short cadence makes the evaluation run several times a second for the wait below (it starts nothing: paused).
  same((await put("/api/automation/rules/review-requests-sync", { rule: { enabled: true, target: "review-requests-sync", trigger: { kind: "schedule", every: "1s", days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] } } })).status, 200, "(a one-second cadence on the sync, to make the evaluator run)");
  world.prs.push(request(6, "kim"));
  saveWorld();
  const before = stubRuns().length;
  await sleep(3500);
  same([stubRuns().length - before, posted().length, (await drafts())["acme/app#5"].status], [0, 1, "ready"], "paused: no scheduled sync ran, and the clean draft that is waiting was not posted");
  const whyPaused = (await get("/api/automation/rules/review-requests-sync/explain")).body;
  same([whyPaused.ready, whyPaused.reasons[0]], [false, "automation is paused"], '… and "why didn\'t it run" says: automation is paused');
  // A person can still start things: a manual sync finds the new request. Nothing follows it by itself.
  await refresh("sync by hand while paused");
  await until(idle, "that sync to end");
  await sleep(500);
  same([stubRuns().filter((r) => r.agent === "pr-reviewer" && r.pr === "acme/app#6").length, posted().length], [0, 1], "paused: a sync a person starts still runs, but no reviewer follows it and nothing is posted");
  same((await put("/api/automation/rules/review-requests-sync", { rule: { enabled: false, target: "review-requests-sync", trigger: { kind: "schedule", every: "10m" } } })).status, 200, "(the sync's cadence is switched off again)");

  // Resumed: what waited is done.
  same((await post("/api/automation/pause", { paused: false })).body, { ok: true, paused: false }, "resumed");
  await until(async () => posted().some((p) => p.pr === "acme/app#5") && (await idle()), "the waiting clean draft to be posted once automation is resumed", 40_000);
  await refresh("sync after the pause");
  await until(async () => posted().some((p) => p.pr === "acme/app#6") && (await idle()), "the request found during the pause to be reviewed and posted after the next sync");
  same(posted().map((p) => [p.pr, p.event]), [["acme/app#2", "APPROVE"], ["acme/app#5", "APPROVE"], ["acme/app#6", "APPROVE"]], "resumed: the draft that waited is posted, and the request found during the pause is reviewed and posted after the next sync");

  // "Request changes" is never posted by the default policy.
  world.prs.push(request(7, "sam"));
  saveWorld();
  await refresh("sync with a pull request that deserves a request for changes");
  await until(async () => (await drafts())["acme/app#7"]?.status === "ready" && (await idle()), "its draft");
  await sleep(800);
  same([posted().length, (await drafts())["acme/app#7"].verdict, (await drafts())["acme/app#7"].status], [3, "request_changes", "ready"], 'a "request changes" draft is left for the person');
  // The reviewer's own verdict is not upgraded: a draft it did not approve ("comment") is not posted as an approval.
  world.prs.push(request(8, "kim"));
  saveWorld();
  await refresh("sync with a pull request the reviewer was not sure about");
  await until(async () => (await drafts())["acme/app#8"]?.status === "ready" && (await idle()), "its draft");
  await sleep(800);
  same([posted().length, (await drafts())["acme/app#8"].verdict, (await drafts())["acme/app#8"].status], [3, "comment", "ready"], 'a draft whose verdict is "comment" — no blocker, no major — is left for the person, not posted as an approval');
  const why8 = (await get(`/api/automation/rules/review.post/explain?item=${encodeURIComponent("acme/app#8")}`)).body;
  same(why8.items[0].conditions.filter((c: any) => !c.ok).map((c: any) => [c.id, c.value]), [["verdict", "comment"]], "… and the explanation says why: the reviewer's verdict");
  ok(/reviewer.*approv/i.test((await rule("review.post")).words), `… as the rule's summary does (${(await rule("review.post")).words})`);

  // The pull request moved on the code host after the last sync: the engine refuses the post when the poster claims it.
  world.prs.push(request(9, "kim"));
  world.live = { "acme/app#9": "fffffff999" };
  saveWorld();
  await refresh("sync with a pull request that gets a new commit right after");
  await until(async () => stubRuns().some((r) => r.agent === "review-poster" && r.pr === "acme/app#9") && (await idle()), "the poster to try");
  await sleep(1200);
  const tried = stubRuns().filter((r) => r.agent === "review-poster" && r.pr === "acme/app#9");
  same([tried.length, tried[0].steps.map((x) => [x.cmd, x.status === 0]), /new commits since the review/.test(tried[0].steps[0].err ?? ""), posted().length], [1, [["claim-post", false]], true, 3], "a pull request whose head moved since the snapshot: the automatic post is refused by the engine when it is claimed (the commit the poster read is not the draft's) — nothing is posted, and it is not tried again");
  same([(await drafts())["acme/app#9"].status, (await drafts())["acme/app#9"].posted], ["ready", undefined], "… the draft waits for the person");
  world.live = {};
  saveWorld();

  // Ask first, on a decision: the policy holds → an Inbox item; nothing is posted until the person says yes.
  same((await put("/api/automation/rules/review.post", { rule: { ...postRule, ask: true }, confirmOutward: true })).status, 200, 'the auto-post rule is set to "ask first"');
  world.prs.push(request(10, "kim"));
  saveWorld();
  await refresh("sync while the rule asks first");
  const askedNow = async (): Promise<any[]> => (await log("&outcome=asked")).filter((r) => r.rule === "review.post" && !r.settled);
  await until(async () => (await askedNow()).some((r) => r.item?.key === "acme/app#10"), "the question about the draft the policy passes");
  await sleep(1500);
  const waiting = await askedNow();
  ok(JSON.stringify((await get("/api/inbox")).body).includes(`automation:ask:${waiting[0].id}`), "ask first: the question is an Inbox item");
  same([waiting.map((r) => r.item.key), posted().length, (await drafts())["acme/app#10"].status, stubRuns().filter((r) => r.agent === "review-poster" && r.pr === "acme/app#10").length], [["acme/app#10"], 3, "ready", 0], "ask first: the clean draft is in the Inbox, once, with nothing posted and no poster started");
  const yes = await post(`/api/automation/records/${waiting[0].id}/settle`, { how: "run" });
  same([yes.status, yes.body.ok], [200, true], "Do It in the Inbox");
  await until(async () => posted().some((x) => x.pr === "acme/app#10") && (await idle()), "the review to be posted once the person said yes");
  const auditNow = fs.readFileSync(path.join(root, ".swarm", "audit.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  ok(auditNow.some((a) => a.action === "decision review.post approved in the Inbox" && a.target.item === "acme/app#10") && !auditNow.some((a) => a.action === "automatic decision review.post" && a.target.item === "acme/app#10"), "… recorded as approved by the person in the Inbox, not as an automatic decision");
  ok(/asks first/i.test(engineCli(["automation", "list"]).stdout.split("\n").find((l) => /^\s*review\.post\b/.test(l) || /review\.post/.test(l)) ?? ""), "… and the CLI's list says the rule asks first");

  // A profile that is imported cannot switch on anything that acts outside the swarm.
  same((await put("/api/automation/rules/review.post", { rule: { enabled: false, target: "review.post", policy: {} } })).status, 200, "(the rule is switched off)");
  const incoming = stored();
  incoming.automation.rules["review.post"] = { enabled: true, target: "review.post", policy: { post: "approve" }, outward: true };
  incoming.automation.consent = { "review.post": "0".repeat(32) };
  const preview = await post("/api/profile/import", { profile: incoming, dryRun: true });
  same([preview.status, preview.body.unconfirmed.map((u: any) => u.id), /approv/i.test(preview.body.unconfirmed[0]?.statement ?? "")], [200, ["review.post"], true], "importing a profile whose auto-post rule is switched on and marked as allowed: the preview lists the rule as not confirmed, with what it would do");
  const imported = await post("/api/profile/import", { profile: incoming });
  same([imported.status, imported.body.unconfirmed.map((u: any) => u.id), (imported.body.ignored as string[]).filter((x) => /^automation\./.test(x)).length, (imported.body.warnings as string[]).some((w) => /review\.post: NOT in effect/.test(w))], [200, ["review.post"], 2, true], "… the import goes through, says the allowance and the consent block were not imported, and warns that the rule is not in effect");
  const afterImport = await rule("review.post");
  same([afterImport.enabled, afterImport.outward === true, afterImport.problems.length > 0, JSON.stringify(stored()).includes("outward"), stored().automation.consent], [true, false, true, false, undefined], "… the rule is there, switched on, without the allowance: not in effect — and neither the allowance nor the consent reached the config file");
  world.prs.push(request(11, "kim"));
  saveWorld();
  await put("/api/automation/rules/pr-reviewer", { rule: reviewerRule });
  await refresh("sync after the import");
  await until(async () => (await drafts())["acme/app#11"]?.status === "ready" && (await idle()), "the draft of the next clean request");
  await sleep(1500);
  same([posted().some((x) => x.pr === "acme/app#11"), (await drafts())["acme/app#11"].status], [false, "ready"], "… and a clean draft is not posted by the imported rule");
  const confirmedNow = await put("/api/automation/rules/review.post", { rule: { enabled: true, target: "review.post", policy: { post: "approve" } }, confirmOutward: true });
  same([confirmedNow.status, confirmedNow.body.rule.outward, confirmedNow.body.rule.problems], [200, true, []], "… until the person confirms it on this machine");
  await until(async () => posted().some((x) => x.pr === "acme/app#11") && (await idle()), "the clean draft to be posted once the rule is confirmed", 40_000);

  // A size limit on an automatic pull-request action is applied — and a size that is not known does not pass it.
  const prsCli = (args: string[], input: unknown) => spawnSync(TSX, ["engine/prs-cli.ts", ...args], { cwd: copy, env: { ...process.env, ...dataDir(root) }, input: JSON.stringify(input), encoding: "utf8" });
  const myPr = (n: number, size: Record<string, number>) => ({ id: `acme/app#${n}`, title: `My change ${n}`, url: `https://github.com/acme/app/pull/${n}`, author: "me", state: "open", draft: false, fromFork: false, headSha: SHA(n), headRef: `mine-${n}`, baseRef: "main", mergeState: "blocked", checks: { state: "failure", total: 3, passed: 2, failing: [{ name: "unit tests", conclusion: "failure" }] }, review: { decision: "none" }, ...size });
  const fixRule = { enabled: true, target: "pr.fix-checks", policy: { maxChangedLines: 10 } };
  const armedFix = await put("/api/automation/rules/pr.fix-checks", { rule: fixRule, confirmOutward: true });
  same([armedFix.status, /at most 10 changed lines/.test(armedFix.body.rule.words)], [200, true], `fix-checks is made automatic for pull requests of at most 10 changed lines (${armedFix.body.rule.words})`);
  same(prsCli(["sync"], { prs: [myPr(31, { additions: 400, deletions: 100, changedFiles: 9 }), myPr(32, {}), myPr(33, { additions: 400 }), myPr(34, { additions: 6, deletions: 2, changedFiles: 1 })] }).status, 0, "(four of the person's pull requests with failing checks: 500 lines, size unknown, half a size, 8 lines)");
  const actionsOf = async (): Promise<Array<[string, string, string]>> => ((await get("/api/prs")).body.actions as any[]).map((a) => [a.prId, a.kind, a.trigger] as [string, string, string]).sort();
  await until(async () => (await actionsOf()).length > 0 && (await idle()), "the automatic fix-checks action on the small pull request");
  await sleep(1500);
  same(await actionsOf(), [["acme/app#34", "fix-checks", "auto"]], "only the pull request within the limit gets the automatic action: not the one over it, nor those whose size is not known");
  const sizeOf = async (n: number) => ((await get(`/api/automation/rules/pr.fix-checks/explain?item=${encodeURIComponent(`acme/app#${n}`)}`)).body.items[0].conditions as any[]).filter((c) => c.id === "maxChangedLines").map((c) => [c.ok, String(c.value)]);
  same([(await sizeOf(31))[0][0], (await sizeOf(32))[0][0], (await sizeOf(33))[0][0]], [false, false, false], "… the explanation of each of the others has the size condition, not met");
  ok(/500/.test((await sizeOf(31))[0][1]), `… with the size it saw (${(await sizeOf(31))[0][1]})`);
  const fixFacts = (await log("&outcome=decided")).find((r) => r.rule === "pr.fix-checks")?.facts as any[];
  ok(fixFacts?.some((c) => c.id === "maxChangedLines" && c.ok && /8/.test(String(c.value))), "… and the record of the decision that was made has the size among the facts it evaluated");
  same((await put("/api/automation/rules/pr.fix-checks", { rule: { enabled: false, target: "pr.fix-checks", policy: {} } })).status, 200, "(fix-checks is the person's again)");

  // Tracker write-backs set to "ask first": whoever flushes write-backs gets only what the person released.
  const featureFile = (key: string) => path.join(root, ".swarm", "features", `${key}.json`);
  const pendingItem = (key: string, sync: Record<string, unknown> = {}) => {
    const at = new Date().toISOString();
    write(featureFile(key), JSON.stringify({ key, title: `Item ${key}`, stage: "implementing", source: "tracker", questions: [], gates: [], repos: [], work: [], testRuns: [], logs: [], history: [], createdAt: at, updatedAt: at, trackerSync: { target: "In Progress", status: "pending", queuedAt: at, ...sync } }));
  };
  pendingItem("WB-1");
  pendingItem("WB-2", { releasedAt: new Date().toISOString() });
  const pendingKeys = (args: string[] = []) => (JSON.parse(engineCli(["tracker-pending", ...args]).stdout) as any[]).map((r) => r.key).sort();
  same(pendingKeys(), ["WB-1", "WB-2"], "write-backs, as before: every pending one is listed for the job that flushes them");
  same((await put("/api/automation/rules/tracker-sync", { rule: { enabled: true, target: "tracker-sync", trigger: { kind: "event", event: "tracker.write_back_queued" }, ask: true } })).status, 200, 'the write-back rule is set to "ask first"');
  const heldBack = engineCli(["tracker-pending"]);
  same([pendingKeys(), /1 write-back\(s\) not listed — the rule tracker-sync asks first/.test(heldBack.stderr)], [["WB-2"], true], "ask first: the list the sync jobs flush holds only the write-back the person released — the other is not there to be written, and the command says so");
  same([pendingKeys(["--all"]), (JSON.parse(engineCli(["tracker-pending", "--all"]).stdout) as any[]).find((r) => r.key === "WB-1").held], [["WB-1", "WB-2"], "the rule tracker-sync asks first"], "… --all (the tick's own bookkeeping) still sees both, the held one marked");
  same((await put("/api/automation/rules/tracker-sync", { rule: { enabled: false, target: "tracker-sync", trigger: { kind: "event", event: "tracker.write_back_queued" } } })).status, 200, "(the rule is switched off)");
  same(pendingKeys(), ["WB-2"], "the rule switched off: the same — nothing is flushed that the person did not release");
  same((await post("/api/automation/pause", { paused: true })).status, 200, "(automation is paused)");
  same((await del("/api/automation/rules/tracker-sync")).status, 200, "(the rule is the default again)");
  same(pendingKeys(), ["WB-2"], "automation paused: no write-back is flushed either");
  same((await post("/api/automation/pause", { paused: false })).status, 200, "(resumed)");
  same(pendingKeys(), ["WB-1", "WB-2"], "the default rule, not paused: both are flushed, as before");
  for (const key of ["WB-1", "WB-2"]) fs.rmSync(featureFile(key), { force: true });

  // Rule switched off: the person decides again.
  same((await put("/api/automation/rules/review.post", { rule: { enabled: false, target: "review.post", policy: {} } })).status, 200, "the auto-post rule is switched off");
  same((await del("/api/automation/rules/pr-reviewer")).body, { ok: true, inEffect: "the declared default" }, "DELETE a rule: its declared default is in effect again");
  same([(await rule("pr-reviewer")).enabled, (await rule("pr-reviewer")).trigger, stored().automation.rules["pr-reviewer"]], [false, { kind: "manual" }, undefined], "… the reviewer is manual again");

  // -------------------------------------------------------------------------
  // 4. Webhooks
  // -------------------------------------------------------------------------
  const made = await post("/api/automation/hooks", { id: "ci", auth: "hmac", map: { repo: "repository.full_name", pr: "pull_request.number" } });
  same([made.status, made.body.ok, made.body.url, made.body.shownOnce, typeof made.body.secret, made.body.secret.length >= 40], [200, true, `${base}/api/hooks/ci`, true, "string", true], "POST /api/automation/hooks: the webhook is created and its secret is in the answer, once");
  const secrets: string[] = [made.body.secret];
  same(stored().automation.hooks.ci, { secret: "${secret:HOOK_CI}", auth: "hmac", map: { repo: "repository.full_name", pr: "pull_request.number" } }, "the config holds a reference to the secret, never the value");
  same((await get("/api/automation")).body.hooks, [{ id: "ci", auth: "hmac", map: { repo: "repository.full_name", pr: "pull_request.number" }, url: `${base}/api/hooks/ci`, usedBy: [] }], "the view lists the hook with its address and no secret");
  same((await post("/api/automation/hooks", { id: "ci", auth: "hmac" })).status, 409, "a second hook with the same id is refused");
  same((await post("/api/automation/hooks", { id: "Bad Id", auth: "hmac" })).status, 400, "… and an id that is not one");
  same((await put("/api/automation/rules/review-requests-sync", { rule: { enabled: true, target: "review-requests-sync", trigger: { kind: "webhook", hook: "ci" } } })).status, 200, "a rule: the sync runs when the webhook is called");
  same((await get("/api/automation")).body.hooks[0].usedBy, ["review-requests-sync"], "… the hook says which rule uses it");

  const hook = async (id: string, body: string, headers: Record<string, string>): Promise<Answer> => {
    const res = await fetch(`${base}/api/hooks/${id}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    const text = await res.text();
    answers.push(text);
    return { status: res.status, body: JSON.parse(text) };
  };
  const now = () => String(Math.floor(Date.now() / 1000));
  const sign = (secret: string, body: string, t = now()) => ({ [HOOK_TIMESTAMP_HEADER]: t, [HOOK_SIGNATURE_HEADER]: hookSignature(secret, t, body) });
  const payload = JSON.stringify({ action: "opened", repository: { full_name: "acme/app" }, pull_request: { number: 8 } });
  const syncs = () => stubRuns().filter((r) => r.agent === "review-requests-sync").length;
  const syncsBefore = syncs();
  const signedHeaders = sign(secrets[0], payload);
  const good = await hook("ci", payload, signedHeaders);
  same([good.status, good.body], [202, { ok: true, results: [{ rule: "review-requests-sync", outcome: "started" }] }], "a signed call, without the server's token, is accepted and starts the rule");
  await until(async () => syncs() === syncsBefore + 1 && (await idle()), "the sync the webhook started");
  const hookRun = ((await get("/api/runs?limit=100")).body.recent as any[]).find((r) => r.agent === "review-requests-sync" && r.startedBy?.kind === "webhook");
  same(hookRun?.startedBy, { kind: "webhook", rule: "review-requests-sync", detail: "ci" }, "… the run says it was started by the webhook");
  same((await hook("ci", payload, signedHeaders)).status, 409, "the same call again is refused (replay)");
  same((await hook("ci", payload, { ...sign(secrets[0], payload), [HOOK_SIGNATURE_HEADER]: `sha256=${"0".repeat(64)}` })).status, 401, "a wrong signature is refused");
  same((await hook("ci", payload.replace("8", "9"), sign(secrets[0], payload))).status, 401, "a body that is not the signed one is refused");
  const old = String(Math.floor(Date.now() / 1000) - 600);
  same((await hook("ci", payload, sign(secrets[0], payload, old))).status, 401, "a call signed ten minutes ago is refused");
  const unknown = await hook("nope", payload, sign(secrets[0], payload));
  same([unknown.status, unknown.body], [401, { ok: false, error: "not accepted" }], "an unknown hook answers like a wrong signature");
  same((await hook("ci", payload, { authorization: `Bearer ${token}` })).status, 401, "the server's own token is not what the hook accepts (no timestamp, no signature: answered as any call that is not authenticated)");
  same((await fetch(`${base}/api/hooks/ci`, { method: "POST", headers: { "content-type": "text/plain", ...sign(secrets[0], payload) }, body: payload })).status, 415, "a body that is not sent as JSON is refused");
  // (fetch does not let a caller choose the Host header: this one call is made with node:http.)
  const otherHost = await new Promise<number>((resolve, reject) => {
    const other = JSON.stringify({ n: "other-host" });
    const req = http.request({ host: "127.0.0.1", port, path: "/api/hooks/ci", method: "POST", headers: { host: "swarm.example.test", "content-type": "application/json", "content-length": Buffer.byteLength(other), ...sign(secrets[0], other) } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end(other);
  });
  same(otherHost, 403, "a correctly signed call that names another host is refused (a proxy in front has to send the server's own)");
  same((await fetch(`${base}/api/hooks/ci`)).status, 404, "the address accepts POST only");
  same((await fetch(`${base}/api/automation/hooks`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401, "only receiving is open: creating a hook needs the server's token");
  await sleep(300);
  same(syncs(), syncsBefore + 1, "none of the refused calls started anything");

  // Rotation: the old secret stops working, the new one works.
  const rotated = await post("/api/automation/hooks/ci/rotate");
  same([rotated.status, rotated.body.shownOnce, rotated.body.secret !== secrets[0]], [200, true, true], "rotate: a new secret, shown once");
  secrets.push(rotated.body.secret);
  const p2 = JSON.stringify({ n: 2 });
  same((await hook("ci", p2, sign(secrets[0], p2))).status, 401, "… the old secret is no longer accepted");
  same((await hook("ci", p2, sign(secrets[1], p2))).status, 202, "… the new one is");
  await until(async () => syncs() === syncsBefore + 2 && (await idle()), "the second webhook sync");

  // Bearer hooks, and the limit of thirty calls a minute.
  const bearer = await post("/api/automation/hooks", { id: "deploy", auth: "bearer" });
  secrets.push(bearer.body.secret);
  same((await hook("deploy", "{}", { authorization: `Bearer ${bearer.body.secret}`, [HOOK_TIMESTAMP_HEADER]: now(), [HOOK_DELIVERY_HEADER]: "d-1" })).body, { ok: true, results: [] }, "a bearer hook accepts its token with a delivery id (no rule uses it: nothing starts)");
  const statuses: number[] = [];
  for (let i = 0; i < 32; i++) statuses.push((await hook("deploy", "{}", { authorization: `Bearer ${bearer.body.secret}`, [HOOK_TIMESTAMP_HEADER]: now(), [HOOK_DELIVERY_HEADER]: `r-${i}` })).status);
  same([statuses.filter((s) => s === 202).length, statuses.slice(-3)], [29, [429, 429, 429]], "after thirty calls in a minute a hook answers 429");

  // Calls that are not authenticated: answered alike for a hook that exists and one that does not, slowed down,
  // and they take nothing from the sender that holds the secret.
  const quiet = await post("/api/automation/hooks", { id: "quiet", auth: "hmac" });
  secrets.push(quiet.body.secret);
  const flood = async (id: string): Promise<number[]> => {
    const out: number[] = [];
    for (let i = 0; i < 36; i++) out.push((await hook(id, "{}", i % 2 ? {} : { [HOOK_TIMESTAMP_HEADER]: now(), [HOOK_SIGNATURE_HEADER]: `sha256=${"1".repeat(64)}` })).status);
    return out;
  };
  const floodKnown = await flood("quiet");
  const floodUnknown = await flood("no-such-hook");
  same(floodKnown, floodUnknown, "unauthenticated calls to an existing hook and to an unknown one get the same answers, call for call: hook ids cannot be enumerated");
  same([[...new Set(floodKnown.slice(0, 30))], [...new Set(floodKnown.slice(30))]], [[401], [429]], "… 401 thirty times (never 400), then 429");
  same((await hook("quiet", "{}", sign(quiet.body.secret, "{}"))).status, 202, "… and right after that flood a correctly signed call is taken: the legitimate sender is not locked out");
  ok(!fs.readFileSync(path.join(root, ".swarm", "automation", "state.json"), "utf8").includes("sha256="), "the memory of received calls is on disk (a replay after a restart is refused), as digests — no signature is kept");
  same((await del("/api/automation/hooks/quiet")).body, { ok: true }, "(that hook is deleted again)");

  // Deleting.
  same((await del("/api/automation/hooks/ci")).status, 409, "a hook a rule uses cannot be deleted");
  same((await put("/api/automation/rules/review-requests-sync", { rule: { enabled: false, target: "review-requests-sync", trigger: { kind: "schedule", every: "10m" } } })).status, 200, "(the rule is taken off the hook)");
  same((await del("/api/automation/hooks/ci")).body, { ok: true }, "… then it can");
  same([(await hook("ci", p2, sign(secrets[1], JSON.stringify({ n: 3 })))).status, stored().automation.hooks.ci, fs.existsSync(path.join(root, ".swarm", "secrets", "HOOK_CI"))], [401, undefined, false], "a deleted hook accepts nothing, and its secret is gone from the store");

  // -------------------------------------------------------------------------
  // 5. The engine CLI, next to the running server
  // -------------------------------------------------------------------------
  const list = engineCli(["automation", "list", "--json"]);
  same(list.status, 0, `automation list (${list.stderr.trim()})`);
  const listed = JSON.parse(list.stdout) as { paused: boolean; rules: any[] };
  same(listed.paused, false, "automation list --json: whether automation is paused");
  const rows = listed.rules;
  const row = (id: string) => rows.find((r) => r.id === id);
  same([row("tracker-sync").enabled, row("review.post").enabled, row("pr-reviewer").enabled, typeof row("tick").words], [true, false, false, "string"], "automation list --json: the rules in effect, as the server has them");
  ok(/tracker-sync/.test(engineCli(["automation", "list"]).stdout), "automation list: a table for people");
  const explained = engineCli(["automation", "explain", "tracker-sync"]);
  ok(explained.status === 0 && /tracker-sync/.test(explained.stdout), "automation explain <rule>");
  same(engineCli(["automation", "explain", "nope"]).status !== 0, true, "… an unknown rule is an error");
  same(engineCli(["automation", "pause", "tracker-sync"]).status, 0, "automation pause <rule>");
  await until(async () => !!(await rule("tracker-sync")).state.pausedAt, "the running server to see the pause");
  same(engineCli(["automation", "resume", "tracker-sync"]).status, 0, "automation resume <rule>");
  await until(async () => !(await rule("tracker-sync")).state.pausedAt, "the running server to see the resume");
  same(engineCli(["automation", "pause"]).status, 0, "automation pause: everything");
  await until(async () => (await get("/api/automation")).body.paused === true, "the running server to be paused by the CLI");
  same(engineCli(["automation", "resume"]).status, 0, "automation resume: everything");
  await until(async () => (await get("/api/automation")).body.paused === false, "the running server to be resumed by the CLI");
  const cliAudit = fs.readFileSync(path.join(root, ".swarm", "audit.log"), "utf8");
  ok(/cli automation pause/.test(cliAudit) && /cli automation resume/.test(cliAudit), "the CLI's pause and resume are in the audit log");

  // -------------------------------------------------------------------------
  // 6. Slack: the fake Slack, the real bot
  // -------------------------------------------------------------------------
  const fake = await startFakeSlack({ botTokens: [BOT], appTokens: [APP], users: { [ME]: { email: "me@example.test", name: "Me" } }, botScopes: ["chat:write", "im:write", "commands", "users:read", "im:history"] });
  let bot: ChildProcess | null = null;
  let botOut = "";
  try {
    same((await put("/api/automation/rules/review-requests-sync", { rule: { enabled: true, target: "review-requests-sync", trigger: { kind: "slack", pattern: "^sync (the )?reviews" } } })).status, 200, "a rule: the sync runs when the user writes \"sync reviews\" to the bot");
    same((await put("/api/automation/rules/pr-sync", { rule: { enabled: true, target: "pr-sync", trigger: { kind: "slack", pattern: "merged", channel: "C0TEAM000" } } })).status, 200, "a second rule reads a channel");
    ok(/not known yet/.test((await rule("review-requests-sync")).warning ?? ""), "before the bot connects the rule says it does not know yet whether the bot may read messages");
    const direct = await post("/api/automation/slack", { user: "U0000ELSE", channel: "dm", text: "sync reviews" });
    same(direct.body, { ok: true, results: [] }, "a message said to be from another member starts nothing");

    const env: NodeJS.ProcessEnv = { ...process.env, ...dataDir(root), SWARM_API: base, [TEST_API_BASE_ENV]: fake.apiBase, SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP, SLACK_USER_ID: ME, SWARM_SLACK_WATCH_MS: "200", SWARM_SLACK_HEARTBEAT_MS: "200" };
    bot = spawn(process.execPath, ["--import", "tsx", "slack/index.ts"], { cwd: copy, env, stdio: ["ignore", "pipe", "pipe"] });
    bot.stdout!.on("data", (d) => (botOut += d));
    bot.stderr!.on("data", (d) => (botOut += d));
    await until(() => fake.connections() === 1, "the bot to connect to the fake Slack");
    await until(async () => Array.isArray((await get("/api/automation")).body.slack.scopes), "the bot to report its scopes");
    same([(await rule("review-requests-sync")).warning, /channels:history or groups:history/.test((await rule("pr-sync")).warning ?? "")], [undefined, true], "with the bot's scopes known: the DM rule is content (im:history is there), the channel rule says which scope is missing");

    const s0 = syncs();
    fake.send({ envelope_id: "m-1", type: "events_api", payload: { event: { type: "message", channel_type: "im", channel: "D0000TEST", user: ME, text: "sync the reviews please" } } });
    await until(async () => syncs() === s0 + 1 && (await idle()), "the sync the Slack message started");
    const slackRun = ((await get("/api/runs?limit=100")).body.recent as any[]).find((r) => r.agent === "review-requests-sync" && r.startedBy?.kind === "slack");
    same(slackRun?.startedBy, { kind: "slack", rule: "review-requests-sync", detail: "direct message" }, "a direct message from the allowed user starts the rule; the run says Slack started it");
    await until(() => fake.messages.some((m) => /Started .*rule `review-requests-sync`/.test(m.text)), "the bot to say what it started");
    fake.send({ envelope_id: "m-2", type: "events_api", payload: { event: { type: "message", channel_type: "im", channel: "D0000TEST", user: "U0000ELSE", text: "sync reviews" } } });
    fake.send({ envelope_id: "m-3", type: "events_api", payload: { event: { type: "message", channel_type: "im", channel: "D0000TEST", user: ME, text: "good morning" } } });
    await until(() => fake.acks.some((a) => a.envelope_id === "m-3"), "the bot to take the other messages");
    await sleep(700);
    same(syncs(), s0 + 1, "a message from anyone else, or one no rule matches, starts nothing");

    // The slash command: pause and resume everything.
    fake.send({ envelope_id: "c-1", type: "slash_commands", accepts_response_payload: true, payload: { command: "/swarm", text: "automation pause", user_id: ME } });
    await until(async () => (await get("/api/automation")).body.paused === true, "/swarm automation pause to pause automation");
    ok(/paused/i.test(String((fake.acks.find((a) => a.envelope_id === "c-1")?.payload as any)?.text ?? "")), "… and the bot says so");
    fake.send({ envelope_id: "m-4", type: "events_api", payload: { event: { type: "message", channel_type: "im", channel: "D0000TEST", user: ME, text: "sync reviews" } } });
    await until(() => fake.messages.some((m) => /Did not start .*automation is paused/.test(m.text)), "the bot to say why nothing started");
    same(syncs(), s0 + 1, "while paused a matching message starts nothing, and the bot says why");
    fake.send({ envelope_id: "c-2", type: "slash_commands", accepts_response_payload: true, payload: { command: "/swarm", text: "automation resume", user_id: ME } });
    await until(async () => (await get("/api/automation")).body.paused === false, "/swarm automation resume to resume it");
    fake.send({ envelope_id: "c-3", type: "slash_commands", accepts_response_payload: true, payload: { command: "/swarm", text: "automation pause", user_id: "U0000ELSE" } });
    await until(() => fake.acks.some((a) => a.envelope_id === "c-3"), "the bot to answer another member");
    same([/not authorized/.test(String((fake.acks.find((a) => a.envelope_id === "c-3")?.payload as any)?.text)), (await get("/api/automation")).body.paused], [true, false], "another member cannot pause it");
  } finally {
    if (bot && bot.exitCode === null && bot.signalCode === null) {
      bot.kill("SIGTERM"); // this one pid
      await until(() => bot!.exitCode !== null || bot!.signalCode !== null, "the bot to stop", 10_000).catch(() => bot!.kill("SIGKILL"));
    }
    await fake.close();
  }

  // -------------------------------------------------------------------------
  // 7. No secret anywhere but the secret store
  // -------------------------------------------------------------------------
  same(secrets.length, 4, "(four secrets were handed out: created, rotated, the bearer hook, the hook of the flood)");
  const once = answers.filter((a) => secrets.some((s) => a.includes(s)));
  same(once.length, 4, "of every answer the server gave, exactly the four create/rotate answers hold a secret");
  for (const url of ["/api/automation", "/api/config", "/api/automation/log?limit=500", "/api/inbox", "/api/runs?limit=100", "/api/settings/schedules"]) {
    const text = JSON.stringify((await get(url)).body);
    ok(!secrets.some((s) => text.includes(s)) && !text.includes(BOT) && !text.includes(APP), `${url} holds no secret`);
  }
  ok(!secrets.some((s) => output.includes(s)) && !output.includes(token), "the server's log holds no hook secret and not its own token");
  ok(!secrets.some((s) => botOut.includes(s)) && !botOut.includes(BOT) && !botOut.includes(APP), "the bot's log holds none");
  const leaks: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (p !== path.join(root, ".swarm", "secrets")) walk(p);
      } else if (e.isFile()) {
        const text = fs.readFileSync(p, "utf8");
        if (secrets.some((s) => text.includes(s)) || /sha256=[0-9a-f]{64}/.test(text)) leaks.push(path.relative(root, p));
      }
    }
  };
  walk(root);
  same(leaks, [], "no file of the data directory but the secret store holds a hook secret or a signature — not the config, the audit log, the automation log, the run records or the traces");
  same(fs.readdirSync(path.join(root, ".swarm", "secrets")).filter((f) => /^HOOK_/.test(f)), ["HOOK_DEPLOY"], "the secret store holds the one hook that still exists");
  same(fs.statSync(path.join(root, ".swarm", "secrets", "HOOK_DEPLOY")).mode & 0o777, 0o600, "… readable by the owner only");
}

main()
  .then(async () => {
    console.log(`automation (server): ok — ${checks} checks`);
  })
  .catch((err) => {
    console.error(`--- output of the server, last lines ---\n${output.split("\n").slice(-40).join("\n")}`);
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill("SIGTERM"); // this one pid
      await until(() => server.exitCode !== null || server.signalCode !== null, "the server to stop", 10_000).catch(() => server.kill("SIGKILL"));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
