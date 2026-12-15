/**
 * Work and the Inbox (UI redesign, build steps 6 and 7), without a browser.
 *
 *   1. the hand-off model — runs, decisions and moves of a work item in
 *      order, what each hand-off carried, bounces back, the stage rail, what
 *      is waiting now as the last nodes;
 *   2. the activity strip's lanes on the time axis;
 *   3. the board's model — filter, columns, the live run and the cost of a
 *      work item, sorting of the list view;
 *   4. the inbox's client model — counts, filters, selection, the intent an
 *      action sends, addresses;
 *   5. the components rendered to static markup: the hand-off timeline (run
 *      cards that link to the run page, gates, who moved it on), the
 *      activity strip, the board and its list view, the inbox with its
 *      inline actions, and a person's request in the run's inspector
 *      linking back to the inbox item.
 *
 * Nothing is drawn: this checks structure and behaviour, not appearance.
 * Run: npm test.
 */
import assert from "node:assert/strict";

import { buildHandoff, edgeLabel, moveKind, waitingOf, whoLabel } from "../../ui/client/src/work/handoff.ts";
import { MAX_LANES, buildActivity, type ActivityRun } from "../../ui/client/src/work/activity.ts";
import { NO_BOARD_FILTER, filterFeatures, groupColumns, liveRuns, nextSort, sortFeatures, spendByKey, type BoardRun } from "../../ui/client/src/work/boardModel.ts";
import { NO_LIFECYCLE, columnOf, lifecycleFrom, lifecycleNow, moveTargets, setLifecycle, stageKnown, stageLabelOf, stageText, stageTone } from "../../ui/client/src/work/workflow.ts";
import { lifecycleOf } from "../../ui/server/workflow-view.ts";
import { templateStages, type StageDefinition } from "../../engine/lifecycle.ts";
import { ItemActions, InboxContext } from "../../ui/client/src/inbox/ItemActions.tsx";
import { sanitizeHtml, safeUrl } from "../../ui/client/src/components/sanitizeHtml.ts";
import { Markdown } from "../../ui/client/src/components/Markdown.tsx";
import { HandoffTimeline, StageRail } from "../../ui/client/src/work/HandoffTimeline.tsx";
import { ActivityStrip } from "../../ui/client/src/work/ActivityStrip.tsx";
import { Board, ColumnResizer } from "../../ui/client/src/work/Board.tsx";
import { Inbox } from "../../ui/client/src/inbox/Inbox.tsx";
import { KIND_ORDER, actionIntent, actionReady, countInbox, inboxByKey, inboxIdOfNode, inboxPath, inboxRunPath, selectedItem, visibleItems, waited, type InboxItem } from "../../ui/client/src/inbox/inboxModel.ts";
import { Inspector } from "../../ui/client/src/run/Inspector.tsx";
import { applyEvents, buildTree, emptyTrace } from "../../ui/client/src/run/traceModel.ts";
import { buildGraph } from "../../ui/client/src/run/graphLayout.ts";
import type { TraceEvent } from "../../ui/client/src/run/traceTypes.ts";
import { parsePath, buildPath } from "../../ui/client/src/shell/router.ts";
import { createElement, renderToStaticMarkup } from "../../ui/client/src/shell/testing.ts";
import { type Feature, type Stage } from "../../ui/client/src/types.ts";
import type { Flow, FlowItem, RunRecord } from "../../ui/client/src/runTypes.ts";
import { claudeCodeAdapter, traceOf } from "./run-fixtures.ts";

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}
const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/\s+/g, " ");
const count = (html: string, re: RegExp): number => (html.match(re) ?? []).length;

const T0 = Date.parse("2026-03-01T09:00:00.000Z");
const at = (min: number): string => new Date(T0 + min * 60_000).toISOString();
const NOW = T0 + 120 * 60_000;
const labels = { stage: (s: string) => stageLabelOf(lifecycleNow(), s), agent: (a: string) => (a === "feature-analyst" ? "FeatureAnalyst" : a === "implementer" ? "Implementer" : a === "code-reviewer" ? "CodeReviewer" : a) };

// ---------------------------------------------------------------------------
// 0. The workflow comes from the server
// ---------------------------------------------------------------------------
const AGENTS: Record<string, string> = { discovered: "feature-analyst", analyzing: "feature-analyst", implementing: "implementer", review: "code-reviewer", verifying: "tester", in_review: "pr-manager", testing: "release-tester", analyzing_metrics: "metrics-analyst" };
/** The full lifecycle, worked by these agents ("" = a stage left without one). */
const stagesWith = (agents: Record<string, string>): StageDefinition[] => templateStages("full").map((st) => (st.kind === "agent" ? { ...st, agent: agents[st.id] ?? "" } : st));
const workflowOf = (agents: Record<string, string>) => lifecycleOf({ workflow: { stages: stagesWith(agents) } });
const viewOf = (stages: StageDefinition[]) => lifecycleFrom(JSON.parse(JSON.stringify(lifecycleOf({ workflow: { stages } }))));
{
  // Before the config is read the client knows no stage: nothing is built in.
  same([moveKind("review", "implementing"), edgeLabel({ from: "analyzing", to: "implementing", by: "a", at: "", kind: "forward" }), groupColumns([]).size], ["aside", "handed on", 0], "without the server's workflow the client has no lifecycle, no artefact names and no columns of its own");
  const full = workflowOf(AGENTS);
  same(full.board.map((c) => c.id), ["needs_you", "discovered", "analyzing", "implementing", "review", "verifying", "in_review", "testing", "analyzing_metrics", "done", "backlog", "failed", "not_in_workflow"], "the board: what needs the person first, then a column per stage an agent works, then done, parked and failed — and one for records whose stage the workflow no longer has");
  const edited = workflowOf({ ...AGENTS, review: "", verifying: "" });
  same([edited.board.map((c) => c.id), edited.board.find((c) => c.id === "no_agent")?.stages], [["needs_you", "discovered", "analyzing", "implementing", "in_review", "testing", "analyzing_metrics", "no_agent", "done", "backlog", "failed", "not_in_workflow"], ["review", "verifying"]], "a workflow edit changes the columns: stages left without an agent share one");
  const all = full.board.flatMap((c) => c.stages);
  ok(full.known.every((st) => st === "candidate" || all.includes(st)) && new Set(all).size === all.length && edited.board.flatMap((c) => c.stages).length === all.length, "every stage but the pool's is in exactly one column, whatever the edit");
  same(
    [full.stages.find((st) => st.id === "implementing"), full.stages.find((st) => st.id === "awaiting_test_signoff")],
    [
      { id: "implementing", label: "Implementing", kind: "agent", agent: "implementer", next: "review", artefact: "diff" },
      { id: "awaiting_test_signoff", label: "Awaiting test sign-off", kind: "wait", waits: "signoff", until: "signoff", next: "analyzing_metrics", artefact: "sign-off", back: "implementing" },
    ],
    "a stage is described by what the definition says: its name, its kind, who works it, where it leads and what it hands over",
  );
  const { recoverable: _serverOnly, ...forClient } = full;
  same(lifecycleFrom(JSON.parse(JSON.stringify(full))), forClient, "the client reads the server's workflow as it is");
  same(
    [lifecycleFrom(null), lifecycleFrom({ stages: [{ label: "x" }, { id: "a", waits: "nonsense" }], board: "x" })],
    [NO_LIFECYCLE, { template: "custom", stages: [{ id: "a", label: "a", kind: "agent" }], asides: [], known: ["a"], entry: "a", waiting: ["blocked"], finishable: [], board: [] }],
    "… and keeps only what has the shape",
  );
  same([stageLabelOf(full, "review"), stageLabelOf(full, "backlog"), stageLabelOf(full, "nope"), columnOf(full.board, "awaiting_approval", full), columnOf(full.board, "candidate", full)], ["Code review", "Backlog", "nope", "needs_you", undefined], "a stage's name and column come from the workflow");

  // The columns and the names follow the definition, whatever it is: a template, or stages the core never heard of.
  const minimal = viewOf(templateStages("minimal"));
  same(minimal.board.map((c) => c.id), ["needs_you", "discovered", "analyzing", "implementing", "in_review", "done", "backlog", "failed", "not_in_workflow"], "the minimal template: no gate, no review, no test column");
  same(viewOf(templateStages("standard")).board.find((c) => c.id === "needs_you")!.stages, ["awaiting_answers", "awaiting_approval", "blocked"], "the standard template: its approval gate is where the person is needed");
  const own = viewOf([
    { id: "triage", label: "Triage", kind: "agent", agent: "feature-analyst", next: "build" },
    { id: "build", label: "Build", kind: "agent", agent: "implementer", next: "audit" },
    { id: "audit", label: "Security audit", kind: "agent", agent: "sec-auditor", next: "sec_ok", back: "build" },
    { id: "sec_ok", label: "Security sign-off", kind: "gate", next: "done", back: "build" },
  ]);
  same([own.template, own.entry, own.board.map((c) => `${c.id}:${c.title}`)], ["custom", "triage", ["needs_you:Needs you", "triage:Triage", "build:Build", "audit:Security audit", "done:Done", "backlog:Backlog", "failed:Failed", "not_in_workflow:Not in this workflow"]], "a lifecycle of one's own: its stages are the columns, under their own names");
  same([stageLabelOf(own, "audit"), stageText(own, "audit"), stageText(own, "review"), stageKnown(own, "review"), stageKnown(own, "done"), stageTone(own, "review"), stageTone(own, "sec_ok")], ["Security audit", "Security audit", "Review", false, true, "lost", "warn"], "a stage is named by the workflow; one it does not have reads as its id, and is marked as lost");
  same([columnOf(own.board, "sec_ok", own), columnOf(own.board, "audit", own), columnOf(own.board, "review", own), columnOf(own.board, "candidate", own)], ["needs_you", "audit", "not_in_workflow", undefined], "… and a record in such a stage has a column of its own, so it is never lost from the board");
  same(moveTargets(own).map((t) => t.id), ["triage", "build", "audit", "sec_ok", "backlog", "blocked"], "the stages a record can be moved to are those of the workflow, then parked and blocked");
  setLifecycle(lifecycleFrom(JSON.parse(JSON.stringify(full))));
}

// ---------------------------------------------------------------------------
// 1. Hand-offs
// ---------------------------------------------------------------------------
const step = (id: string, agent: string, startMin: number, stageAtStart: Stage, transitions: FlowItem extends infer _ ? { ts: string; from: Stage | null; to: Stage; by: string; note?: string }[] : never, over: Record<string, unknown> = {}): FlowItem =>
  ({ type: "run", id, runId: id, agent, label: "Lifecycle Step", via: "step", status: "done", startedAt: at(startMin), endedAt: at(startMin + 5), costUsd: 0.5, tokens: 1200, toolUses: 3, stageAtStart, transitions, ...over }) as FlowItem;
const event = (id: string, min: number, from: Stage | null, to: Stage, by: string, note?: string): FlowItem => ({ type: "event", id, ts: at(min), by, from, to, ...(note ? { note } : {}) });

const flow: Flow = {
  key: "DEMO-12",
  title: "Export the report",
  stage: "awaiting_approval" as Stage,
  path: [
    { stage: "discovered", at: at(0), by: "cron" },
    { stage: "analyzing", at: at(1), by: "cron" },
    { stage: "awaiting_answers", at: at(6), by: "feature-analyst" },
    { stage: "analyzing", at: at(20), by: "ui" },
    { stage: "awaiting_approval", at: at(26), by: "feature-analyst" },
    { stage: "implementing", at: at(30), by: "ui" },
    { stage: "review", at: at(40), by: "implementer" },
    { stage: "implementing", at: at(46), by: "code-reviewer" },
    { stage: "backlog", at: at(50), by: "ui" },
    { stage: "awaiting_approval", at: at(60), by: "ui" },
  ] as Flow["path"],
  items: [
    event("e0", 1, "discovered", "analyzing", "cron"),
    step("run1", "feature-analyst", 1, "analyzing", [{ ts: at(6), from: "analyzing", to: "awaiting_answers", by: "feature-analyst", note: "2 questions" }], { summary: "Asked two questions.", model: "model-large-1" }),
    event("e1", 20, "awaiting_answers", "analyzing", "ui", "answered"),
    step("run2", "feature-analyst", 21, "analyzing", [{ ts: at(26), from: "analyzing", to: "awaiting_approval", by: "feature-analyst" }]),
    step("sync1", "tracker-sync", 27, "awaiting_approval", [], { via: "job", label: "Tracker Sync" }),
    event("e2", 30, "awaiting_approval", "implementing", "ui", "looks right"),
    step("run3", "implementer", 31, "implementing", [{ ts: at(40), from: "implementing", to: "review", by: "implementer" }]),
    step("run4", "code-reviewer", 41, "review", [{ ts: at(46), from: "review", to: "implementing", by: "code-reviewer", note: "tests missing" }], { costUsd: undefined }),
    { type: "subagent", id: "run4:toolu_9", runId: "run4", toolUseId: "toolu_9", agent: "explorer", label: "Find the tests", via: "sub-agent", parentAgent: "code-reviewer", status: "done", startedAt: at(42), endedAt: at(43), transitions: [] } as FlowItem,
    event("e3", 50, "implementing", "backlog", "ui"),
    event("e4", 60, "backlog", "awaiting_approval", "ui"),
    step("run5", "implementer", 61, "implementing", [], { status: "running", endedAt: undefined }),
  ],
  totals: { steps: 6, costUsd: 2, tokens: 6000, durationMs: 1_500_000 },
};
{
  same([moveKind("analyzing", "implementing"), moveKind("review", "implementing"), moveKind("implementing", "backlog"), moveKind("backlog", "analyzing"), moveKind(null, "discovered"), moveKind("implementing", "implementing"), moveKind("awaiting_answers", "analyzing")], ["forward", "bounce", "aside", "aside", "forward", "forward", "forward"], "a move is forward, a bounce back to an earlier stage, or an aside");
  same([whoLabel("ui"), whoLabel("slack"), whoLabel("cron"), whoLabel("implementer", labels.agent)], ["You", "You (chat)", "Scheduler", "Implementer"], "who moved it: the person, the scheduler, or an agent by its name");
  same(
    [
      edgeLabel({ from: "analyzing", to: "awaiting_approval", by: "a", at: "", kind: "forward" }),
      edgeLabel({ from: "implementing", to: "review", by: "a", at: "", kind: "forward" }),
      edgeLabel({ from: "review", to: "implementing", by: "a", at: "", kind: "bounce" }),
      edgeLabel({ from: "implementing", to: "backlog", by: "a", at: "", kind: "aside" }),
      edgeLabel({ from: "backlog", to: "implementing", by: "a", at: "", kind: "aside" }),
      edgeLabel({ from: "implementing", to: "failed", by: "a", at: "", kind: "aside" }),
      edgeLabel({ from: null, to: "discovered", by: "a", at: "", kind: "forward" }),
    ],
    ["analysis", "diff", "bounced back with review verdict", "parked", "resumed", "failed", "handed on"],
    "a hand-off says what was handed over, or what kind of move it was",
  );

  const waiting = waitingOf({ key: "DEMO-12", stage: "awaiting_approval", updatedAt: at(70), gates: [{ id: "g1", status: "approved", stage: "implementing" }, { id: "g2", status: "pending", stage: "implementing" }], questions: [{ id: "q1", text: "Answered", answer: "x" }, { id: "q2", text: "Which format?" }], history: [{ to: "awaiting_approval", ts: at(26) }, { to: "awaiting_approval", ts: at(60) }] });
  same(waiting, [{ kind: "question", inboxId: "question:DEMO-12:q2", stage: "awaiting_answers", since: at(60), prompt: "Which format?" }, { kind: "gate", inboxId: "gate:DEMO-12:g2", stage: "awaiting_approval", since: at(60) }], "what waits now: the open question and the pending gate, with their inbox ids, since the stage was entered last");
  same(waitingOf({ key: "K", stage: "awaiting_test_signoff", updatedAt: at(1), gates: [{ id: "g", status: "pending", stage: "done" }], questions: [], history: [] })[0], { kind: "signoff", inboxId: "gate:K:g", stage: "awaiting_test_signoff", since: at(1) }, "a pending gate of a tested work item is a sign-off");

  const h = buildHandoff(flow, waiting, { hide: new Set(["tracker-sync"]) });
  same(
    h.nodes.map((n) => (n.type === "run" ? `run ${n.id} ${n.stage}${n.live ? " live" : ""}` : n.type === "gate" ? `gate ${n.kind} ${n.state} ${n.stage}${n.to ? `>${n.to}` : ""}` : `move ${n.move.from}>${n.move.to} ${n.move.kind}`)),
    [
      "move discovered>analyzing forward",
      "run run1 analyzing",
      "gate question answered awaiting_answers>analyzing",
      "run run2 analyzing",
      "gate gate approved awaiting_approval>implementing",
      "run run3 implementing",
      "run run4 review",
      "run run4:toolu_9 undefined",
      "move implementing>backlog aside",
      "move backlog>awaiting_approval aside",
      "run run5 implementing live",
      "gate question pending awaiting_answers",
      "gate gate pending awaiting_approval",
    ],
    "the timeline: runs, a person's decisions as gates, other moves, and what waits now last; a hidden job is left out",
  );
  same(h.edges.length, h.nodes.length - 1, "an edge joins each node to the next");
  same(
    h.edges.map((e) => `${e.label}|${e.kind}`),
    ["issue|forward", "analysis|forward", "answers|forward", "analysis|forward", "approved analysis|forward", "diff|forward", "bounced back with review verdict|bounce", "bounced back with review verdict|bounce", "parked|aside", "resumed|aside", "resumed|aside", "resumed|aside"],
    "each edge is labelled with what the stage before handed over; a move back is a bounce",
  );
  same([h.bounces, h.rail.map((r) => `${r.stage}${r.visits > 1 ? `x${r.visits}` : ""}${r.current ? "*" : ""}`)], [1, ["discovered", "analyzingx2", "awaiting_answers", "awaiting_approvalx2*", "implementingx2", "review", "backlog"]], "the rail: every stage visited in lifecycle order with its visits, the current one marked, and the bounces counted");
  const gate = h.nodes.find((n) => n.type === "gate" && n.state === "approved") as Extract<(typeof h.nodes)[number], { type: "gate" }>;
  same([gate.by, gate.note, gate.at], ["ui", "looks right", at(30)], "a decided gate keeps who decided, the note and when");
  same(buildHandoff(flow).nodes.filter((n) => n.type === "run").length, 7, "nothing is hidden unless asked");
  same(buildHandoff({ ...flow, items: [], path: [] }), { nodes: [], edges: [], bounces: 0, rail: [{ stage: "awaiting_approval", visits: 1, current: true }] }, "a work item without runs has an empty timeline and its stage on the rail");

  const html = renderToStaticMarkup(createElement(HandoffTimeline, { handoff: h, labels, now: NOW }));
  const words = text(html);
  same(count(html, /<article class="ho-card ho-run/g), 6, "markup: a card per run");
  ok(/<a href="\/runs\/run1" class="ho-agent"[^>]*>FeatureAnalyst<\/a>/.test(html) && count(html, /<a href="\/runs\/run3" class="ho-open">Open run<\/a>/g) === 1, "markup: a run card links to the run page");
  ok(/<a href="\/runs\/run4\?node=toolu_9" class="ho-agent"/.test(html), "markup: a sub-agent's card links to its step inside the run it ran in");
  ok(words.includes("Analyzing → Awaiting Answers") || /Awaiting/.test(words), "markup: the stage moves a run made are listed");
  ok(words.includes("by FeatureAnalyst") && words.includes("2 questions"), "markup: … with who made them and the note");
  ok(words.includes("by CodeReviewer · bounce back") && words.includes("tests missing"), "markup: a move back is said to be a bounce back, in words");
  ok(words.includes("Approval gate") && words.includes("Approved") && /You moved it on to\s+Implementing\s*: looks right/.test(words), "markup: a decided gate says who moved it on, to where, and the note");
  ok(words.includes("Question") && words.includes("Answered"), "markup: an answered question is a gate node too");
  same(count(html, /class="ho-card ho-gate ho-gate-pending"/g), 2, "markup: what waits now is shown as pending");
  ok(/<a href="\/inbox\/gate%3ADEMO-12%3Ag2" class="ho-open">Decide in the inbox<\/a>/.test(html) && words.includes("Which format?"), "markup: a pending gate links to its inbox item");
  ok(words.includes("cost not reported") && words.includes("cost in its parent run") && words.includes("$0.50"), "markup: a cost is shown, or said to be unknown or part of the parent run");
  same(count(html, /class="ho-edge ho-edge-bounce" aria-label="Hand-off: bounced back/g), 2, "markup: a bounce edge is marked and named");
  ok(/<ol class="ho" aria-label="Hand-offs, in the order they happened">/.test(html), "markup: the timeline is an ordered list");
  ok(/class="ho-card ho-run is-live"/.test(html) && words.includes("Running"), "markup: a run that is going is marked live, with its status as a word");
  const newest = renderToStaticMarkup(createElement(HandoffTimeline, { handoff: h, labels, now: NOW, newestFirst: true }));
  ok(newest.indexOf("ho-gate-pending") < newest.indexOf("/runs/run1"), "markup: newest first turns the order round");
  ok(text(renderToStaticMarkup(createElement(HandoffTimeline, { handoff: buildHandoff({ ...flow, items: [] }), labels, now: NOW }))).includes("No agent run or decision is recorded"), "markup: an empty timeline says so");
  const rail = renderToStaticMarkup(createElement(StageRail, { handoff: h, labels }));
  ok(/aria-current="step"/.test(rail) && count(rail, /class="ho-rail-stage/g) === 7 && text(rail).includes("×2") && text(rail).includes("1 bounce back to an earlier stage."), "markup: the rail marks the current stage, repeated visits and the bounces");
}

// ---------------------------------------------------------------------------
// 2. Activity
// ---------------------------------------------------------------------------
{
  const runs: ActivityRun[] = [
    { id: "a", agentName: "Implementer", label: "Lifecycle Step", status: "running", startedAt: at(100), target: { type: "feature", key: "DEMO-1" } },
    { id: "b", agent: "feature-analyst", status: "done", startedAt: at(105), endedAt: at(115) },
    { id: "c", name: "pr-sync:1", status: "failed", startedAt: at(60), endedAt: at(70) },
    { id: "a", agentName: "Implementer", status: "running", startedAt: at(100) },
    { id: "d", agentName: "Old", status: "running", startedAt: at(-600) },
    { id: "e", agentName: "Broken", status: "running", startedAt: "not a date" },
  ];
  const a = buildActivity(runs, NOW);
  same(a.lanes.map((l) => [l.runId, l.agent, l.live, l.target ?? null]), [["d", "Old", true, null], ["a", "Implementer", true, "DEMO-1"], ["b", "feature-analyst", false, null]], "lanes: the running runs first, then those that ended a moment ago; one lane per run; an old ended run is gone");
  same([a.running, a.to, a.from], [2, NOW, NOW - 6 * 3_600_000], "the axis ends now and reaches back to the earliest lane, six hours at most");
  const [d, live, done] = a.lanes;
  same([d.clipped, d.left, d.width], [true, 0, 100], "a run that started before the axis is clipped at its start");
  same([live.left, live.width, live.clipped], [94.44, 5.56, false], "a live lane runs up to now");
  same([done.left, done.width], [95.83, 2.78], "an ended lane keeps its own length");
  ok(a.ticks[a.ticks.length - 1].label === "now" && a.ticks[a.ticks.length - 1].left === 100 && a.ticks[0].left >= 0 && a.ticks.length >= 3 && a.ticks.length <= 7, "ticks: a few, the last one now");
  const short = buildActivity([runs[0]], NOW);
  same([short.from, short.lanes[0].left, short.ticks.map((t) => t.label)], [NOW - 20 * 60_000, 0, ["20m", "15m", "10m", "5m", "now"]], "a short run sets a short axis");
  same(buildActivity([], NOW).lanes, [], "no run, no lane");
  same(buildActivity(Array.from({ length: 30 }, (_, i) => ({ id: `r${i}`, status: "running", startedAt: at(100 + i / 10) })), NOW).lanes.length, MAX_LANES, "the lanes are capped");
  same(buildActivity([runs[2]], NOW, { recentMs: 3_600_000 }).lanes.length, 1, "how long an ended run stays can be set");

  const html = renderToStaticMarkup(createElement(ActivityStrip, { activity: a, now: NOW }));
  const words = text(html);
  ok(/<a href="\/runs\/a" class="act-link" aria-label="Implementer on DEMO-1, running, 20m 00s\. Open the run\."/.test(html), "markup: a lane is a link to its run, and says agent, work item, status and time");
  same(count(html, /<li class="act-lane/g), 3, "markup: a lane per run");
  ok(/class="act-bar act-bar-running" style="left:94\.44%;width:5\.56%"/.test(html), "markup: the bar sits where the model put it");
  ok(words.includes("2 running") && words.includes("Running") && words.includes("Done"), "markup: the count of running runs, and each status as a word");
  ok(text(renderToStaticMarkup(createElement(ActivityStrip, { activity: buildActivity([], NOW), now: NOW }))).includes("Nothing is running"), "markup: an idle swarm says so");
}

// ---------------------------------------------------------------------------
// 3. Board
// ---------------------------------------------------------------------------
const feature = (key: string, stage: Stage, over: Partial<Feature> = {}): Feature => ({ key, title: `Title ${key}`, stage, questions: [], gates: [], repos: [], work: [], testRuns: [], logs: [], history: [], createdAt: at(0), updatedAt: at(90), ...over }) as unknown as Feature;
const features: Feature[] = [
  feature("DEMO-1", "implementing", { updatedAt: at(100), logs: [{ ts: at(100), level: "info", msg: "Implementer started" }] } as Partial<Feature>),
  feature("DEMO-2", "awaiting_approval", { updatedAt: at(95) }),
  feature("DEMO-3", "failed", { updatedAt: at(-60 * 24 * 20), error: "exit 1" }),
  feature("DEMO-4", "done", { updatedAt: at(-60 * 24 * 40) }),
  feature("DEMO-5", "canceled"),
  feature("DEMO-6", "candidate"),
  feature("DEMO-10", "analyzing", { title: "Export totals", updatedAt: at(80) }),
];
const record = (id: string, key: string, over: Partial<RunRecord> = {}): RunRecord => ({ id, kind: "step", name: "implementer", agent: "implementer", agentName: "Implementer", label: "Lifecycle Step", status: "running", startedAt: at(110), target: { type: "feature", key }, ...over }) as unknown as RunRecord;
const inboxItems: InboxItem[] = [
  { id: "gate:DEMO-2:g1", kind: "gate", key: "DEMO-2", title: "Title DEMO-2", request: "Approve DEMO-2 to enter `implementing`.", context: { stage: "awaiting_approval", detail: "## Analysis\n\nDo it.", lastRun: { id: "run2", agent: "FeatureAnalyst", label: "Lifecycle Step", status: "done" } }, since: at(95), parked: false, runId: "run2", node: "human:gate:DEMO-2:g1", actions: [{ id: "approve", label: "Approve", tone: "primary", input: "note", intent: { kind: "approve", key: "DEMO-2", gateId: "g1" } }, { id: "reject", label: "Reject", tone: "danger", input: "note", intent: { kind: "reject", key: "DEMO-2", gateId: "g1" } }, { id: "open", label: "Open work item", to: "/work/item/DEMO-2" }] },
  { id: "failed:DEMO-3", kind: "failed", key: "DEMO-3", title: "Title DEMO-3", request: "The run failed:\n\nexit 1", context: { stage: "failed" }, since: at(10), parked: false, actions: [{ id: "retry", label: "Retry", tone: "primary", intent: { kind: "retry", key: "DEMO-3" } }, { id: "resume", label: "Resume the step", recover: "DEMO-3" }] },
  { id: "question:DEMO-10:q1", kind: "question", key: "DEMO-10", title: "Export totals", request: "Which **format**?", context: {}, since: at(60), parked: false, actions: [{ id: "answer", label: "Send answer", tone: "primary", input: "answer", intent: { kind: "answer", key: "DEMO-10", questionId: "q1" } }] },
  { id: "connector:tracker", kind: "connector", title: "Connector tracker cannot work", request: "secret `TRACKER_TOKEN` has no value", context: {}, since: at(119), parked: false, actions: [{ id: "settings", label: "Open Connectors", tone: "primary", to: "/settings/connectors" }] },
  { id: "question:DEMO-9:q1", kind: "question", key: "DEMO-9", title: "Parked one", request: "Later?", context: {}, since: at(1), parked: true, actions: [] },
];
{
  const needs = (k: string) => k === "DEMO-2" || k === "DEMO-3";
  same(filterFeatures(features, NO_BOARD_FILTER, needs, NOW).map((f) => f.key), ["DEMO-1", "DEMO-2", "DEMO-3", "DEMO-4", "DEMO-10"], "the board shows work items in the flow: no candidate, canceled only when asked");
  same(filterFeatures(features, { ...NO_BOARD_FILTER, showCanceled: true }, needs, NOW).length, 6, "… canceled ones on request");
  same(filterFeatures(features, { ...NO_BOARD_FILTER, query: "  export " }, needs, NOW).map((f) => f.key), ["DEMO-10"], "the filter matches key or title, case ignored");
  same(filterFeatures(features, { ...NO_BOARD_FILTER, needsOnly: true }, needs, NOW).map((f) => f.key), ["DEMO-2", "DEMO-3"], "… or only what has something waiting");
  same(filterFeatures(features, { ...NO_BOARD_FILTER, stale: 14 }, needs, NOW).map((f) => f.key), ["DEMO-3"], "… or only what has been idle, finished work left out");
  const cols = groupColumns(filterFeatures(features, NO_BOARD_FILTER, needs, NOW));
  ok([...cols.values()].reduce((n, l) => n + l.length, 0) === 5 && [...cols.keys()][0] === "needs_you" && cols.get("needs_you")!.some((f) => f.key === "DEMO-2"), "columns: the engine's lifecycle columns, what needs the person first");
  const live = liveRuns([record("r1", "DEMO-1", { kind: "ask" }), record("r2", "DEMO-1"), record("r3", "DEMO-2", { status: "done" }), record("r4", "PR-1", { target: { type: "pr", key: "PR-1" } } as Partial<RunRecord>)] as BoardRun[]);
  same([...live.entries()].map(([k, r]) => [k, r.id]), [["DEMO-1", "r2"]], "a work item's live run: a running one of its own, the lifecycle step before a question run");
  const spend = spendByKey([record("r1", "DEMO-1", { usage: { costUsd: 1.25 } } as Partial<RunRecord>), record("r2", "DEMO-1", { usage: { costUsd: 0.5 } } as Partial<RunRecord>), record("r2", "DEMO-1", { usage: { costUsd: 0.5 } } as Partial<RunRecord>), record("r3", "DEMO-1"), record("r5", "DEMO-2")] as BoardRun[]);
  same([spend.get("DEMO-1"), spend.get("DEMO-2")], [{ costUsd: 1.75, measured: 2, unmeasured: 1 }, { costUsd: 0, measured: 0, unmeasured: 1 }], "what a work item has cost: the runs that reported one, counted once, and how many did not");
  const list = filterFeatures(features, NO_BOARD_FILTER, needs, NOW);
  same(sortFeatures(list, { key: "key", dir: "asc" }, spend, lifecycleNow().known, NOW).map((f) => f.key), ["DEMO-1", "DEMO-2", "DEMO-3", "DEMO-4", "DEMO-10"], "the list sorts keys by their number");
  same(sortFeatures(list, { key: "cost", dir: "desc" }, spend, lifecycleNow().known, NOW).map((f) => f.key).slice(0, 2), ["DEMO-1", "DEMO-2"], "… by cost");
  same(sortFeatures(list, { key: "updated", dir: "desc" }, spend, lifecycleNow().known, NOW)[0].key, "DEMO-1", "… by last change");
  same([nextSort({ key: "key", dir: "asc" }, "key"), nextSort({ key: "key", dir: "asc" }, "cost"), nextSort({ key: "cost", dir: "desc" }, "title")], [{ key: "key", dir: "desc" }, { key: "cost", dir: "desc" }, { key: "title", dir: "asc" }], "a header sorts by its column, a second press turns the order round");

  const byKey = inboxByKey(inboxItems.filter((i) => !i.parked));
  const props = { features, running: [record("r2", "DEMO-1")], recent: [record("r0", "DEMO-1", { status: "done", usage: { costUsd: 1.25 } } as Partial<RunRecord>)], inbox: byKey, now: NOW, onOpen: () => {}, onIntent: () => {}, onRequestClose: () => {}, selectionReset: 0 };
  const html = renderToStaticMarkup(createElement(Board, { ...props, initialView: "board" }));
  const words = text(html);
  ok(/role="toolbar" aria-label="Board view and filters"/.test(html) && /aria-pressed="true"[^>]*>Board</.test(html) && /aria-pressed="false"[^>]*>List</.test(html), "board: Board and List are a toggle in a toolbar");
  same(count(html, /<section class="wk-col wk-col-/g), [...groupColumns([]).keys()].length - 1, "board: a column per lifecycle group — the one for records the workflow has lost shows only when it holds one");
  ok(!/wk-col-not_in_workflow/.test(html), "board: no \"Not in this workflow\" column while every record is in a stage the workflow has");
  {
    // A record left in a stage a workflow edit removed: it is on the board, in a column that says so — never dropped, never a crash.
    const lost = renderToStaticMarkup(createElement(Board, { ...props, features: [...features, { ...features[0], key: "DEMO-77", title: "Left behind", stage: "security_review" as Stage }], initialView: "board" }));
    ok(/<section class="wk-col wk-col-not_in_workflow[^"]*" aria-label="Not in this workflow: 1"/.test(lost) && text(lost).includes("Left behind") && count(lost, /<li class="wk-card/g) === 6, "board: a record whose stage the workflow no longer has is shown in its own column");
    const lostList = text(renderToStaticMarkup(createElement(Board, { ...props, features: [{ ...features[0], key: "DEMO-77", title: "Left behind", stage: "security_review" as Stage }], initialView: "list" })));
    ok(lostList.includes("Left behind") && lostList.includes("Security review"), "list: … and it is listed, its stage named from its id");
  }
  ok(/<section class="wk-col wk-col-needs_you" aria-label="Needs you: 1"/.test(html), "board: a column says its name and count");
  ok(/<section class="wk-col wk-col-review is-empty" aria-label="Code review: 0"/.test(html), "board: a stage an agent works has its own column, marked when it holds nothing");
  const fewer = renderToStaticMarkup(createElement(Board, { ...props, initialView: "board", columns: workflowOf({ ...AGENTS, review: "", verifying: "" }).board }));
  ok(!/wk-col-review/.test(fewer) && /<section class="wk-col wk-col-no_agent[^"]*" aria-label="No agent: /.test(fewer) && count(fewer, /<li class="wk-card/g) === 5, "board: with a workflow edit the columns change, and every work item is still on it");
  same(count(renderToStaticMarkup(createElement(Board, { ...props, initialView: "board", columns: [] })), /<section class="wk-col/g), 0, "board: no workflow from the server yet, no columns");
  same(count(html, /<li class="wk-card/g), 5, "board: a card per work item shown");
  {
    // Column widths: every column has an edge to drag; a width a person set is kept in the browser and comes back.
    const columnsShown = count(html, /<section class="wk-col wk-col-/g);
    same([count(html, /<div class="wk-col-resize" role="separator" aria-orientation="vertical"/g), count(html, /aria-valuemin="160" aria-valuemax="720"/g), count(html, /<section class="wk-col [^>]*style=/g)], [columnsShown, columnsShown, 0], "board: each column has a resize edge with its limits, and none has a width of its own until one is set");
    ok(/aria-label="Width of the Code review column"/.test(html) && /title="Drag to resize; double-click for the shared width"/.test(html), "board: the edge says which column it sizes and how");
    const g = globalThis as any;
    const hadStorage = Object.prototype.hasOwnProperty.call(g, "localStorage");
    const storageBefore = g.localStorage;
    const store = new Map<string, string>();
    const withStored = (value: string | undefined, getItem?: () => string): string => {
      store.clear();
      if (value !== undefined) store.set("swarm.board.columnWidths", value);
      g.localStorage = { getItem: getItem ?? ((k: string) => store.get(k) ?? null), setItem: (k: string, v: string) => void store.set(k, v) };
      return renderToStaticMarkup(createElement(Board, { ...props, initialView: "board" }));
    };
    const styleOf = (markup: string, id: string): string | undefined => new RegExp(`<section class="wk-col wk-col-${id}[^"]*"[^>]*?style="([^"]*)"`).exec(markup)?.[1];
    const nowOf = (markup: string, title: string): string | undefined => new RegExp(`aria-label="Width of the ${title} column"[^>]*?aria-valuenow="(\\d+)"`).exec(markup)?.[1];
    try {
      const sized = withStored(JSON.stringify({ implementing: 320.4, review: 9999, done: 10, analyzing: "wide", testing: null, ghost: 300 }));
      same([styleOf(sized, "implementing"), styleOf(sized, "review"), styleOf(sized, "done"), styleOf(sized, "analyzing"), styleOf(sized, "testing"), styleOf(sized, "needs_you")], ["flex:0 0 320px", "flex:0 0 720px", "flex:0 0 160px", undefined, undefined, undefined], "board: a stored width fixes its column — within the limits; a value that is no width, and a column without one, share the room");
      same([nowOf(sized, "Code review"), nowOf(sized, "Needs you"), count(sized, /<section class="wk-col wk-col-/g)], ["720", undefined, columnsShown], "board: the edge reports the width in effect, and a width for a column the workflow does not have changes nothing");
      same([count(withStored("{not json"), /<section class="wk-col [^>]*style=/g), count(withStored("[320]"), /<section class="wk-col [^>]*style=/g), count(withStored(undefined, () => { throw new Error("blocked"); }), /<section class="wk-col wk-col-/g)], [0, 0, columnsShown], "board: stored widths that cannot be read — broken, of the wrong shape, or storage that refuses — leave the shared width");
    } finally {
      if (hadStorage) g.localStorage = storageBefore;
      else delete g.localStorage;
    }

    // The edge itself: dragging, the arrow keys, Home and a double-click.
    const sizes: number[] = [];
    let resets = 0;
    const edge = (width: number | undefined) => (ColumnResizer({ title: "Done", width, onResize: (w) => void sizes.push(w), onReset: () => void resets++ }) as any).props;
    const column = { getBoundingClientRect: () => ({ width: 300 }) };
    let prevented = 0;
    const keyEvent = (key: string) => ({ key, currentTarget: { parentElement: column }, preventDefault: () => void prevented++ });
    edge(undefined).onKeyDown(keyEvent("ArrowRight"));
    edge(undefined).onKeyDown(keyEvent("ArrowLeft"));
    edge(400).onKeyDown(keyEvent("ArrowRight"));
    edge(400).onKeyDown(keyEvent("Home"));
    edge(400).onKeyDown(keyEvent("Enter"));
    edge(400).onDoubleClick();
    same([sizes.splice(0), resets, prevented], [[324, 276, 424], 2, 4], "board: the arrow keys widen or narrow a column by a step — from the width it has on screen when none is set; Home and a double-click give the shared width back; other keys are left alone");
    const listeners = new Map<string, (ev: any) => void>();
    const classes = new Set<string>();
    const hadWindow = Object.prototype.hasOwnProperty.call(g, "window");
    const hadDocument = Object.prototype.hasOwnProperty.call(g, "document");
    const [windowBefore, documentBefore] = [g.window, g.document];
    g.window = { addEventListener: (t: string, f: (ev: any) => void) => void listeners.set(t, f), removeEventListener: (t: string) => void listeners.delete(t) };
    g.document = { body: { classList: { add: (c: string) => void classes.add(c), remove: (c: string) => void classes.delete(c) } } };
    try {
      edge(undefined).onPointerDown({ button: 2, clientX: 500, currentTarget: { parentElement: column }, preventDefault: () => {} });
      same([listeners.size, classes.size], [0, 0], "board: only the main button drags the edge");
      edge(undefined).onPointerDown({ button: 0, clientX: 500, currentTarget: { parentElement: column }, preventDefault: () => {} });
      same([[...listeners.keys()].sort(), [...classes]], [["pointercancel", "pointermove", "pointerup"], ["wk-resizing"]], "board: while the edge is held the page follows the pointer");
      listeners.get("pointermove")!({ clientX: 560 });
      listeners.get("pointermove")!({ clientX: 420 });
      const move = listeners.get("pointermove")!;
      listeners.get("pointerup")!({});
      same([sizes.splice(0), listeners.size, classes.size], [[360, 220], 0, 0], "board: dragging sizes the column by how far the pointer went from where it was held, and letting go ends it");
      move({ clientX: 900 });
      same(listeners.size, 0, "board: … nothing is left listening");
      sizes.length = 0;
    } finally {
      if (hadWindow) g.window = windowBefore;
      else delete g.window;
      if (hadDocument) g.document = documentBefore;
      else delete g.document;
    }
  }
  ok(/<button type="button" class="wk-open"[^>]*>Title DEMO-1<\/button>/.test(html), "board: a card's title is a button (keyboard reachable) that opens the work item");
  ok(/class="wk-card is-running"/.test(html) && /<a href="\/runs\/r2" class="wk-live"/.test(html) && words.includes("Implementer"), "board: a card with a live run shows the agent and links to the run");
  ok(/<a href="\/inbox\/gate%3ADEMO-2%3Ag1" class="wk-needs wk-needs-waiting"/.test(html) && words.includes("Approval"), "board: a card with something waiting says what, as a link to the inbox item");
  ok(/<a href="\/inbox\/failed%3ADEMO-3" class="wk-needs wk-needs-error"/.test(html), "board: a failed work item links to its inbox item");
  ok(words.includes("$1.25+"), "board: the cost so far, marked as a lower bound while a run is going");
  ok(words.includes("Needs you (3)") && words.includes("5 of 7"), "board: the toolbar counts what needs the person and what is shown");
  const listHtml = renderToStaticMarkup(createElement(Board, { ...props, initialView: "list" }));
  ok(/<table class="wk-list"/.test(listHtml) && count(listHtml, /<tbody>[\s\S]*<\/tbody>/g) === 1 && count(listHtml, /<tr/g) === 6, "list: a table with a row per work item");
  ok(/<th scope="col" aria-sort="descending"><button type="button" class="wk-sort"/.test(listHtml) && count(listHtml, /aria-sort="none"/g) >= 4, "list: sortable headers are buttons, and the sorted column says its order");
  ok(/<a href="\/runs\/r2"/.test(listHtml) && /href="\/inbox\/gate%3ADEMO-2%3Ag1"/.test(listHtml), "list: the live run and the waiting item are links there too");
}

// ---------------------------------------------------------------------------
// 4. Inbox
// ---------------------------------------------------------------------------
{
  const counts = countInbox(inboxItems);
  same(counts, { total: 4, parked: 1, byKind: { gate: 1, failed: 1, question: 1, connector: 1 } }, "counts: what waits now by kind, parked apart");
  same(KIND_ORDER, ["failed", "blocked", "connector", "automation", "question", "gate", "signoff"], "the kinds in the server's order");
  same(visibleItems(inboxItems, null, false).length, 4, "the list leaves parked items out");
  same([visibleItems(inboxItems, "question", false).map((i) => i.id), visibleItems(inboxItems, "question", true).length], [["question:DEMO-10:q1"], 2], "… filters by kind, and shows parked ones on request");
  same([selectedItem(inboxItems, "failed:DEMO-3")?.id, selectedItem(inboxItems, "gone")?.id, selectedItem([], "x")], ["failed:DEMO-3", "gate:DEMO-2:g1", undefined], "the item shown: the one named, else the first");
  same([...inboxByKey(inboxItems).keys()], ["DEMO-2", "DEMO-3", "DEMO-10", "DEMO-9"], "items by work item; a connector problem belongs to none");
  same([waited(at(119.5), NOW), waited(at(95), NOW), waited(at(0), NOW), waited(at(-60 * 72), NOW), waited("x", NOW)], ["just now", "25m", "2h", "3d", "just now"], "how long something has waited");
  const [approve, reject] = inboxItems[0].actions;
  const answer = inboxItems[2].actions[0];
  same([actionReady(answer, "  "), actionReady(answer, "CSV"), actionReady(approve, "")], [false, true, true], "an answer has to say something; a note is optional");
  same([actionIntent(approve, ""), actionIntent(reject, " not yet "), actionIntent(answer, " CSV "), actionIntent(inboxItems[3].actions[0], "x"), actionIntent(inboxItems[1].actions[0], "ignored")], [{ kind: "approve", key: "DEMO-2", gateId: "g1" }, { kind: "reject", key: "DEMO-2", gateId: "g1", note: "not yet" }, { kind: "answer", key: "DEMO-10", questionId: "q1", answer: "CSV" }, null, { kind: "retry", key: "DEMO-3" }], "the intent an action sends, with the person's text where it takes one");
  same([inboxPath(), inboxPath("gate:DEMO-2:g1"), inboxRunPath(inboxItems[0]), inboxRunPath(inboxItems[1])], ["/inbox", "/inbox/gate%3ADEMO-2%3Ag1", "/runs/run2?node=human%3Agate%3ADEMO-2%3Ag1", undefined], "addresses: the item, and its step in the run that raised it");
  same([inboxIdOfNode("human:gate:DEMO-2:g1"), inboxIdOfNode("question:DEMO-10:q1"), inboxIdOfNode("human:h1"), inboxIdOfNode("toolu_1")], ["gate:DEMO-2:g1", "question:DEMO-10:q1", undefined, undefined], "a trace step of a person's request names its inbox item");
  same(parsePath(inboxPath("gate:DEMO-2:g1")), { section: "inbox", view: "inbox", inboxItem: "gate:DEMO-2:g1" }, "the inbox item is part of the address");
  same(buildPath({ section: "inbox", view: "inbox", inboxItem: "gate:DEMO-2:g1" }), "/inbox/gate%3ADEMO-2%3Ag1", "… and written back the same");

  const base = { items: inboxItems, counts, now: NOW, loaded: true, onAct: () => {}, stageLabel: labels.stage };
  const html = renderToStaticMarkup(createElement(Inbox, base));
  const words = text(html);
  ok(/<p class="sr-only" role="status" aria-live="polite">4 waiting for you<\/p>/.test(html), "inbox: a live region says how many wait");
  same(count(html, /<a href="\/inbox\/[^"]+" class="ib-item/g), 4, "inbox: a link per waiting item, parked ones not listed");
  ok(html.indexOf("/inbox/gate%3ADEMO-2%3Ag1") < html.indexOf("/inbox/failed%3ADEMO-3"), "inbox: in the order the server gave");
  ok(/aria-pressed="true"[^>]*>All 4</.test(html) && words.includes("Questions 1") && words.includes("Approvals 1") && words.includes("Failed runs 1") && words.includes("Connector problems 1") && words.includes("Parked 1"), "inbox: filters by kind with their counts");
  ok(/class="ib-item is-on" aria-current="true"/.test(html) && /<h2 id="ib-detail-title"[^>]*><span class="ib-key">DEMO-2<\/span>Title DEMO-2<\/h2>/.test(html), "inbox: without a named item the first one is open");
  ok(words.includes("Approve DEMO-2 to enter implementing") && /<code>implementing<\/code>/.test(html), "inbox: the request, rendered as Markdown");
  ok(/<label for="inbox-text-gate_DEMO-2_g1">Note \(optional\)<\/label><textarea id="inbox-text-gate_DEMO-2_g1"/.test(html), "inbox: a labelled note field for a gate");
  ok(/<div class="ib-actions" role="group" aria-label="Outcomes"><button type="button" class="btn btn-sm btn-primary">Approve<\/button><button type="button" class="btn btn-sm btn-ghost btn-danger">Reject<\/button><a href="\/work\/item\/DEMO-2"/.test(html), "inbox: the outcomes inline — approve, reject, open the work item");
  ok(/<a href="\/runs\/run2\?node=human%3Agate%3ADEMO-2%3Ag1">Open the step of the run that raised this<\/a>/.test(html) && /<a href="\/runs\/run2">FeatureAnalyst · Lifecycle Step<\/a>/.test(html), "inbox: the context links to the run and to the step that raised it");
  ok(words.includes("Awaiting") && /<h2[^>]*>Analysis<\/h2>|Analysis/.test(html) && words.includes("waiting 25m"), "inbox: the stage, the analysis and how long it has waited");
  const q = renderToStaticMarkup(createElement(Inbox, { ...base, selectedId: "question:DEMO-10:q1" }));
  ok(/<label for="inbox-text-question_DEMO-10_q1">Your answer<\/label>/.test(q) && /<button type="button" class="btn btn-sm btn-primary" disabled="" title="Write the answer first">Send answer<\/button>/.test(q), "inbox: a question takes an answer, and cannot be sent empty");
  ok(/<strong>format<\/strong>/.test(q), "inbox: the question is rendered as Markdown");
  const c = renderToStaticMarkup(createElement(Inbox, { ...base, selectedId: "connector:tracker" }));
  ok(/<a href="\/settings\/connectors" class="btn btn-sm btn-primary">Open Connectors<\/a>/.test(c) && text(c).includes("Connector problem"), "inbox: a connector problem leads to the connectors");
  const f = renderToStaticMarkup(createElement(Inbox, { ...base, selectedId: "failed:DEMO-3", busy: new Set(["failed:DEMO-3"]) }));
  same(count(f, /<button type="button" class="btn btn-sm[^"]*" disabled="">Sending…<\/button>/g), 2, "inbox: while an outcome is being sent its buttons are off");
  const parked = renderToStaticMarkup(createElement(Inbox, { ...base, selectedId: "question:DEMO-9:q1" }));
  ok(text(parked).includes("Parked · waiting") && count(parked, /<a href="\/inbox\/[^"]+" class="ib-item/g) === 5, "inbox: a parked item the address names is shown");
  ok(text(renderToStaticMarkup(createElement(Inbox, { ...base, selectedId: "gate:GONE-1:g" }))).includes("That item is no longer waiting"), "inbox: an item that was decided meanwhile is said to be gone");
  ok(text(renderToStaticMarkup(createElement(Inbox, { ...base, items: [], counts: countInbox([]) }))).includes("Nothing is waiting for you"), "inbox: an empty inbox says so");
  ok(text(renderToStaticMarkup(createElement(Inbox, { ...base, items: [], counts: countInbox([]), loaded: false }))).includes("Loading"), "inbox: … and is not called empty before it is read");
  ok(/role="alert"[^>]*>The inbox could not be read: offline/.test(renderToStaticMarkup(createElement(Inbox, { ...base, error: "offline" }))), "inbox: a failed read is an alert, and the last list stays");
}

// ---------------------------------------------------------------------------
// 5. A person's request in the run: a node of the graph, linked to the inbox
// ---------------------------------------------------------------------------
{
  const events = traceOf(claudeCodeAdapter, "done.log", "done");
  const last = events[events.length - 1];
  const request = { seq: last.seq + 1, ts: at(10), tsSource: "observed", type: "human.request", id: "gate:DEMO-12:g1", kind: "gate", prompt: "Approve DEMO-12 to enter `implementing`.", options: ["approve", "reject"], external: true } as unknown as TraceEvent;
  const response = { seq: last.seq + 2, ts: at(30), tsSource: "observed", type: "human.response", id: "gate:DEMO-12:g1", kind: "gate", answer: "approved: go ahead", actor: "the operator", external: true } as unknown as TraceEvent;
  const waitingState = applyEvents(emptyTrace("r1"), [...events, request]);
  const tree = buildTree(waitingState);
  const id = "human:gate:DEMO-12:g1";
  ok(tree.steps.has(id), "the request is a step of the run");
  const g = buildGraph(tree, { mode: "expanded" });
  ok(g.nodes.some((n) => n.id === id), "… and a node of the run graph");
  const noop = () => {};
  const html = renderToStaticMarkup(createElement(Inspector, { runId: "r1", tree, state: waitingState, selected: id, aggregates: new Map(), onSelect: noop }));
  const words = text(html);
  ok(words.includes("Waiting on a person") && /<a href="\/inbox\/gate%3ADEMO-12%3Ag1">Decide in the inbox<\/a>/.test(html), "inspector: a request that waits links to its inbox item");
  ok(words.includes("Approve DEMO-12"), "inspector: … and shows what is asked");
  const decidedState = applyEvents(waitingState, [response]);
  const decided = renderToStaticMarkup(createElement(Inspector, { runId: "r1", tree: buildTree(decidedState), state: decidedState, selected: id, aggregates: new Map(), onSelect: noop }));
  ok(text(decided).includes("Decided") && text(decided).includes("approved: go ahead") && text(decided).includes("the operator") && !decided.includes("Decide in the inbox"), "inspector: once decided it shows the answer and who gave it, and no longer points to the inbox");
}

// ---------------------------------------------------------------------------
// 6. Deciding on the step; a decision days later; a gate raised again
// ---------------------------------------------------------------------------
{
  const events = traceOf(claudeCodeAdapter, "done.log", "done");
  const last = events[events.length - 1];
  const started = Date.parse(events[0].ts);
  const ended = Date.parse(last.ts);
  const day = 86_400_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const human = (seq: number, ms: number, type: "human.request" | "human.response", id: string, more: Record<string, unknown> = {}) => ({ seq, ts: iso(ms), tsSource: "observed", type, id, kind: "gate", external: true, ...more }) as unknown as TraceEvent;
  const id1 = "gate:DEMO-2:g1";
  const before = buildTree(applyEvents(emptyTrace("r1"), events));
  const two = applyEvents(emptyTrace("r1"), [...events, human(last.seq + 1, ended + 2000, "human.request", id1, { prompt: "Approve DEMO-2" }), human(last.seq + 2, ended + 2 * day, "human.response", id1, { answer: "rejected: not yet", actor: "the operator" })]);
  const tree = buildTree(two);
  const step = tree.steps.get(`human:${id1}`)!;
  same([tree.startMs, tree.endMs], [before.startMs, before.endMs], "a gate decided two days after the run ended does not stretch the run's time axis");
  ok(step.startMs !== undefined && step.endMs !== undefined && step.endMs <= (before.endMs as number) && step.startMs <= step.endMs, "… the step is drawn where the run ended");
  same([step.ownMs, step.status], [2 * day - 2000, "ok"], "… and how long the person took is the step's own duration");
  ok(started <= (step.startMs as number), "(the step is within the run)");

  // The same gate raised a second time is its own step, under its own id.
  const id2 = `${id1}#2`;
  const again = applyEvents(two, [human(last.seq + 3, ended + 3 * day, "human.request", id2, { prompt: "Approve DEMO-2" })]);
  const tree2 = buildTree(again);
  same([tree2.steps.get(`human:${id1}`)?.status, tree2.steps.get(`human:${id2}`)?.status, tree2.endMs], ["ok", "waiting", before.endMs], "a gate raised again is a second step: the first stays decided, the second waits");
  same([inboxIdOfNode(`human:${id2}`), inboxIdOfNode(`human:${id1}`), inboxIdOfNode("human:question:K:q1#12")], [id1, id1, "question:K:q1"], "every round's step names the same inbox item");

  const noop = () => {};
  const sent: string[] = [];
  const item = { ...inboxItems[0], node: `human:${id2}`, runId: "r1" };
  const withInbox = (selected: string, items: InboxItem[] = [item]) => renderToStaticMarkup(createElement(InboxContext.Provider, { value: { items, busy: new Set<string>(), onAct: (i, a) => void sent.push(`${i.id}:${a.id}`) } }, createElement(Inspector, { runId: "r1", tree: tree2, state: again, selected, aggregates: new Map(), onSelect: noop })));
  const waiting = withInbox(`human:${id2}`);
  ok(/<div class="ib-actions" role="group" aria-label="Outcomes">/.test(waiting) && />Approve<\/button>/.test(waiting) && />Reject<\/button>/.test(waiting) && /<textarea id="inbox-text-gate_DEMO-2_g1"/.test(waiting), "inspector: a request that waits carries its outcomes as buttons, with the note field");
  ok(!waiting.includes("Open work item") && /<a href="\/inbox\/gate%3ADEMO-2%3Ag1">Open in the inbox<\/a>/.test(waiting), "… and still links to the inbox item, where its context is");
  const first = withInbox(`human:${id1}`);
  ok(!/class="ib-actions"/.test(first) && text(first).includes("rejected: not yet"), "inspector: the step of the earlier round shows its answer and offers nothing");
  ok(!/class="ib-actions"/.test(withInbox(`human:${id2}`, [])) && /Decide in the inbox/.test(withInbox(`human:${id2}`, [])), "inspector: a request the inbox does not hold has no buttons, only the link");
  const actions = renderToStaticMarkup(createElement(ItemActions, { item: inboxItems[2], busy: false, onAct: noop }));
  ok(/<button[^>]*disabled=""[^>]*title="Write the answer first"[^>]*>Send answer<\/button>/.test(actions), "the outcomes: an answer cannot be sent empty");
}

// ---------------------------------------------------------------------------
// 7. The inbox: what cannot be read is not called empty; the diff; error text is text
// ---------------------------------------------------------------------------
{
  const base = { items: [] as InboxItem[], counts: countInbox([]), now: NOW, onAct: () => {} };
  const failed = renderToStaticMarkup(createElement(Inbox, { ...base, loaded: false, error: "500 Internal Server Error" }));
  ok(/role="alert"/.test(failed) && !text(failed).includes("Nothing is waiting") && !text(failed).includes("Loading"), "inbox: a first read that failed shows the error, and does not claim that nothing waits");
  ok(text(renderToStaticMarkup(createElement(Inbox, { ...base, loaded: true }))).includes("Nothing is waiting for you"), "… an inbox that was read and is empty says so");
  const withDiff = renderToStaticMarkup(createElement(Inbox, { items: inboxItems, counts: countInbox(inboxItems), now: NOW, loaded: true, onAct: () => {}, renderDiff: (key: string) => createElement("div", { className: "diff-of" }, `diff of ${key}`) }));
  ok(/<div class="ib-diff"><div class="diff-of">diff of DEMO-2<\/div><\/div>/.test(withDiff), "inbox: the context panel holds the work item's changes beside its state and last run");

  // What Markdown renders to is reduced to what Markdown can mean.
  const md = (source: string) => renderToStaticMarkup(createElement(Markdown, { source }));
  const hostile = ['<form action=//evil.example><button formaction="//evil.example/x">go</button></form>', "<base href=//evil.example/>", '<meta http-equiv=refresh content="0;url=//evil.example">', '<a href="jav&#x61;script:alert(1)">x</a>', "[x](jav&#x61;script:alert(1))", '<a href="java\tscript:alert(1)">x</a>', '<a href=" JAVASCRIPT:alert(1)">x</a>', '<a href="data:text/html,x">x</a>', "<img src=x onerror=alert(1)>", '<img title="a onerror=alert(1) >', "<svg/onload=alert(1)>", "<iframe src=//evil.example></iframe>", "<style>*{display:none}</style>", "<script>alert(1)</script>", '<div onclick="alert(1)">x</div>', "<object data=x></object><embed src=x>", '<input type="text" name="token" autofocus onfocus=alert(1)>', "<details open ontoggle=alert(1)>x</details>"];
  for (const h of hostile) {
    const out = md(h);
    const tags = [...out.matchAll(/<([a-z0-9]+)((?:\s[^>]*)?)>/g)];
    ok(tags.every(([, tag]) => ["div", "p", "a", "img", "details", "input", "br"].includes(tag)) && !/\s(on[a-z]+|action|formaction|http-equiv|srcdoc|style|name|autofocus)=/i.test(tags.map((t) => t[2]).join(" ")) && !/href="[^"]*(script|data):/i.test(out) && !/<a [^>]*href="(?!https?:|mailto:|\/|#|\.)/.test(out.replace(/href="[\w.-]+(\/|")/g, "")), `markdown: nothing that acts comes through — ${h.slice(0, 40)} → ${out}`);
  }
  const fine = md("# Title\n\n[ok](https://example.com/a?b=1&c=2) [mail](mailto:a@example.com) [rel](docs/a.md) ![i](/img/a.png)\n\n- [x] done\n- [ ] todo\n\n| a | b |\n|:--|--:|\n| 1 | 2 |\n\n```ts\nconst a = \"<b>\";\n```\n\n> quote **bold** `code`");
  ok(/<h1>Title<\/h1>/.test(fine) && /<a href="https:\/\/example.com\/a\?b=1&amp;c=2" rel="noopener noreferrer">ok<\/a>/.test(fine) && /<a href="mailto:a@example.com"/.test(fine) && /<a href="docs\/a.md"/.test(fine) && /<img src="\/img\/a.png" alt="i"\/?>/.test(fine), `markdown: headings, links (http, mail, relative) and images are kept (${fine.slice(0, 300)})`);
  ok(/<input type="checkbox" disabled checked>/.test(fine) && /<th align="left">a<\/th>/.test(fine) && /<pre><code class="language-ts">const a = &quot;&lt;b&gt;&quot;;/.test(fine) && /<blockquote>/.test(fine) && /<strong>bold<\/strong>/.test(fine), "markdown: task lists, tables, code and quotes are kept");
  same([safeUrl("https://a.example/x", true), safeUrl("//a.example/x", true), safeUrl("mailto:a@b.c", true), safeUrl("mailto:a@b.c", false), safeUrl("a/b:c", true), safeUrl("vbscript:x", true), safeUrl("java&Tab;script:x", true), safeUrl("#top", false), safeUrl("https&colon;//x", true)], [true, true, true, false, true, false, false, true, false], "an address is kept when it is http(s), mail (links only) or relative — and never when a character reference could spell its scheme");
  same(sanitizeHtml("<constructor a=b> <toString> <__proto__>"), "&lt;constructor a=b&gt; &lt;toString&gt; &lt;__proto__&gt;", "a tag named like a built-in property is text, not a crash");
  same(sanitizeHtml("a < b and <b>c</b> <!-- gone --><nope>"), "a &lt; b and <b>c</b> &lt;nope&gt;", "the reduction itself: listed tags written out again, anything else as text, comments dropped");

  const newest = renderToStaticMarkup(createElement(HandoffTimeline, { handoff: buildHandoff(flow), labels, now: NOW, newestFirst: true }));
  ok(/aria-label="Hand-offs, the latest first"/.test(newest) && /aria-label="Hand-offs, in the order they happened"/.test(renderToStaticMarkup(createElement(HandoffTimeline, { handoff: buildHandoff(flow), labels, now: NOW }))), "the timeline's label says the order it is shown in");
}

console.log(`ui work + inbox: ok — ${checks} checks`);
