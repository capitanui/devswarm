/**
 * The inbox and the trace export (UI redesign, build steps 7 and 9), on the
 * server's own modules:
 *
 *   1. buildInbox — every kind of waiting item from work items, runs and
 *      connectors, with the actions that settle each, the run that raised
 *      it, the order, and the counts;
 *   2. HumanTrace — a pending gate and an open question become
 *      `human.request` events in the trace of the run that raised them, the
 *      decision a `human.response`; nothing is written twice, not after a
 *      restart either; a gate decided before it was ever seen is left alone;
 *   3. traceExport — the whole stored trace as one document, with what the
 *      store redacted still redacted, and the stored payloads on request.
 *
 * The store is a real one in a throwaway directory; no harness is started.
 * Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../engine/config.ts";
import type { Feature } from "../engine/state.ts";
import { claudeCodeAdapter } from "../ui/server/harness/claude-code.ts";
import { HumanTrace, INBOX_ORDER, buildInbox, gateItemId, humanEventId, inboxCounts, plain, questionItemId, raisingRun, type InboxRun } from "../ui/server/inbox.ts";
import { TRACE_EXPORT_FORMAT, traceExport } from "../ui/server/trace-routes.ts";
import { TraceStore, type TracedRun } from "../ui/server/trace-store.ts";
import { useDataDir } from "./data-dir.ts";

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

const T0 = "2026-03-01T09:00:00.000Z";
const at = (min: number): string => new Date(Date.parse(T0) + min * 60_000).toISOString();

function feature(key: string, stage: string, over: Record<string, unknown> = {}): Feature {
  return { key, title: `Title of ${key}`, stage, questions: [], gates: [], repos: [], work: [], testRuns: [], logs: [], history: [], createdAt: T0, updatedAt: at(30), ...over } as unknown as Feature;
}
const run = (id: string, key: string, startedAt: string, over: Partial<InboxRun> = {}): InboxRun => ({ id, kind: "step", agent: "feature-analyst", agentName: "FeatureAnalyst", label: "Lifecycle Step", status: "done", startedAt, endedAt: at(9), target: { type: "feature", key }, ...over });

// ---------------------------------------------------------------------------
// 1. buildInbox
// ---------------------------------------------------------------------------
{
  const hist = (to: string, min: number, by = "feature-analyst", from: string | null = "analyzing", runId?: string) => ({ ts: at(min), from, to, by, ...(runId ? { runId } : {}) });
  const features: Feature[] = [
    feature("DEMO-1", "awaiting_answers", {
      questions: [
        { id: "q1", text: "Which database?", context: "Two are in use.", askedAt: at(10) },
        { id: "q2", text: "Answered already", answer: "yes", askedAt: at(10), answeredAt: at(11) },
      ],
      history: [hist("analyzing", 1, "cron", "discovered"), hist("awaiting_answers", 10, "feature-analyst", "analyzing", "aaaa0001")],
    }),
    feature("DEMO-2", "awaiting_approval", {
      analysis: "## Analysis\n\nDo the thing.",
      gates: [{ id: "g1", type: "approval", stage: "implementing", onReject: "analyzing", status: "pending" }],
      history: [hist("awaiting_approval", 12)],
    }),
    feature("DEMO-3", "awaiting_test_signoff", {
      testRuns: [{ summary: "All 4 cases pass." }],
      gates: [
        { id: "g0", type: "approval", stage: "implementing", status: "approved", decidedAt: at(5) },
        { id: "g2", type: "test", stage: "done", onReject: "implementing", status: "pending" },
      ],
      history: [hist("awaiting_test_signoff", 20, "tester", "testing")],
    }),
    feature("DEMO-4", "failed", { error: "exit code 1", history: [hist("failed", 8, "cron", "implementing")] }),
    feature("DEMO-5", "blocked", { history: [{ ts: at(7), from: "implementing", to: "blocked", by: "implementer", note: "No repository access" }] }),
    feature("DEMO-6", "analyzing", { hold: { agent: "feature-analyst", missing: ["tracker.read"], reason: "No connector provides tracker.read.", since: at(3) }, history: [hist("analyzing", 3, "cron", "discovered")] }),
    feature("DEMO-7", "implementing", { recovery: { status: "exhausted", attempts: 3, maxAttempts: 3, reason: "The session could not be continued." }, history: [hist("implementing", 6, "ui", "awaiting_approval")] }),
    feature("DEMO-8", "backlog", { questions: [{ id: "q9", text: "Parked question", askedAt: at(2) }], history: [hist("backlog", 4, "ui", "awaiting_answers")] }),
    feature("DEMO-9", "done", { gates: [{ id: "gx", type: "approval", stage: "implementing", status: "pending" }] }),
    feature("DEMO-10", "candidate"),
  ];
  const runs: InboxRun[] = [run("aaaa0001", "DEMO-1", at(2)), run("aaaa0002", "DEMO-2", at(3)), run("aaaa0000", "DEMO-2", at(1)), run("aaaa0003", "DEMO-2", at(40)), run("aaaa0004", "DEMO-4", at(5), { status: "failed", endReason: "exit 1" }), run("aaaa0005", "DEMO-2", at(4), { kind: "inquiry" })];
  const connectors = [
    { id: "tracker", enabled: true, needs: { secrets: [{ name: "TRACKER_TOKEN", set: true, available: false }], env: [{ name: "TRACKER_URL", set: false }] } },
    { id: "codehost", enabled: true, needs: { secrets: [{ name: "HOST_TOKEN", set: true, available: true }], env: [] } },
    { id: "chat", enabled: false, needs: { secrets: [{ name: "CHAT_TOKEN", set: false, available: false }] } },
  ];
  const now = Date.parse(at(60));
  const items = buildInbox(features, runs, connectors, { now });
  const byId = new Map(items.map((i) => [i.id, i]));

  same(
    items.map((i) => `${i.kind} ${i.id}`),
    [
      "failed failed:DEMO-7",
      "failed failed:DEMO-4",
      "blocked blocked:DEMO-6",
      "blocked blocked:DEMO-5",
      "connector connector:tracker",
      "question question:DEMO-8:q9",
      "question question:DEMO-1:q1",
      "gate gate:DEMO-2:g1",
      "signoff gate:DEMO-3:g2",
    ],
    "every waiting item, the most urgent kind first and the longest wait first; finished, closed and candidate work items have none",
  );
  same(INBOX_ORDER, ["failed", "blocked", "connector", "automation", "question", "gate", "signoff"], "the order of the kinds");

  const q = byId.get(questionItemId("DEMO-1", "q1"))!;
  same([q.title, q.request, q.context.detail, q.context.stage, q.since, q.parked], ["Title of DEMO-1", "Which database?", "Two are in use.", "awaiting_answers", at(10), false], "a question: what is asked, its context, since when");
  same([q.runId, q.node], ["aaaa0001", "human:question:DEMO-1:q1"], "… raised by the run its history names, and a step of that run");
  same(q.actions.map((a) => [a.id, a.input ?? null, a.intent ?? a.to]), [["answer", "answer", { kind: "answer", key: "DEMO-1", questionId: "q1" }], ["open", null, "/work/item/DEMO-1"]], "… answered inline, or opened");

  const g = byId.get(gateItemId("DEMO-2", "g1"))!;
  ok(g.request.includes("Approve DEMO-2 to enter `implementing`") && g.request.includes("`analyzing`"), "an approval gate says what approving and rejecting do");
  same([g.context.detail, g.runId, g.context.lastRun?.id], ["## Analysis\n\nDo the thing.", "aaaa0002", "aaaa0002"], "… shows the analysis, and is raised by the latest step run that had started by then (not a later one, not a question run)");
  same(g.actions.map((a) => [a.id, a.tone ?? null, a.input ?? null, a.intent?.kind ?? null, a.intent?.gateId ?? null]), [["approve", "primary", "note", "approve", "g1"], ["reject", "danger", "note", "reject", "g1"], ["open", null, null, null, null]], "… approve or reject with an optional note");

  const s = byId.get(gateItemId("DEMO-3", "g2"))!;
  same([s.kind, s.context.detail, s.actions[0].label, s.actions[1].label, s.runId], ["signoff", "All 4 cases pass.", "Sign off", "Send back", undefined], "a test sign-off shows the test summary; with no run known it names none");

  const f = byId.get("failed:DEMO-4")!;
  same([f.request, f.context.detail, f.context.lastRun?.status, f.actions.map((a) => a.id)], ["The run failed:\n\n```text\nexit code 1\n```", "```text\nexit 1\n```", "failed", ["retry", "park", "close", "open"]], "a failed run: the error, the run, and retry / park / close");
  const ex = byId.get("failed:DEMO-7")!;
  ok(ex.request.includes("3 of 3 recovery attempts") && ex.request.includes("could not be continued"), "a recovery that gave up is a failed item too");
  same(ex.actions.map((a) => a.recover ?? a.intent?.kind ?? a.to), ["DEMO-7", "park", "/work/item/DEMO-7"], "… resumed by the recovery endpoint, or parked");
  same([byId.get("blocked:DEMO-5")!.request, byId.get("blocked:DEMO-5")!.actions[0].intent], ["Blocked:\n\n```text\nNo repository access\n```", { kind: "retry", key: "DEMO-5" }], "a blocked work item says why");
  const hold = byId.get("blocked:DEMO-6")!;
  same([hold.context.detail, hold.actions[0].to, hold.actions[1].intent], ["Missing:\n\n```text\ntracker.read\n```", "/settings/connectors", { kind: "trigger", key: "DEMO-6" }], "a work item held for a capability leads to the connectors");
  const c = byId.get("connector:tracker")!;
  ok(c.key === undefined && c.request.includes("secret `TRACKER_TOKEN`") && c.request.includes("environment variable `TRACKER_URL`") && !c.request.includes("HOST_TOKEN"), "a connector problem names what is missing (names only), and no other connector's");
  same([c.since, c.actions.map((a) => a.to)], [at(60), ["/settings/connectors"]], "… and leads to its settings; a disabled connector is no problem");
  same([byId.get("question:DEMO-8:q9")!.parked, byId.get("question:DEMO-8:q9")!.runId], [true, undefined], "a parked work item's question is kept, marked as set aside");

  same(inboxCounts(items), { total: 8, parked: 1, byKind: { failed: 2, blocked: 2, connector: 1, question: 1, gate: 1, signoff: 1 } }, "the counts leave parked items out");
  same(inboxCounts([]), { total: 0, parked: 0, byKind: {} }, "an empty inbox counts nothing");
  same(buildInbox(features, runs, connectors, { now }), items, "the same input gives the same list");
  // A record a workflow edit left in a stage the workflow no longer has: raised once, as something to move.
  const stranded = buildInbox([feature("DEMO-30", "sec_check", { hold: { agent: "", missing: [], reason: "stage 'sec_check' is not in the current workflow", since: at(20) } }), feature("DEMO-31", "old_gate", { gates: [{ id: "g", type: "approval", stage: "implementing", status: "pending" }] })], [], [], { now });
  same(stranded.map((i) => [i.id, i.kind, i.context.stage, i.actions.map((a) => [a.label, a.to])]), [
    ["blocked:DEMO-30", "blocked", "sec_check", [["Open and move", "/work/item/DEMO-30"], ["Open Workflow settings", "/settings/workflow"]]],
    ["blocked:DEMO-31", "blocked", "old_gate", [["Open and move", "/work/item/DEMO-31"], ["Open Workflow settings", "/settings/workflow"]]],
  ], "a work item in a stage the workflow does not have is in the inbox, once, and leads to where it is moved");
  ok(/is in the stage `sec_check`, which is not in the current workflow/.test(stranded[0].request), "… saying what is the matter");
  same(raisingRun(features[1], "awaiting_answers", runs), undefined, "a work item that never entered a stage has no run that raised it there");

  // Error text, reasons and notes are text: what is in them is not read as markup.
  const hostile = 'boom <form action=//evil.example><button>x</button></form> ``` and ```` fences';
  const bad = buildInbox([feature("DEMO-20", "failed", { error: hostile })], [], connectors, { now })[0];
  ok(bad.request.startsWith("The run failed:\n\n`````text\n") && bad.request.endsWith("\n`````") && bad.request.includes(hostile), "an error is put in a fence longer than any in it, so nothing in it ends the block");
  same([plain("a\n"), plain("x ` y")], ["```text\na\n```", "```text\nx ` y\n```"], "… three backticks when the text has no longer run");
  same(buildInbox(features, runs, connectors, { now: now + 3_600_000 }).find((i) => i.id === "connector:tracker")!.since, at(60), "a connector problem waits since it was first seen, not since it was last read");
  same(buildInbox(features, runs, [], { now }).some((i) => i.kind === "connector"), false, "(a connector that works again is no item)");
  same(buildInbox(features, runs, connectors, { now: now + 7_200_000 }).find((i) => i.id === "connector:tracker")!.since, new Date(now + 7_200_000).toISOString(), "… and one that breaks again waits from then");
}

// ---------------------------------------------------------------------------
// 2. HumanTrace and 3. traceExport, on a real store
// ---------------------------------------------------------------------------
{
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-inbox-")));
  const root = path.join(tmp, "data");
  const swarmDir = path.join(root, ".swarm");
  fs.mkdirSync(path.join(swarmDir, "logs"), { recursive: true });
  useDataDir(root);
  fs.writeFileSync(path.join(swarmDir, "config.json"), JSON.stringify({ version: 6 }));
  const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
  const runs = new Map<string, TracedRun>();
  let clock = Date.parse(at(30));
  const store = new TraceStore({ swarmDir, getRun: (id) => runs.get(id), allRuns: () => [...runs.values()], harnessOf: () => claudeCodeAdapter, config: () => loadConfig({ root }), now: () => clock });
  const logFile = path.join(swarmDir, "logs", "run-bbbb0001.log");
  fs.copyFileSync(path.join(fixtures, "done.log"), logFile);
  const traced: TracedRun = { id: "bbbb0001", harness: "claude-code", startedAt: at(1), endedAt: at(9), status: "done", logFile, agent: "feature-analyst", agentName: "FeatureAnalyst", kind: "step", label: "Lifecycle Step", target: { type: "feature", key: "DEMO-2" } };
  runs.set(traced.id, traced);
  const inboxRuns: InboxRun[] = [run("bbbb0001", "DEMO-2", at(1))];

  const before = store.read("bbbb0001", 0)!.events.length;
  ok(before > 2, `the run has a trace (${before} events)`);

  const ledger = path.join(swarmDir, "traces", "human.json");
  const make = () => new HumanTrace({ file: ledger, append: (id, body) => store.append(id, body), actor: (by) => (by === "ui" ? "the operator" : by), now: () => clock });
  const pending = feature("DEMO-2", "awaiting_approval", {
    gates: [
      { id: "old", type: "approval", stage: "implementing", status: "approved", decidedAt: at(0) },
      { id: "g1", type: "approval", stage: "implementing", onReject: "analyzing", status: "pending" },
    ],
    questions: [{ id: "q1", text: "Which database?", context: "password=hunter2hunter2 is in the notes", askedAt: at(9) }],
    history: [
      { ts: at(9), from: "analyzing", to: "awaiting_answers", by: "feature-analyst" },
      { ts: at(10), from: "awaiting_answers", to: "awaiting_approval", by: "feature-analyst" },
    ],
  });

  let human = make();
  same(human.where(gateItemId("DEMO-2", "g1")), undefined, "nothing is written before the first sync");
  same(human.sync([pending], inboxRuns), 2, "a pending gate and an open question are written: two requests");
  const afterAsk = store.read("bbbb0001", 0)!.events;
  const asked = afterAsk.filter((e) => e.type === "human.request") as unknown as Array<Record<string, unknown>>;
  same(asked.map((e) => [e.id, e.kind, e.external]), [["gate:DEMO-2:g1", "gate", true], ["question:DEMO-2:q1", "question", true]], "… as human.request events of the run that raised them, marked as added from outside the run");
  ok(String(asked[0].prompt).includes("Approve DEMO-2") && JSON.stringify(asked[0].options) === '["approve","reject"]', "the gate's request says what is asked and what can be answered");
  ok(!JSON.stringify(asked[1]).includes("hunter2hunter2"), "a secret in a question's context is redacted when it is stored");
  same(human.where(gateItemId("DEMO-2", "g1")), { runId: "bbbb0001", node: "human:gate:DEMO-2:g1" }, "the item knows the run and the step it was written to");
  same(human.where(gateItemId("DEMO-2", "old")), undefined, "a gate decided before it was ever seen is not written");
  same(human.sync([pending], inboxRuns), 0, "a second sync writes nothing");
  same(JSON.parse(fs.readFileSync(ledger, "utf8"))["gate:DEMO-2:g1"].runId, "bbbb0001", "the ledger is a file next to the traces");

  // A restart: a new HumanTrace reads the ledger.
  human = make();
  same([human.sync([pending], inboxRuns), store.read("bbbb0001", 0)!.events.length], [0, afterAsk.length], "after a restart nothing is written twice");

  clock += 5 * 60_000;
  const decided = feature("DEMO-2", "implementing", {
    gates: [
      { id: "old", type: "approval", stage: "implementing", status: "approved", decidedAt: at(0) },
      { id: "g1", type: "approval", stage: "implementing", onReject: "analyzing", status: "approved", note: "go ahead", decidedAt: at(35) },
    ],
    questions: [{ id: "q1", text: "Which database?", answer: "The primary one", askedAt: at(9), answeredAt: at(34) }],
    history: [...pending.history, { ts: at(35), from: "awaiting_approval", to: "implementing", by: "ui" }],
  });
  same(human.sync([decided], inboxRuns), 2, "the decision and the answer are written: two responses");
  const answered = store.read("bbbb0001", 0)!.events.filter((e) => e.type === "human.response") as unknown as Array<Record<string, unknown>>;
  same(answered.map((e) => [e.id, e.kind, e.answer, e.actor]), [["gate:DEMO-2:g1", "gate", "approved: go ahead", "the operator"], ["question:DEMO-2:q1", "question", "The primary one", "feature-analyst"]], "… as human.response events with the answer and who gave it");
  same(make().sync([decided], inboxRuns), 0, "… once, across restarts too");
  same(make().sync([feature("DEMO-3", "awaiting_approval", { gates: [{ id: "g", type: "approval", stage: "implementing", status: "pending" }], history: [{ ts: at(2), from: "analyzing", to: "awaiting_approval", by: "x" }] })], [run("cccc9999", "DEMO-3", at(1))]), 0, "a request for a run without a trace is not recorded (it is tried again later)");

  // The same gate raised a second time (rejected, analysed again by another run, pending again) is asked again, in the trace of the run that raised it.
  {
    const log2 = path.join(swarmDir, "logs", "run-bbbb0002.log");
    fs.copyFileSync(path.join(fixtures, "done.log"), log2);
    runs.set("bbbb0002", { ...traced, id: "bbbb0002", startedAt: at(50), endedAt: at(58), logFile: log2 });
    const both: InboxRun[] = [...inboxRuns, run("bbbb0002", "DEMO-2", at(50))];
    const gid = gateItemId("DEMO-2", "g1");
    const round = (stage: string, status: string, hist: Array<Record<string, unknown>>, more: Record<string, unknown> = {}) => feature("DEMO-2", stage, { gates: [{ id: "g1", type: "approval", stage: "implementing", onReject: "analyzing", status, ...more }], history: hist });
    const h1 = [{ ts: at(10), from: "analyzing", to: "awaiting_approval", by: "feature-analyst" }];
    const h2 = [...h1, { ts: at(40), from: "awaiting_approval", to: "analyzing", by: "ui" }];
    const h3 = [...h2, { ts: at(58), from: "analyzing", to: "awaiting_approval", by: "feature-analyst", runId: "bbbb0002" }];
    const h4 = [...h3, { ts: at(70), from: "awaiting_approval", to: "implementing", by: "ui" }];
    const rounds = path.join(swarmDir, "traces", "rounds.json");
    const mk = () => new HumanTrace({ file: rounds, append: (id, body) => store.append(id, body), actor: (by) => (by === "ui" ? "the operator" : by), now: () => clock });
    let ht = mk();
    const humans = (id: string) => (store.read(id, 0, 5000)!.events.filter((e) => e.type === "human.request" || e.type === "human.response") as unknown as Array<Record<string, unknown>>).filter((e) => String(e.id).startsWith(gid) && Date.parse(String(e.ts)) >= t0).map((e) => `${e.type} ${e.id}${e.answer ? ` ${e.answer}` : ""}${e.actor ? ` by ${e.actor}` : ""}`);
    clock += 60_000;
    const t0 = clock;
    same(ht.sync([round("awaiting_approval", "pending", h1)], both), 1, "round one: the gate is asked");
    clock += 60_000;
    same(ht.sync([round("analyzing", "rejected", h2, { note: "not yet", decidedAt: at(40) })], both), 1, "… and rejected");
    same(ht.where(gid), undefined, "a round that was answered is no place to send the person to");
    clock += 60_000;
    ht = mk(); // a restart in between changes nothing
    same(ht.sync([round("awaiting_approval", "pending", h3)], both), 1, "round two: the same gate, pending again, is asked again");
    same(ht.where(gid), { runId: "bbbb0002", node: `human:${gid}#2` }, "… as a step of the run that raised it this time, under the round's own id");
    same(ht.sync([round("awaiting_approval", "pending", h3)], both), 0, "… once");
    clock += 60_000;
    same(mk().sync([round("implementing", "approved", h4, { note: "now yes", decidedAt: at(70) })], both), 1, "the second decision is written too");
    same([humans("bbbb0001"), humans("bbbb0002")], [[`human.request ${gid}`, `human.response ${gid} rejected: not yet by the operator`], [`human.request ${gid}#2`, `human.response ${gid}#2 approved: now yes by the operator`]], "each round is in the trace of its own run: asked and answered");
    same([humanEventId(gid, 1), humanEventId(gid, 3)], [gid, `${gid}#3`], "the first round keeps the item's id; later ones add their number");

    // A decision and a re-raise nobody saw (the server was not running): the earlier round is closed, the new one asked.
    const unseen = path.join(swarmDir, "traces", "unseen.json");
    const u = new HumanTrace({ file: unseen, append: (id, body) => store.append(id, body), now: () => clock });
    const one = (id: string) => [run(id, "DEMO-2", id === "bbbb0001" ? at(1) : at(50))];
    same(u.sync([round("awaiting_approval", "pending", h1)], one("bbbb0001")), 1, "(a gate asked in one run)");
    clock = Date.parse(at(200));
    same([u.sync([round("awaiting_approval", "pending", h3)], [run("bbbb0001", "DEMO-2", at(1)), run("bbbb0002", "DEMO-2", at(210))]), u.where(gid)], [2, { runId: "bbbb0002", node: `human:${gid}#2` }], "a gate found pending under a later run than the one it was asked in was decided and raised again unseen: the old round is closed and the new one asked");

    // A sign-off: who decided is read from the history of the stage it waited in.
    const s1 = [{ ts: at(10), from: "analyzing", to: "awaiting_approval", by: "feature-analyst" }, { ts: at(12), from: "awaiting_approval", to: "implementing", by: "slack" }, { ts: at(60), from: "testing", to: "awaiting_test_signoff", by: "release-tester", runId: "bbbb0002" }];
    const so = (stage: string, status: string, hist: unknown[], more: Record<string, unknown> = {}) => feature("DEMO-9", stage, { gates: [{ id: "gate-test", type: "approval", stage: "analyzing_metrics", onReject: "implementing", status, ...more }], history: hist });
    const sf = new HumanTrace({ file: path.join(swarmDir, "traces", "signoff.json"), append: (id, body) => store.append(id, body), actor: (by) => (by === "ui" ? "the operator" : by), now: () => clock });
    clock = Date.parse(at(300));
    same(sf.sync([so("awaiting_test_signoff", "pending", s1)], [run("bbbb0002", "DEMO-9", at(50))]), 1, "(a sign-off asked)");
    clock += 60_000;
    sf.sync([so("analyzing_metrics", "approved", [...s1, { ts: at(301), from: "awaiting_test_signoff", to: "analyzing_metrics", by: "ui" }], { decidedAt: at(301) })], [run("bbbb0002", "DEMO-9", at(50))]);
    const signed = (store.read("bbbb0002", 0, 5000)!.events as unknown as Array<Record<string, unknown>>).filter((e) => e.type === "human.response" && e.id === gateItemId("DEMO-9", "gate-test"));
    same(signed.map((e) => [e.answer, e.actor]), [["approved", "the operator"]], "a sign-off's decision names who signed it off — not who approved the analysis earlier");
  }

  // The export.
  const exp = traceExport(store, "bbbb0001", { now: clock });
  same(exp.status, 200, "the export answers for a run with a trace");
  const doc = exp.body as Exclude<typeof exp.body, { error: string }>;
  const all = store.read("bbbb0001", 0, 5000)!;
  same([doc.format, doc.version, doc.runId, doc.live, doc.exportedAt, doc.events.length], [TRACE_EXPORT_FORMAT, 1, "bbbb0001", false, new Date(clock).toISOString(), all.events.length], "the export is the whole stored trace, with its format and when it was made");
  same(doc.events, all.events, "… the events exactly as the store has them");
  same(doc.events.map((e) => e.seq), doc.events.map((_, i) => i + 1), "… in order, none missing");
  ok(doc.events.some((e) => e.type === "human.request") && doc.events.some((e) => e.type === "human.response"), "… the person's requests and answers included");
  ok(!JSON.stringify(doc).includes("hunter2hunter2") && /removed when the trace was stored/.test(doc.redaction), "redaction is kept: the export holds no secret the store took out, and says so");
  ok(doc.blobs === undefined, "stored payloads are left out unless asked for");
  const withBlobs = traceExport(store, "bbbb0001", { blobs: true, now: clock }).body as typeof doc;
  ok(withBlobs.blobs !== undefined && typeof withBlobs.blobs === "object", "… and included (as far as they exist) with blobs=1");
  same(traceExport(store, "nope0000").status, 404, "a run the server does not know has no export");
  same(traceExport(store, "../etc").status, 404, "… nor has an id that is not a run id");

  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`inbox: ok — ${checks} checks`);
