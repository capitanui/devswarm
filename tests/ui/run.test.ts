/**
 * The run page (UI redesign, build steps 3, 4 and 5), without a browser.
 * The traces are the fixture logs of both harnesses through the server's
 * own trace builder (run-fixtures.ts), so the client is tested on the
 * events the server sends.
 *
 *   1. the run model — events applied by seq (a page read twice changes
 *      nothing, a turn written in pieces is put together, streamed text is
 *      kept until its block arrives) and the tree of steps: tool calls
 *      under their turn, a sub-agent's turns under its call, times, tokens,
 *      cost and error counts rolled up, a sub-agent's cost attributed to it;
 *   2. search and filters — by tool, by connector, errors only, text; a
 *      match is shown with its parents; stepping through matches; marking;
 *   3. the waterfall's logic — rows, collapsed parents, row windowing, bars
 *      on the time axis, zoom, the treegrid keys;
 *   4. the graph — the layout of a known run node by node (expanded and
 *      aggregated), a sub-agent's lane, the cap with its count, edges, fit,
 *      zoom, culling;
 *   5. the header's summary and the formats: totals say what they cover;
 *   6. following a run — pages, then the stream from the cursor, batches
 *      per frame, a reconnect with `after=<seq>`, a reset, the end; and the
 *      same against the server's own handlers on a store in a throwaway
 *      directory;
 *   7. the components rendered to static markup, for both harnesses: the
 *      header, the treegrid and its ARIA, the inspector of a model turn and
 *      of a failed tool call (its input is kept), the graph in both modes
 *      with the same step selected as in the waterfall, a live run with its
 *      partial output, and a 5,000-step run of which only a window is drawn.
 *
 *   8. what the review of the run page found — the graph walked with the
 *      keyboard (every node reachable, the focused node kept in the page),
 *      steps the graph has no node for counted, marks at the right place
 *      whatever lower-casing does to the text, streamed text placed under
 *      its sub-agent, the resumed session in the header, one "Ended" row;
 *   9. traces that are empty, cut short or malformed: every prefix of every
 *      fixture, and events with fields missing, go through the model, the
 *      search, the layout and every component without a throw.
 *
 * Nothing is drawn and no harness is started: this checks structure and
 * behaviour, not appearance. Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadConfig } from "../../engine/config.ts";
import { TraceStore, type TracedRun } from "../../ui/server/trace-store.ts";
import { followTrace, parseCursor, tracePage } from "../../ui/server/trace-routes.ts";
import { useDataDir } from "../data-dir.ts";
import { PRICES, START, claudeCodeAdapter, codexAdapter, traceOf } from "./run-fixtures.ts";

import { ROOT_ID, applyEvents, buildTree, callsTitle, emptyTrace, inputSummary, oneLine, pathTo, payloadText, runTotals, stepDuration, subagentStats, type TraceState, type TraceTree } from "../../ui/client/src/run/traceModel.ts";
import { NO_FILTER, SearchIndex, facets, highlight, matchSteps, stepMatch } from "../../ui/client/src/run/traceSearch.ts";
import { barOf, treeKey, visibleRows, windowRows, zoomWindow } from "../../ui/client/src/run/rows.ts";
import { AGGREGATE_ABOVE, GAP_X, GAP_Y, NODE_H, NODE_W, aggregate, buildGraph, defaultMode, edgePath, fitView, focusStop, graphKey, inSight, mounted, reveal, wheelAction, zoomAt, type Graph } from "../../ui/client/src/run/graphLayout.ts";
import { fmtBytes, fmtCost, fmtMs, fmtTokens } from "../../ui/client/src/run/format.ts";
import { summarise } from "../../ui/client/src/run/summary.ts";
import { compareRuns, figuresOf } from "../../ui/client/src/run/compareModel.ts";
import { CompareView } from "../../ui/client/src/run/Compare.tsx";
import { TraceFollower, backoffMs, traceBlobUrl, tracePageUrl, traceStreamUrl, type FollowerDeps, type FollowerSnapshot, type StreamLike } from "../../ui/client/src/run/runStream.ts";
import type { TraceEvent, TracePage } from "../../ui/client/src/run/traceTypes.ts";
import { RunView } from "../../ui/client/src/run/RunPage.tsx";
import { Waterfall } from "../../ui/client/src/run/Waterfall.tsx";
import { GraphCanvas, nodeKicker } from "../../ui/client/src/run/GraphCanvas.tsx";
import { Inspector } from "../../ui/client/src/run/Inspector.tsx";
import { createElement, renderToStaticMarkup } from "../../ui/client/src/shell/testing.ts";

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

const stateOf = (events: TraceEvent[]): TraceState => applyEvents(emptyTrace("r1"), events);
const T0 = Date.parse(START);

const done = traceOf(claudeCodeAdapter, "done.log", "done");
const coordinator = traceOf(claudeCodeAdapter, "coordinator.log", "done");
const failed = traceOf(claudeCodeAdapter, "failed.log", "failed");
const usage = traceOf(claudeCodeAdapter, "trace-usage.log", "done");
const codexDone = traceOf(codexAdapter, "codex-documented/done.jsonl", "done");
const codexTwo = traceOf(codexAdapter, "codex-documented/two-turns.jsonl", "done");

// ---------------------------------------------------------------------------
// 1. The run model
// ---------------------------------------------------------------------------
{
  const s = stateOf(done);
  same([s.lastSeq, s.count, s.final, s.live, s.started?.harness, s.ended?.status], [done.length, done.length, true, false, "claude-code", "done"], "a finished run: every event applied, the trace is final");
  same([...s.turns.keys()], ["t1", "t2", "t3"], "turns are kept by id, in the order they began");
  same(s.turns.get("t1")!.blocks.map((b) => b.kind), ["thinking", "text"], "a turn written in pieces (partial, then whole) is one turn with all its blocks");
  ok(s.calls.get("toolu_01")!.result && !s.calls.get("toolu_05")!.result, "a call is paired with its result by id; one without stays open");

  // Applied in pieces, twice over, the result is the same.
  let piecewise = emptyTrace("r1");
  for (let i = 0; i < done.length; i += 4) {
    piecewise = applyEvents(piecewise, done.slice(i, i + 4));
    piecewise = applyEvents(piecewise, done.slice(Math.max(0, i - 2), i + 4));
  }
  same([piecewise.count, piecewise.lastSeq], [done.length, done.length], "events at or before the cursor are skipped: an overlapping page adds nothing");
  same(JSON.stringify([...buildTree(piecewise).steps.values()]), JSON.stringify([...buildTree(s).steps.values()]), "… and the tree is the same however the events arrived");

  const tree = buildTree(s);
  same(tree.order, [ROOT_ID, "t1", "toolu_01", "t2", "toolu_02", "toolu_03", "toolu_04", "t3", "toolu_05", "toolu_06"], "the tree: the run, its turns in order, each turn's tool calls under it");
  same(tree.count, 9, "… nine steps under the run");
  const step = (id: string) => tree.steps.get(id)!;
  same([step("toolu_03").parentId, step("toolu_03").depth, step("toolu_03").kind, step("toolu_03").name, step("toolu_03").tool, step("toolu_03").connector], ["t2", 2, "tool", "mcp__tracker__get_issue", "get_issue", "tracker"], "a tool call names its tool and its connector");
  same([step("toolu_01").connector, step("toolu_01").detail], ["built-in", "npx tsx engine/cli.ts feature DEMO-12"], "a harness's own tool is built-in; the main argument says what the call is about");
  same([step("t1").title, step("t1").detail, step("t2").title], ["I'll check the feature record.", "claude-opus-4-5", "Calls Read, get_issue, ToolSearch"], "a turn is called by what it said, and by its model; one that said nothing by the tools it called");
  same([callsTitle([]), callsTitle(["Bash"]), callsTitle(["Bash", "Read", "Bash"]), callsTitle(["a", "b", "c", "d", "e"])], ["", "Calls Bash", "Calls Bash ×2, Read", "Calls a, b, c and 2 more"], "… each tool once, with a count, and no more than three names");
  same([step("toolu_01").status, step("toolu_05").status, step("t3").status, step(ROOT_ID).status], ["ok", "cut", "ok", "ok"], "statuses: answered, cut off (the run ended before the answer), done");
  same([step("toolu_01").startMs! - T0, step("toolu_01").endMs! - T0, step("toolu_01").ownMs, stepDuration(step("toolu_01"))], [3000, 4000, 1000, 1000], "a call's time: from the call to its result");
  same([step("t1").startMs! - T0, step("t1").endMs! - T0, stepDuration(step("t1"))], [0, 4000, 4000], "a parent spans its children");
  same([step(ROOT_ID).tokenTotal, step(ROOT_ID).costUsd, step(ROOT_ID).cost, stepDuration(step(ROOT_ID))], [652050, 1.2345, "known", 60_000], "the run: the totals its harness reported when it ended");
  same([step("t1").cost, step("t1").costUsd, step("toolu_01").cost], ["unknown", undefined, "none"], "a turn the harness gave no usage for costs `unknown`, not zero; a tool call has no cost of its own");
  same(pathTo(tree, "toolu_03"), [ROOT_ID, "t2", "toolu_03"], "the path from the run to a step");
  same(inputSummary({ value: { limit: 3, note: "  two\nlines " }, size: 1 }), "two lines", "(the main argument is one line)");
}
{
  // Sub-agents: their turns under the call that dispatched them, their cost attributed.
  const tree = buildTree(stateOf(coordinator));
  const step = (id: string) => tree.steps.get(id)!;
  same([step("toolu_A1").kind, step("toolu_A1").title, step("toolu_A1").detail, step("toolu_A1").children], ["subagent", "feature-analyst", "Analyze DEMO-12", ["t2"]], "a sub-agent is the tool call that dispatched it, named by its type and task");
  same([step("t2").parentId, step("toolu_a1").parentId, step("toolu_a1").depth, step("t2").model], ["toolu_A1", "t2", 4, "claude-sonnet-4-5"], "… and its turns and their calls nest under it");
  same([step("toolu_C3").status, step("toolu_C3").errors, step("t5").errors, step(ROOT_ID).errors], ["error", 1, 1, 1], "a failed sub-agent counts as one error up to the run");
  same(step("toolu_B2").tokenTotal, 9876, "a sub-agent whose tokens the harness reports as one figure shows that figure");

  const t = buildTree(stateOf(usage));
  const sub = t.steps.get("toolu_S")!;
  same([sub.tokenTotal, sub.costUsd, sub.cost, t.steps.get("t3")!.parentId], [70, 0.00015, "known", "toolu_S"], "a sub-agent's cost is attributed to it: the sum of its own turns");
  same([t.steps.get("t2")!.ownTokens, t.steps.get("t2")!.tokenTotal, Number(t.steps.get("t2")!.costUsd!.toFixed(5))], [2240, 2310, 0.00615], "… and rolled up into the turn that dispatched it, whose own tokens stay apart");
  same([t.steps.get("note:22")!.status, t.steps.get("note:22")!.kind, t.steps.get(ROOT_ID)!.errors], ["denied", "annotation", 1], "a refused tool is a note with its own status");
}
{
  // The other harness: one turn spans the run, calls are logged when they end.
  const s = stateOf(codexDone);
  const tree = buildTree(s);
  same(tree.order, [ROOT_ID, "t1", "item_1", "item_3", "item_4", "item_5", "item_6", "item_8"], "codex: the same tree from another harness's log");
  const step = (id: string) => tree.steps.get(id)!;
  same([step("item_3").connector, step("item_3").tool, step("item_5").status, step("item_6").status, step("t1").errors], ["gateway", "tracker_get_issue", "error", "error", 2], "… with connectors and failed calls");
  same([step("t1").tokenTotal, step("t1").cost, step(ROOT_ID).cost, s.started?.harness], [24885, "known", "known", "codex"], "… and tokens and a computed cost per turn");
  same(buildTree(stateOf(codexTwo)).order, [ROOT_ID, "t1", "t2"], "codex: two turns, two steps");
}
{
  // A live run, part-way: the open turn and call are in progress; then the rest arrives.
  const part = traceOf(claudeCodeAdapter, "done.log", null, { lines: 4 });
  let s = stateOf(part);
  same([s.live, s.final, s.ended], [true, false, undefined], "a run without run.ended is live");
  let tree = buildTree(s);
  ok(tree.order.includes("t1") && [...tree.steps.values()].some((x) => x.status === "streaming"), "its open steps are in progress");
  same(tree.steps.get(ROOT_ID)!.status, "streaming", "… and so is the run");
  ok(tree.steps.get(ROOT_ID)!.cost !== "known", "a live run's cost is never given as a total");

  // Streamed text: kept until the block that holds it arrives.
  const seq = s.lastSeq;
  const delta = (n: number, text: string): TraceEvent => ({ type: "llm.delta", turnId: "t9", text, seq: seq + n, ts: new Date(T0 + 30_000 + n).toISOString(), tsSource: "observed" });
  const turn = (n: number, extra: Partial<Extract<TraceEvent, { type: "llm.turn" }>>): TraceEvent => ({ type: "llm.turn", id: "t9", parentStepId: null, startedAt: new Date(T0 + 30_000).toISOString(), costSource: "unknown", blocks: [], partial: true, seq: seq + n, ts: new Date(T0 + 30_000 + n).toISOString(), tsSource: "observed", ...extra });
  s = applyEvents(s, [turn(1, {}), delta(2, "Reading the "), delta(3, "handler")]);
  same([s.turns.get("t9")!.delta, buildTree(s).steps.get("t9")!.title, buildTree(s).steps.get("t9")!.status], ["Reading the handler", "Reading the handler", "streaming"], "partial model output is put together as it arrives and names the turn");
  s = applyEvents(s, [turn(4, { usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } })]);
  same(s.turns.get("t9")!.delta, "Reading the handler", "… and stays while the turn is written again without the text");
  s = applyEvents(s, [turn(5, { blocks: [{ kind: "text", text: { value: "Reading the handler now.", size: 24 } }] })]);
  same([s.turns.get("t9")!.delta, s.turns.get("t9")!.blocks.length], ["", 1], "… until the block that holds it arrives");
  s = applyEvents(s, [turn(6, { blocks: [{ kind: "thinking", text: { value: "hm", size: 2 } }], blocksFrom: 1 }), { ...turn(7, { blocks: [], blocksFrom: 2, endedAt: new Date(T0 + 31_000).toISOString() }), partial: undefined } as TraceEvent]);
  same([s.turns.get("t9")!.blocks.map((b) => b.kind), s.turns.get("t9")!.partial], [["text", "thinking"], false], "later pieces of a turn are put at their index");

  // A person is asked, and answers.
  s = applyEvents(s, [{ type: "human.request", id: "g1", kind: "gate", prompt: "Approve the analysis?", options: ["approve", "reject"], seq: seq + 8, ts: new Date(T0 + 32_000).toISOString(), tsSource: "observed", external: true }]);
  tree = buildTree(s);
  same([tree.steps.get("human:g1")!.status, tree.steps.get("human:g1")!.title, tree.steps.get("human:g1")!.parentId], ["waiting", "Gate", ROOT_ID], "a gate is a step that waits on a person");
  s = applyEvents(s, [{ type: "human.response", id: "g1", kind: "gate", answer: "approve", actor: "someone", seq: seq + 9, ts: new Date(T0 + 40_000).toISOString(), tsSource: "observed", external: true }]);
  same([buildTree(s).steps.get("human:g1")!.status, stepDuration(buildTree(s).steps.get("human:g1")!)], ["ok", 8000], "… until it is answered");

  // A malformed stream does not hang or lose steps.
  const loop = applyEvents(emptyTrace("r1"), [
    { type: "llm.turn", id: "a", parentStepId: "b", startedAt: START, costSource: "unknown", blocks: [], seq: 1, ts: START, tsSource: "observed" },
    { type: "tool.call", id: "b", parentStepId: "a", subagentId: null, name: "X", input: { value: {}, size: 2 }, startedAt: START, seq: 2, ts: START, tsSource: "observed" },
    { type: "tool.result", id: "zz", output: { value: "late", size: 4 }, isError: false, endedAt: START, orphan: true, seq: 3, ts: START, tsSource: "observed" },
  ]);
  const lt = buildTree(loop);
  same([lt.order.length, new Set(lt.order).size, lt.steps.get("zz")!.parentId], [4, 4, ROOT_ID], "steps that name each other as parent, and a result without a call, are each shown once under the run");
}

// ---------------------------------------------------------------------------
// 2. Search and filters
// ---------------------------------------------------------------------------
{
  const s = stateOf(codexDone);
  const tree = buildTree(s);
  const f = facets(tree);
  same(f.tools.map((t) => [t.name, t.calls, t.errors]), [["gateway/tracker_get_issue", 2, 1], ["shell", 2, 1], ["apply_patch", 1, 0], ["web_search", 1, 0]], "facets: every tool with its calls and failures, most used first");
  same(f.connectors.map((t) => [t.name, t.calls, t.errors]), [["built-in", 4, 1], ["gateway", 2, 1]], "… and every connector");

  const none = matchSteps(tree, s, NO_FILTER);
  same([none.active, none.ids], [false, []], "no filter: nothing is narrowed");
  same(matchSteps(tree, s, { ...NO_FILTER, tools: ["shell"] }).ids, ["item_1", "item_6"], "by tool");
  same(matchSteps(tree, s, { ...NO_FILTER, connectors: ["gateway"] }).ids, ["item_3", "item_5"], "by connector");
  const errs = matchSteps(tree, s, { ...NO_FILTER, errorsOnly: true });
  same([errs.ids, [...errs.visible]], [["item_5", "item_6"], ["item_5", "t1", ROOT_ID, "item_6"]], "errors only — shown with the steps above them");
  same(matchSteps(tree, s, { ...NO_FILTER, connectors: ["gateway"], errorsOnly: true }).ids, ["item_5"], "filters combine");
  same(matchSteps(tree, s, { ...NO_FILTER, text: "issue NOT found" }).ids, ["item_5"], "text: in a tool's result, whatever the case");
  same(matchSteps(tree, s, { ...NO_FILTER, text: "NOPE-1" }).ids, ["item_5"], "… in its input");
  same(matchSteps(tree, s, { ...NO_FILTER, text: "repo contains" }).ids, ["t1"], "… in what the model said");
  same(matchSteps(tree, s, { ...NO_FILTER, text: "look first" }).ids, ["t1"], "… in its reasoning; every word must occur");
  same(matchSteps(tree, s, { ...NO_FILTER, text: "nowhere-to-be-found" }).ids, [], "… and nothing when nothing matches");

  const m = matchSteps(tree, s, { ...NO_FILTER, tools: ["shell"] });
  same([stepMatch(m, tree, null, 1), stepMatch(m, tree, "item_1", 1), stepMatch(m, tree, "item_6", 1), stepMatch(m, tree, "item_1", -1), stepMatch(m, tree, "item_3", 1), stepMatch(m, tree, "item_3", -1)], ["item_1", "item_6", "item_1", "item_6", "item_6", "item_1"], "stepping through the matches wraps round, and starts from the selection");
  same(stepMatch(none, tree, null, 1), null, "(nowhere to step without a match)");

  // The index keeps a step's text until the step changes.
  const index = new SearchIndex();
  const live = stateOf(traceOf(claudeCodeAdapter, "done.log", null, { lines: 3 }));
  same(matchSteps(buildTree(live), live, { ...NO_FILTER, text: "analysis saved" }, index).ids, [], "(not there yet)");
  const later = stateOf(done);
  same(matchSteps(buildTree(later), later, { ...NO_FILTER, text: "analysis saved" }, index).ids, ["t3"], "a step's text is read again when the step has changed");

  same(highlight("Read the File, then read on", "read file"), [{ text: "Read", hit: true }, { text: " the ", hit: false }, { text: "File", hit: true }, { text: ", then ", hit: false }, { text: "read", hit: true }, { text: " on", hit: false }], "marking: every occurrence of every word, the text's own case kept");
  same(highlight("abc", ""), [{ text: "abc", hit: false }], "… nothing without a query");
  same(highlight("aaaa", "aa aaa").map((p) => p.text).join(""), "aaaa", "… overlapping hits lose no text");
}

// ---------------------------------------------------------------------------
// 3. The waterfall's logic
// ---------------------------------------------------------------------------
{
  const tree = buildTree(stateOf(done));
  const rows = visibleRows(tree, new Set());
  same(rows.map((r) => r.id), tree.order, "rows: the tree, top to bottom");
  same(rows.map((r) => r.level), [1, 2, 3, 2, 3, 3, 3, 2, 3, 3], "… each with its level");
  same(rows.filter((r) => r.id === "toolu_03").map((r) => [r.posInSet, r.setSize, r.hasChildren]), [[2, 3, false]], "… its place among its siblings");
  const closed = visibleRows(tree, new Set(["t2"]));
  same([closed.map((r) => r.id), closed.find((r) => r.id === "t2")!.expanded], [[ROOT_ID, "t1", "toolu_01", "t2", "t3", "toolu_05", "toolu_06"], false], "a closed parent hides what is under it");
  same(visibleRows(tree, new Set(), new Set([ROOT_ID, "t2", "toolu_03"])).map((r) => [r.id, r.setSize]), [[ROOT_ID, 1], ["t2", 1], ["toolu_03", 1]], "a filter leaves the matches and their parents");

  same(windowRows(5000, 32, 0, 640), { start: 0, end: 28, padTop: 0, padBottom: (5000 - 28) * 32 }, "windowing: at the top, the rows in view and a few more");
  const mid = windowRows(5000, 32, 32 * 2500, 640);
  same([mid.start, mid.end, mid.padTop + (mid.end - mid.start) * 32 + mid.padBottom], [2492, 2528, 5000 * 32], "… in the middle: the total height never changes");
  same(windowRows(5000, 32, 9e9, 640).end, 5000, "… past the end");
  same(windowRows(0, 32, 0, 640), { start: 0, end: 0, padTop: 0, padBottom: 0 }, "… and of nothing");

  const full = { from: 0, to: 1000 };
  same(barOf({ startMs: 250, endMs: 500 }, full), { left: 25, width: 25 }, "a bar: where the step lies on the axis, in percent");
  same(barOf({ startMs: 250, endMs: 250 }, full), { left: 25, width: 0.4 }, "… a step with no length is still a mark");
  same(barOf({ startMs: 1000, endMs: 1000 }, full), { left: 99.6, width: 0.4 }, "… also at the very end");
  same([barOf({ startMs: 2000, endMs: 3000 }, full), barOf({ startMs: undefined, endMs: undefined }, full)], [null, null], "… none outside the window or without a time");
  same(barOf({ startMs: 0, endMs: 1000 }, { from: 400, to: 600 }), { left: 0, width: 100 }, "… cut to the window when zoomed");
  same(zoomWindow(full, full, 0.5, 100), { from: 0, to: 500 }, "zoom in: round a point, kept inside the run");
  same(zoomWindow({ from: 0, to: 500 }, full, 0.5, 900), { from: 750, to: 1000 }, "… at the other end");
  same(zoomWindow({ from: 750, to: 1000 }, full, 8), full, "zoom out stops at the whole run");

  const key = (cur: string | null, k: string, r = rows) => treeKey(r, tree, cur, k);
  same([key(null, "ArrowDown"), key(ROOT_ID, "ArrowDown"), key("toolu_06", "ArrowDown"), key("t1", "ArrowUp"), key(ROOT_ID, "ArrowUp")], [{ select: ROOT_ID }, { select: "t1" }, { select: "toolu_06" }, { select: ROOT_ID }, { select: ROOT_ID }], "keys: Down and Up move one row and stop at the ends");
  same([key("t2", "Home"), key("t2", "End"), key(ROOT_ID, "PageDown")], [{ select: ROOT_ID }, { select: "toolu_06" }, { select: "toolu_06" }], "… Home, End and a page");
  same([key("t2", "ArrowRight"), key("t2", "ArrowRight", closed), key("toolu_03", "ArrowRight")], [{ select: "toolu_02" }, { toggle: { id: "t2", collapsed: false } }, {}], "… Right opens a closed parent, then goes to its first child");
  same([key("t2", "ArrowLeft"), key("toolu_03", "ArrowLeft"), key("t2", "ArrowLeft", closed), key("x", "Tab")], [{ toggle: { id: "t2", collapsed: true } }, { select: "t2" }, { select: ROOT_ID }, {}], "… Left closes an open parent, else goes to the parent; other keys are left alone");
}

// ---------------------------------------------------------------------------
// 4. The graph
// ---------------------------------------------------------------------------
{
  const tree = buildTree(stateOf(done));
  const g = buildGraph(tree, { mode: "expanded" });
  const DX = NODE_W + GAP_X;
  const DY = NODE_H + GAP_Y;
  same([DX, DY], [296, 100], "(the grid: a column is 296 wide, a row 100 high)");
  const MID = NODE_H / 2;
  // The layout of a known run, node by node: [id, kind, x, y].
  same(g.nodes.map((n) => [n.id, n.kind, n.x, n.y]), [
    [ROOT_ID, "agent", 0, 0],
    ["agg:model:claude-opus-4-5", "model", 24, DY],
    ["agg:connector:built-in", "connector", 24, 2 * DY],
    ["agg:connector:tracker", "connector", 24, 3 * DY],
    ["t1", "llm", DX, 0],
    ["toolu_01", "tool", 2 * DX, 0],
    ["t2", "llm", 3 * DX, 0],
    ["toolu_02", "tool", 4 * DX, 0],
    ["toolu_03", "tool", 4 * DX, DY],
    ["toolu_04", "tool", 4 * DX, 2 * DY],
    ["t3", "llm", 5 * DX, 0],
    ["toolu_05", "tool", 6 * DX, 0],
    ["toolu_06", "tool", 6 * DX, DY],
  ], "expanded: the agent with its model and connectors under it; then the chain — a turn, its calls stacked in the next column, the next turn");
  same([g.width, g.height, g.total, g.shown], [6 * DX + NODE_W, 3 * DY + NODE_H, 9, 9], "… its size, and every step drawn");
  same(g.nodes.filter((n) => n.attached).map((n) => [n.title, n.calls, n.errors]), [["claude-opus-4-5", 3, 0], ["Built-in tools", 5, 0], ["tracker", 1, 0]], "… the model and connector nodes carry call and error counts");
  same(g.edges.map((e) => `${e.from}>${e.to}:${e.kind}`), [
    "run>agg:model:claude-opus-4-5:attach", "run>agg:connector:built-in:attach", "run>agg:connector:tracker:attach",
    "run>t1:flow", "t1>toolu_01:flow", "toolu_01>t2:flow", "t2>toolu_02:flow", "t2>toolu_03:flow", "t2>toolu_04:flow",
    "toolu_02>t3:flow", "toolu_03>t3:flow", "toolu_04>t3:flow", "t3>toolu_05:flow", "t3>toolu_06:flow",
  ], "… edges: turn to its calls, every call to the next turn");
  const edge = (id: string) => g.edges.find((e) => e.id === id)!;
  same([edge("run>t1").path, edge("t2>toolu_03").path, edge("run>agg:connector:tracker").path], [`M ${NODE_W} ${MID} H ${DX}`, `M ${3 * DX + NODE_W} ${MID} C ${3 * DX + NODE_W + GAP_X / 2} ${MID}, ${4 * DX - GAP_X / 2} ${DY + MID}, ${4 * DX} ${DY + MID}`, `M 12 ${NODE_H} V ${3 * DY + MID} H 24`], "… drawn as a line along a row, a curve between rows, an elbow to what hangs under the agent");
  same(edgePath({ x: 0, y: 0, w: 10, h: 10 }, { x: 100, y: 0, w: 10, h: 10 }, "flow"), "M 10 5 H 100", "(a path is a function of the two boxes)");
  ok(g.edges.every((e) => !e.active), "a finished run has no edge in progress");
  same(JSON.stringify(buildGraph(buildTree(stateOf(done)), { mode: "expanded" })), JSON.stringify(g), "the layout is deterministic");
  // What a node says about its step: where it stands in the run, how long it took, its tokens and its cost.
  const node = (id: string) => g.nodes.find((n) => n.id === id)!;
  same([node("t1").turn, node("t2").turn, node("t3").turn, node("toolu_01").turn], [1, 2, 3, undefined], "a model turn carries its number in the lane, a call none");
  same([node("toolu_03").connector, node("toolu_01").connector], ["tracker", undefined], "a call through a connector names it; a harness's own tool does not");
  same([node("t1").tokens, node("t1").ms], [tree.steps.get("t1")!.ownTokens, tree.steps.get("t1")!.ownMs ?? stepDuration(tree.steps.get("t1")!)], "a turn shows its own tokens and its own time, not those of the calls under it");
  same([nodeKicker(node("t2")), nodeKicker(node("toolu_03")), nodeKicker(node("toolu_01")), nodeKicker(node(ROOT_ID))], ["Turn 2", "Tool call · tracker", "Tool call", "Agent"], "the line above a node's title says what it is and where it stands");

  const a = buildGraph(tree, { mode: "aggregated" });
  same(a.nodes.map((n) => [n.id, n.kind, n.col, n.row, n.calls ?? null]), [
    [ROOT_ID, "agent", 0, 0, null],
    ["agg:model:claude-opus-4-5", "model", 1, 0, 3],
    ["agg:connector:built-in", "connector", 1, 1, 5],
    ["agg:tool:Bash", "toolkind", 2, 1, 1],
    ["agg:tool:Grep", "toolkind", 2, 2, 1],
    ["agg:tool:Read", "toolkind", 2, 3, 1],
    ["agg:tool:ToolSearch", "toolkind", 2, 4, 1],
    ["agg:tool:Write", "toolkind", 2, 5, 1],
    ["agg:connector:tracker", "connector", 1, 6, 1],
    ["agg:tool:mcp__tracker__get_issue", "toolkind", 2, 6, 1],
  ], "aggregated: one node per model, connector and tool, with its call count");
  const agg = aggregate(tree);
  same([agg.get("agg:connector:built-in")!.stepIds, agg.get("agg:tool:Bash")!.ms, agg.get("agg:model:claude-opus-4-5")!.calls], [["toolu_01", "toolu_02", "toolu_04", "toolu_05", "toolu_06"], 1000, 3], "an aggregate knows its steps and their time");
}
{
  // Errors and time on aggregated nodes; a sub-agent's lane.
  const cx = buildGraph(buildTree(stateOf(codexDone)), { mode: "aggregated" });
  same(cx.nodes.filter((n) => n.errors).map((n) => [n.id, n.calls ?? null, n.errors, n.status]), [[ROOT_ID, null, 2, "ok"], ["agg:connector:built-in", 4, 1, "error"], ["agg:tool:shell", 2, 1, "error"], ["agg:connector:gateway", 2, 1, "error"], ["agg:tool:gateway/tracker_get_issue", 2, 1, "error"]], "aggregated (codex): error counts on the tool and its connector");

  const tree = buildTree(stateOf(coordinator));
  const shut = buildGraph(tree, { mode: "expanded" });
  const sub = shut.nodes.find((n) => n.id === "toolu_A1")!;
  same([sub.kind, sub.expandable, sub.expanded, shut.nodes.some((n) => n.id === "t2"), shut.total, shut.shown], ["subagent", true, false, false, 8, 8], "a sub-agent is a node in its turn's stack, closed until asked for");
  const open = buildGraph(tree, { mode: "expanded", open: new Set(["toolu_A1"]) });
  const at = (id: string) => open.nodes.find((n) => n.id === id)!;
  same([[at("toolu_A1").col, at("toolu_A1").row], [at("t2").col, at("t2").row], [at("toolu_a1").col, at("toolu_a1").row], at("toolu_A1").expanded], [[2, 0], [3, 2], [4, 2], true], "opened, its chain runs in a lane of its own below the run's");
  same(open.edges.filter((e) => e.kind === "spawn").map((e) => e.id), ["toolu_A1>t2"], "… joined to it by a branch edge");
  const boxes = open.nodes.map((n) => `${n.x},${n.y}`);
  same(new Set(boxes).size, boxes.length, "no two nodes share a place");
  same(buildGraph(tree, { mode: "aggregated" }).nodes.filter((n) => n.kind === "subagent").map((n) => [n.title, n.calls, n.errors]), [["code-reviewer", 1, 1], ["feature-analyst", 1, 0], ["pr-manager", 1, 0]], "aggregated: one node per sub-agent type");
}
{
  // A live run: the edge to the step in progress is the active one; a long run opens aggregated and is capped.
  const live = buildTree(stateOf(traceOf(claudeCodeAdapter, "done.log", null, { lines: 2 })));
  const g = buildGraph(live, { mode: "expanded" });
  const running = g.nodes.filter((n) => n.status === "streaming" && n.kind !== "agent" && !n.attached).map((n) => n.id);
  ok(running.length > 0, "(a step is in progress)");
  same(g.edges.filter((e) => e.active).map((e) => e.to).sort(), [...running, ...g.nodes.filter((n) => n.attached && n.status === "streaming").map((n) => n.id)].sort(), "the edges that lead to a step in progress are the animated ones");

  const big = bigTrace(1250, 3);
  const tree = buildTree(stateOf(big));
  same([tree.count, defaultMode(tree), defaultMode(buildTree(stateOf(done))), AGGREGATE_ABOVE], [5000, "aggregated", "expanded", 150], "a run of over 150 steps opens aggregated");
  const capped = buildGraph(tree, { mode: "expanded", cap: 400 });
  same([capped.total, capped.shown, capped.nodes.filter((n) => n.kind === "more").map((n) => [n.hidden, n.col, n.title])], [5000, 400, [[4600, 1, "4600 earlier steps"]]], "expanded is capped: the latest 400 of 5000, with a stub that says how many are not drawn");
  ok(capped.nodes.some((n) => n.id === "t1250") && !capped.nodes.some((n) => n.id === "t1"), "… the latest steps are the ones kept");
  same(buildGraph(tree, { mode: "expanded", cap: Number.MAX_SAFE_INTEGER }).shown, 5000, "… and all of them on request");
  const agg = buildGraph(tree, { mode: "aggregated" });
  same([agg.nodes.length, agg.nodes.find((n) => n.id === "agg:tool:Read")!.calls], [7, 1250], "aggregated stays small however long the run");

  same(fitView({ width: 1000, height: 500 }, { width: 600, height: 400 }), { scale: 0.552, x: 24, y: 62 }, "fit: the whole graph in view, with a margin");
  same(fitView({ width: 200, height: 100 }, { width: 600, height: 400 }), { scale: 1, x: 200, y: 150 }, "… never enlarged, centred when small");
  same(fitView({ width: 0, height: 0 }, { width: 600, height: 400 }).scale, 1, "… of nothing");
  {
    // A chain of 57 nodes: wider than ten viewports. Fit shows all of it, below the smallest zoom a person steps to.
    const wide = { width: 57 * (NODE_W + GAP_X), height: 3 * (NODE_H + GAP_Y) };
    const port = { width: 900, height: 500 };
    const f = fitView(wide, port);
    ok(f.scale < 0.1 && f.x >= 24 && f.x + wide.width * f.scale <= port.width - 24 + 1 && f.y >= 24 && f.y + wide.height * f.scale <= port.height - 24 + 1, "fit: a graph too long for the smallest zoom is still shown whole");
    same([zoomAt(f, 0.8, 0, 0).scale, zoomAt(f, 1.25, 0, 0).scale > f.scale, zoomAt(zoomAt(f, 4, 0, 0), 0.0001, 0, 0).scale], [f.scale, true, 0.1], "… zooming out from there stays, zooming in zooms, and back in the usual range the usual limits hold");
    ok(fitView({ width: 1e9, height: 10 }, port).scale === 0.01, "… down to a floor");
  }
  const z = zoomAt({ scale: 1, x: 0, y: 0 }, 2, 100, 50);
  same(z, { scale: 2, x: -100, y: -50 }, "zoom keeps the point under the pointer where it is");
  same([zoomAt(z, 100, 0, 0).scale, zoomAt(z, 0.0001, 0, 0).scale], [2, 0.1], "… between its limits");
  {
    const wheel = (o: Partial<{ deltaX: number; deltaY: number; deltaMode: number; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }>) => ({ deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, metaKey: false, shiftKey: false, ...o });
    const zoomOf = (a: ReturnType<typeof wheelAction>) => ("zoom" in a ? a.zoom : null);
    const down = wheelAction(wheel({ deltaY: 100 }), true);
    const up = wheelAction(wheel({ deltaY: -100 }), true);
    ok(zoomOf(down)! < 1 && zoomOf(up)! > 1, "the run graph: the mouse wheel zooms — down out, up in");
    same(zoomOf(wheelAction(wheel({ deltaY: 3, deltaMode: 1 }), true)), zoomOf(wheelAction(wheel({ deltaY: 48 }), true)), "… a wheel that counts lines zooms as one that counts pixels");
    same([zoomOf(wheelAction(wheel({ deltaY: 100000 }), true)), zoomOf(wheelAction(wheel({ deltaY: -100000 }), true))], [0.8, 1.25], "… a fast flick zooms one step at most");
    same(wheelAction(wheel({ deltaY: 40, shiftKey: true }), true), { pan: { dx: 40, dy: 0 } }, "… Shift + wheel pans sideways");
    same(wheelAction(wheel({ deltaX: 30, deltaY: 5 }), true), { pan: { dx: 30, dy: 5 } }, "… a sideways swipe on a trackpad pans");
    ok(zoomOf(wheelAction(wheel({ deltaY: 10, ctrlKey: true }), true))! < 1, "… a pinch (Ctrl + wheel) zooms too");
    same(wheelAction(wheel({ deltaY: 40 }), false), { pan: { dx: 0, dy: 40 } }, "a canvas whose wheel does not zoom (the workflow editor): the wheel scrolls");
    ok(zoomOf(wheelAction(wheel({ deltaY: -10, metaKey: true }), false))! > 1, "… and Ctrl/Cmd + wheel zooms");
  }
  const vp = { width: 600, height: 400 };
  const v0 = { scale: 1, x: 0, y: 0 };
  same(reveal(v0, { x: 100, y: 100, w: 208, h: 64 }, vp), v0, "reveal: a box in sight moves nothing");
  same(reveal(v0, { x: 2000, y: 900, w: 208, h: 64 }, vp), { scale: 1, x: -1648, y: -604 }, "… one out of sight is brought in, with a margin");
  same(inSight(capped.nodes, v0, null).length, capped.nodes.length, "culling: everything before the viewport is known");
  const seen = inSight(capped.nodes, v0, vp);
  ok(seen.length > 0 && seen.length < 20 && seen.every((n) => n.x <= 600 + 240 && n.y <= 400 + 240), "… then only the nodes in sight and a margin");
}

/** A long run: `turns` turns of `calls` tool calls each, one second per turn. */
function bigTrace(turns: number, calls: number): TraceEvent[] {
  const out: TraceEvent[] = [];
  let seq = 0;
  const at = (ms: number) => new Date(T0 + ms).toISOString();
  const push = (e: Record<string, unknown>, ms: number) => out.push({ ...e, seq: ++seq, ts: at(ms), tsSource: "observed" } as TraceEvent);
  push({ type: "run.started", runId: "big", harness: "claude-code", model: "claude-opus-4-5", agentName: "Implementer" }, 0);
  const names = ["Read", "Bash", "mcp__tracker__get_issue"];
  for (let t = 1; t <= turns; t++) {
    const base = t * 1000;
    push({ type: "llm.turn", id: `t${t}`, parentStepId: null, model: "claude-opus-4-5", startedAt: at(base), endedAt: at(base + 100), costSource: "computed", costUsd: 0.001, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, blocks: [{ kind: "text", text: { value: `Step ${t}`, size: 8 } }] }, base);
    for (let c = 0; c < calls - 1; c++) {
      const name = names[c % names.length];
      push({ type: "tool.call", id: `c${t}_${c}`, parentStepId: `t${t}`, subagentId: null, name, ...(name.startsWith("mcp__") ? { connector: "tracker", tool: "get_issue" } : {}), input: { value: { path: `/src/file${t}.ts` }, size: 20 }, startedAt: at(base + 100) }, base + 100);
      push({ type: "tool.result", id: `c${t}_${c}`, output: { value: "ok", size: 2 }, isError: false, endedAt: at(base + 400), durationMs: 300 }, base + 400);
    }
    // One more call per turn that makes the count come out at turns × (1 + calls).
    push({ type: "tool.call", id: `c${t}_x`, parentStepId: `t${t}`, subagentId: null, name: names[2], connector: "tracker", tool: "get_issue", input: { value: { id: `DEMO-${t}` }, size: 20 }, startedAt: at(base + 100) }, base + 100);
    push({ type: "tool.result", id: `c${t}_x`, output: { value: "ok", size: 2 }, isError: false, endedAt: at(base + 500), durationMs: 400 }, base + 500);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 5. The header's summary and the formats
// ---------------------------------------------------------------------------
{
  const s = stateOf(done);
  const sum = summarise(s, buildTree(s));
  same([sum.agent, sum.label, sum.harness, sum.model, sum.stage, sum.status, sum.tone, sum.live, sum.durationMs, sum.tokenTotal, sum.costUsd, sum.cost, sum.costSource, sum.partial, sum.turns, sum.toolCalls, sum.toolErrors, sum.target], ["FeatureAnalyst", "Lifecycle Step", "claude-code", "claude-opus-4-5", "analyzing", "Done", "ok", false, 60_000, 652050, 1.2345, "known", "reported", false, 3, 6, 0, { type: "feature", key: "DEMO-12" }], "the header of a finished run: agent, harness, model, status, duration, tokens, cost, work item");
  const f = stateOf(failed);
  const fs_ = summarise(f, buildTree(f));
  same([fs_.status, fs_.tone, fs_.toolErrors], ["Failed", "error", 1], "… of a failed one");

  const part = stateOf(traceOf(claudeCodeAdapter, "trace-usage.log", null, { lines: 8 }));
  const live = summarise(part, buildTree(part), { id: "r1", status: "running", recoveryOf: "abcd0001" }, T0 + 90_000);
  same([live.status, live.tone, live.live, live.durationMs, live.partial, live.cost, live.links], ["Running", "streaming", true, 90_000, true, "partial", [{ label: "Recovery of", runId: "abcd0001" }]], "a live run: elapsed time by the clock, running totals marked as partial, the run it recovers linked");
  ok(live.tokenTotal !== undefined && live.tokenTotal > 0 && live.costUsd !== undefined && live.costUsd > 0, "… with the tokens and cost of the turns so far");
  same(
    [
      summarise(part, buildTree(part), { id: "r1", status: "running", startedBy: { kind: "after", rule: "pr-reviewer", detail: "after review-requests-sync" } }, T0).startedBy,
      summarise(part, buildTree(part), { id: "r1", status: "running", startedBy: { kind: "person" } }, T0).startedBy,
      summarise(part, buildTree(part), { id: "r1", status: "running" }, T0).startedBy,
      summarise(part, buildTree(part), { id: "r1", status: "running", startedBy: "x" } as never, T0).startedBy,
    ],
    ["After review-requests-sync · rule pr-reviewer", "You", undefined, undefined],
    "what started the run is in its summary, in words: another run and the rule, or the person; nothing when the record does not say",
  );
  const gone = summarise(part, buildTree(part), { id: "r1", status: "interrupted", endReason: "the server restarted", endedAt: new Date(T0 + 20_000).toISOString() });
  same([gone.status, gone.tone, gone.live, gone.reason, gone.durationMs], ["Interrupted", "cut", false, "the server restarted", 20_000], "a run its record says is over is not shown as live, whatever the trace has");
  const blank = summarise(emptyTrace("zz"), buildTree(emptyTrace("zz")), { id: "zz", agentName: "Tester", model: "m1", status: "done" });
  same([blank.agent, blank.model, blank.status, blank.cost], ["Tester", "m1", "Done", "none"], "without a trace the header falls back on the run's record");

  same([fmtMs(0), fmtMs(320), fmtMs(4200), fmtMs(42_000), fmtMs(185_000), fmtMs(3_725_000), fmtMs(undefined), fmtMs(-1)], ["0ms", "320ms", "4.2s", "42s", "3m 05s", "1h 02m", "—", "—"], "durations, from milliseconds to hours");
  same([fmtTokens(812), fmtTokens(3400), fmtTokens(34_000), fmtTokens(1_200_000), fmtTokens(undefined)], ["812", "3.4K", "34K", "1.2M", "—"], "token counts");
  same([fmtCost(1.2345, "known"), fmtCost(0.5, "partial"), fmtCost(undefined, "unknown"), fmtCost(0.5, "unknown"), fmtCost(undefined, "none"), fmtCost(0, "known"), fmtCost(0.004, "known")], ["$1.23", "$0.50 (partial)", "unknown", "unknown", "—", "$0", "<$0.01"], "a cost says what it covers: a partial sum is never written as a total, an unknown one never as zero");
  same([fmtBytes(84), fmtBytes(2048), fmtBytes(5 * 1024 * 1024)], ["84 B", "2.0 KB", "5.0 MB"], "sizes");
}

// ---------------------------------------------------------------------------
// 6. Following a run
// ---------------------------------------------------------------------------
class FakeStream implements StreamLike {
  onerror: ((e: unknown) => void) | null = null;
  onopen: ((e: unknown) => void) | null = null;
  closed = false;
  private listeners = new Map<string, ((e: { data: string }) => void)[]>();
  constructor(readonly url: string) {}
  addEventListener(type: string, fn: (e: { data: string }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close(): void {
    this.closed = true;
  }
  send(type: string, data: unknown): void {
    if (this.closed) return;
    for (const fn of this.listeners.get(type) ?? []) fn({ data: JSON.stringify(data) });
  }
}

interface Rig {
  deps: FollowerDeps;
  streams: FakeStream[];
  fetched: { after: number; epoch?: number }[];
  timers: { fn: () => void; ms: number }[];
  /** Run the frame callbacks that are waiting. */
  paint(): number;
  snaps: FollowerSnapshot[];
  follower: TraceFollower;
}
function rig(fetchPage: (cursor: { after: number; epoch?: number }) => TracePage | null | Error, openStream?: (url: string, s: FakeStream) => void): Rig {
  const streams: FakeStream[] = [];
  const fetched: { after: number; epoch?: number }[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  let frames: (() => void)[] = [];
  const snaps: FollowerSnapshot[] = [];
  const deps: FollowerDeps = {
    async fetchPage(_id, cursor) {
      fetched.push(cursor);
      const r = fetchPage(cursor);
      if (r instanceof Error) throw r;
      return r;
    },
    openStream(url) {
      const s = new FakeStream(url);
      streams.push(s);
      openStream?.(url, s);
      return s;
    },
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    clearTimeout: () => undefined,
    frame: (fn) => void frames.push(fn),
  };
  const follower = new TraceFollower("r1", deps, (s) => void snaps.push(s));
  return {
    deps,
    streams,
    fetched,
    timers,
    snaps,
    follower,
    paint() {
      const run = frames;
      frames = [];
      run.forEach((f) => f());
      return run.length;
    },
  };
}
const settle = () => new Promise<void>((r) => setTimeout(r, 0));
const pageOf = (events: TraceEvent[], after: number, limit: number, live: boolean, epoch = 1): TracePage => {
  const rest = events.filter((e) => e.seq > after);
  const cut = rest.slice(0, limit);
  return { runId: "r1", epoch, lastSeq: events.length, live, final: !live, events: cut, more: cut.length < rest.length };
};

same([tracePageUrl("a b", 0), tracePageUrl("r1", 12, 3), traceStreamUrl("r1", 12, 3), traceStreamUrl("r1", 0), traceBlobUrl("r1", "7")], ["/api/runs/a%20b/trace?after=0", "/api/runs/r1/trace?after=12&epoch=3", "/api/runs/r1/trace/stream?after=12&epoch=3", "/api/runs/r1/trace/stream?after=0", "/api/runs/r1/trace/blob/7"], "addresses: a page and the stream take the cursor as `after=<seq>` (and the epoch)");
same([backoffMs(0), backoffMs(1), backoffMs(2), backoffMs(9), backoffMs(99)], [1000, 2000, 4000, 15_000, 15_000], "reconnects wait longer each time, up to 15 seconds");

{
  // A finished run: read in pages, no stream.
  const r = rig((c) => pageOf(done, c.after, 7, false));
  r.follower.start();
  await settle();
  same([r.fetched, r.streams.length, r.snaps.at(-1)!.connection, r.snaps.at(-1)!.state.count, r.snaps.at(-1)!.state.final], [[{ after: 0 }, { after: 7, epoch: 1 }, { after: 14, epoch: 1 }], 0, "ended", done.length, true], "a finished run is read page by page from the cursor, and no stream is opened");
  ok(r.snaps.slice(0, -1).every((s) => s.connection === "loading" && s.state.live), "… and is not called over until the last page is in");
}
{
  // A live run: the pages, then the stream from the cursor; frames batch; a reconnect resumes with after=<seq>.
  const cut = 6;
  let have = cut;
  const r = rig((c) => pageOf(done.slice(0, have), c.after, 100, true));
  r.follower.start();
  await settle();
  same([r.streams.map((s) => s.url), r.snaps.at(-1)!.connection, r.snaps.at(-1)!.state.lastSeq], [[`/api/runs/r1/trace/stream?after=${cut}&epoch=1`], "live", cut], "a live run: what is there is read, then the stream is opened after the last seq read");
  const before = r.snaps.length;
  r.streams[0].onopen?.({});
  r.streams[0].send("trace", { epoch: 1, events: done.slice(6, 8), live: true });
  r.streams[0].send("trace", { epoch: 1, events: done.slice(8, 10), live: true });
  r.streams[0].send("trace", { epoch: 1, events: done.slice(7, 10), live: true });
  same([r.snaps.length - before, r.snaps.at(-1)!.state.lastSeq], [0, cut], "events that arrive between two paints wait for the frame");
  same([r.paint(), r.snaps.length - before, r.snaps.at(-1)!.state.lastSeq, r.snaps.at(-1)!.state.count], [1, 1, 10, 10], "… and are applied together, once — an event sent twice counts once");

  // The stream breaks.
  have = 12;
  r.streams[0].onerror?.({});
  same([r.streams[0].closed, r.snaps.at(-1)!.connection, r.snaps.at(-1)!.error, r.timers.map((t) => t.ms)], [true, "reconnecting", "the live stream was interrupted", [1000]], "a broken stream is closed and tried again after a wait; the page says so");
  same(r.snaps.at(-1)!.state.lastSeq, 10, "… nothing that was read is lost");
  r.timers[0].fn();
  await settle();
  same([r.fetched.at(-1), r.streams.at(-1)!.url, r.snaps.at(-1)!.connection, r.snaps.at(-1)!.state.count], [{ after: 10, epoch: 1 }, "/api/runs/r1/trace/stream?after=12&epoch=1", "live", 12], "the reconnect reads what it missed from `after=10` and follows again from `after=12`: nothing twice, nothing lost");

  // A second break before the new stream delivered anything waits longer; a late event of the closed stream is ignored.
  r.streams.at(-1)!.onopen?.({});
  r.streams.at(-1)!.onerror?.({});
  same(r.timers.map((t) => t.ms), [1000, 2000], "a second break right away waits longer: a page that loaded and a stream that opened do not start the wait over");
  r.streams[0].send("trace", { epoch: 1, events: done.slice(12, 14), live: true });
  same(r.paint(), 0, "a closed stream is not listened to");

  // The run ends.
  have = done.length - 1;
  r.timers[1].fn();
  await settle();
  const s = r.streams.at(-1)!;
  s.send("trace", { epoch: 1, events: done.slice(done.length - 1), live: false });
  s.send("end", { epoch: 1, lastSeq: done.length });
  same(s.closed, true, "on `end` the stream is closed at once (the browser would otherwise reconnect)");
  r.paint();
  const last = r.snaps.at(-1)!;
  same([last.connection, last.state.final, last.state.live, last.state.count, last.state.ended?.status], ["ended", true, false, done.length, "done"], "… and the run is over, with every event read exactly once");
  r.follower.stop();
}
{
  // The page loads every time, the stream never delivers: each attempt waits longer than the one before.
  const r = rig((c) => pageOf(done.slice(0, 6), c.after, 100, true));
  r.follower.start();
  await settle();
  for (let i = 0; i < 6; i++) {
    r.streams.at(-1)!.onopen?.({});
    r.streams.at(-1)!.onerror?.({});
    r.timers.at(-1)!.fn();
    await settle();
  }
  same([r.timers.map((t) => t.ms), r.streams.length, r.snaps.at(-1)!.connection], [[1000, 2000, 4000, 8000, 15_000, 15_000], 7, "live"], "a stream that keeps failing while the page loads is tried at 1, 2, 4, 8, then every 15 seconds — not once a second for ever");
  // The stream delivers a frame: the connection works again, so the next break starts from a second.
  r.streams.at(-1)!.send("trace", { epoch: 1, events: [], live: true });
  r.streams.at(-1)!.onerror?.({});
  same(r.timers.at(-1)!.ms, 1000, "… and the wait starts over once the stream has delivered a frame");
  r.timers.at(-1)!.fn();
  await settle();
  r.streams.at(-1)!.onerror?.({});
  same(r.timers.at(-1)!.ms, 2000, "… and only then");
  r.follower.stop();
}
{
  // A reset: the trace was built again; what was read is dropped. A failed load is retried. An unknown run.
  const r = rig((c) => (c.epoch === undefined ? pageOf(done.slice(0, 5), c.after, 100, true, 1) : { ...pageOf(coordinator.slice(0, 9), 0, 100, true, 2), reset: true }));
  r.follower.start();
  await settle();
  r.streams[0].send("reset", { epoch: 2 });
  r.streams[0].send("trace", { epoch: 2, events: coordinator.slice(0, 4), live: true });
  r.paint();
  same([r.snaps.at(-1)!.state.epoch, r.snaps.at(-1)!.state.count, [...r.snaps.at(-1)!.state.turns.keys()]], [2, 4, ["t1"]], "a `reset` drops what was read: the events of the new build follow from the start");
  r.streams[0].onerror?.({});
  r.timers[0].fn();
  await settle();
  same([r.fetched.at(-1), r.snaps.at(-1)!.state.count, r.streams.at(-1)!.url], [{ after: 4, epoch: 2 }, 9, "/api/runs/r1/trace/stream?after=9&epoch=2"], "a page that answers `reset: true` replaces what was read");
  r.follower.stop();
  r.streams.at(-1)!.send("trace", { epoch: 2, events: coordinator.slice(9, 12), live: true });
  same(r.paint(), 0, "a stopped follower takes nothing more");

  let fail = true;
  const e = rig((c) => (fail ? new Error("503 Service Unavailable") : pageOf(done, c.after, 100, false)));
  e.follower.start();
  await settle();
  same([e.snaps.at(-1)!.connection, e.snaps.at(-1)!.error, e.timers.length], ["reconnecting", "503 Service Unavailable", 1], "a page that cannot be read is tried again, with the reason shown");
  fail = false;
  e.timers[0].fn();
  await settle();
  same([e.snaps.at(-1)!.connection, e.snaps.at(-1)!.error, e.snaps.at(-1)!.state.count], ["ended", undefined, done.length], "… until it can");

  const m = rig(() => null);
  m.follower.start();
  await settle();
  same([m.snaps.at(-1)!.connection, m.streams.length, m.timers.length], ["missing", 0, 0], "a run the server does not know has no trace, and is not asked for again");
}
{
  // The same against the server's own handlers: a store in a throwaway directory, a live run whose log grows.
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-runpage-")));
  const root = path.join(tmp, "data");
  const swarmDir = path.join(root, ".swarm");
  fs.mkdirSync(path.join(swarmDir, "logs"), { recursive: true });
  useDataDir(root);
  fs.writeFileSync(path.join(swarmDir, "config.json"), JSON.stringify({ version: 6, harnesses: { "claude-code": { prices: PRICES } } }));
  const runs = new Map<string, TracedRun>();
  let clock = Date.parse("2026-03-01T09:30:00.000Z");
  const store = new TraceStore({ swarmDir, getRun: (id) => runs.get(id), allRuns: () => [...runs.values()], harnessOf: (r) => (r.harness === "codex" ? codexAdapter : claudeCodeAdapter), config: () => loadConfig({ root }), now: () => clock });
  const logFile = path.join(swarmDir, "logs", "run-cccc0001.log");
  const lines = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "..", "fixtures", "trace-usage.log"), "utf8").trimEnd().split("\n");
  fs.writeFileSync(logFile, lines.slice(0, 4).join("\n") + "\n");
  const run: TracedRun = { id: "cccc0001", harness: "claude-code", startedAt: new Date(clock).toISOString(), status: "running", logFile, agent: "feature-analyst", agentName: "FeatureAnalyst", kind: "step", label: "Lifecycle Step" };
  runs.set(run.id, run);

  // The wire: a page is the route's answer as JSON; a stream is the route's follower writing SSE frames to the fake EventSource.
  const stops: (() => void)[] = [];
  const snaps: FollowerSnapshot[] = [];
  const urls: string[] = [];
  const timers: (() => void)[] = [];
  let frames: (() => void)[] = [];
  const paint = () => {
    const f = frames;
    frames = [];
    f.forEach((x) => x());
  };
  let current: FakeStream | null = null;
  const follower = new TraceFollower(
    run.id,
    {
      async fetchPage(id, cursor) {
        const a = tracePage(store, id, cursor);
        return a.status === 404 ? null : (JSON.parse(JSON.stringify(a.body)) as TracePage);
      },
      openStream(url) {
        urls.push(url);
        const s = new FakeStream(url);
        current = s;
        const q = new URL(url, "http://local.test").searchParams;
        const stop = followTrace(store, run.id, parseCursor(undefined, { after: q.get("after") ?? undefined, epoch: q.get("epoch") ?? undefined }), {
          write: (frame) => {
            const event = /^event: (.+)$/m.exec(frame)?.[1];
            const data = /^data: (.+)$/m.exec(frame)?.[1];
            if (event && data) s.send(event, JSON.parse(data));
          },
          end: () => undefined,
        }, { intervalMs: 15 });
        if (stop) stops.push(stop);
        return s;
      },
      setTimeout: (fn) => timers.push(fn),
      clearTimeout: () => undefined,
      frame: (fn) => void frames.push(fn),
    },
    (s) => void snaps.push(s),
  );
  follower.start();
  await settle();
  const first = snaps.at(-1)!;
  same([first.connection, first.state.live, urls.length, urls[0]], ["live", true, 1, `/api/runs/cccc0001/trace/stream?after=${first.state.lastSeq}&epoch=${first.state.epoch}`], "against the server: the page is read, then the stream is opened at its cursor");
  ok(first.state.count > 0 && first.state.count === first.state.lastSeq && [...buildTree(first.state).steps.values()].some((s) => s.status === "streaming"), "… and the run's first steps are there, in progress");

  fs.appendFileSync(logFile, lines.slice(4, 12).join("\n") + "\n");
  clock += 4000;
  await new Promise((r) => setTimeout(r, 80));
  paint();
  const second = snaps.at(-1)!;
  ok(second.state.lastSeq > first.state.lastSeq && second.state.count === second.state.lastSeq, "the log grows: the new events arrive through the stream, each once");

  // The connection drops; more is logged while it is away; the reconnect picks up from the cursor.
  stops.forEach((s) => s());
  current!.onerror?.({});
  fs.appendFileSync(logFile, lines.slice(12).join("\n") + "\n");
  clock += 4000;
  Object.assign(run, { status: "done", endedAt: new Date(clock).toISOString(), usage: claudeCodeAdapter.readUsage(logFile) });
  same(snaps.at(-1)!.connection, "reconnecting", "the connection drops");
  timers.shift()!();
  await settle();
  await new Promise((r) => setTimeout(r, 60));
  paint();
  const end = snaps.at(-1)!;
  const whole = store.read(run.id, 0, 5000)!;
  same([end.connection, end.state.final, end.state.count, end.state.lastSeq, end.state.ended?.status], ["ended", true, whole.lastSeq, whole.lastSeq, "done"], "… and after the reconnect the client has every event of the server's trace exactly once, to the end");
  same(JSON.stringify(buildTree(end.state).order), JSON.stringify(buildTree(applyEvents(emptyTrace(run.id), JSON.parse(JSON.stringify(whole.events)))).order), "… the same tree as from one read of the whole trace");
  follower.stop();
  stops.forEach((s) => s());
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 7. The components, rendered to static markup
// ---------------------------------------------------------------------------
const snapshotOf = (events: TraceEvent[], connection: FollowerSnapshot["connection"] = "ended"): FollowerSnapshot => ({ state: stateOf(events), connection });
const count = (html: string, re: RegExp): number => (html.match(re) ?? []).length;
const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ");
const noop = () => undefined;

for (const [name, events, harness, model] of [
  ["claude-code", done, "claude-code", "claude-opus-4-5"],
  ["codex", codexDone, "codex", "test-model"],
] as const) {
  // The page in the timeline.
  const html = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: snapshotOf(events), selected: null, onSelect: noop, initialView: "timeline", renderLog: () => createElement("p", null, "the log") }));
  const words = text(html);
  for (const w of ["FeatureAnalyst", "Lifecycle Step", "Harness", harness, "Model", model, "Done", "Duration", "1m 00s", "Tokens", "Cost", "Turns", "Tool calls", "Work item", "DEMO-12", "Run r1"]) ok(words.includes(w), `${name}: the header shows ${w}`);
  ok(/<a href="\/work\/item\/DEMO-12"/.test(html) && /<a href="\/runs"[^>]*aria-label="Back to the runs"/.test(html), `${name}: the work item and the runs list are real links`);
  ok(/<p class="sr-only" role="status" aria-live="polite">Run done<\/p>/.test(html), `${name}: a live region says the run's status, and only that`);
  const tree = buildTree(stateOf(events));
  ok(new RegExp(`role="treegrid"[^>]*aria-rowcount="${tree.order.length + 1}"[^>]*aria-colcount="5"`).test(html), `${name}: the timeline is a treegrid that knows its size`);
  same(count(html, /role="columnheader"/g), 5, `${name}: … with five column headers`);
  same(count(html, /role="row"/g), tree.order.length + 1, `${name}: … a row per step and the header row`);
  same(count(html, /role="gridcell"/g), tree.order.length * 5, `${name}: … five cells a row`);
  same(count(html, / tabindex="0" data-row=/g), 1, `${name}: … one row takes Tab (the others are reached with the arrow keys)`);
  ok(/aria-level="1"[^>]*aria-posinset="1"[^>]*aria-setsize="1"[^>]*aria-rowindex="2"[^>]*aria-selected="true"[^>]*aria-expanded="true"[^>]*data-row="run"/.test(html), `${name}: … the run is the first row, selected and open`);
  ok(/aria-level="3"[^>]*aria-selected="false"[^>]*tabindex="-1" data-row="/.test(html) && !/aria-level="3"[^>]*aria-expanded/.test(html), `${name}: … a tool call is a level-3 row with nothing to open`);
  same(count(html, /class="wf-bar /g), tree.order.length, `${name}: … every step has a bar on the time axis`);
  for (const b of ["Graph", "Timeline", "Log"]) ok(new RegExp(`<button type="button" class="run-seg-btn[^"]*" aria-pressed="(true|false)"[^>]*>${b}</button>`).test(html), `${name}: the ${b} view is a button that says whether it is on`);
  ok(/aria-pressed="true" title="Timeline \(T\)">Timeline/.test(html), `${name}: … and the timeline is the one on`);
  ok(/<input type="search"[^>]*placeholder="Search this run/.test(html) && /<span>Tool<\/span><select/.test(html) && /<span>Connector<\/span><select/.test(html) && /<input type="checkbox"\/>\s*Errors only/.test(html), `${name}: search, the tool and connector filters and "errors only" are labelled controls`);
  ok(!/Following|>Follow</.test(html) && !/class="run-live/.test(html), `${name}: a finished run has no live indicator and nothing to follow`);
  ok(/aria-label="Details of the run"/.test(html) && words.includes("Prompt, as sent at launch") && words.includes("Analyse DEMO-12 and write the analysis."), `${name}: with nothing selected the inspector shows the run, and the prompt it was launched with`);
  ok(count(html, />Copy</g) >= 2 && words.includes("Copy link"), `${name}: copy buttons on the payloads and for the link`);
  ok(!/[\u{1F300}-\u{1FAFF}✅❌\u{1F527}\u{1F4AC}]/u.test(html), `${name}: no emoji stand in for icons`);
}
{
  // The inspector: a model turn; a tool call; the failed call keeps its input.
  const s = stateOf(done);
  const tree = buildTree(s);
  const insp = (selected: string, state = s, t = tree, query?: string) => renderToStaticMarkup(createElement(Inspector, { runId: "r1", state, tree: t, selected, aggregates: aggregate(t), onSelect: noop, onFilter: noop, ...(query ? { query } : {}) }));
  const turn = text(insp("t1"));
  for (const w of ["Model turn", "claude-opus-4-5", "Prompt, as sent at launch", "Analyse DEMO-12 and write the analysis.", "Response", "I'll check the feature record.", "Reasoning (1)", "Look at the feature first.", "Tokens and cost", "The harness reported no tokens here.", "Cost unknown", "Tool calls of this turn (1)", "Raw events (1)"]) ok(turn.includes(w), `inspector, model turn: ${w}`);
  ok(/<details class="insp-raw insp-think"><summary>Reasoning/.test(insp("t1")), "… the reasoning is closed until asked for");
  const second = text(insp("t2"));
  ok(second.includes("The harness's log holds no prompt per turn: this turn carried on the conversation with the results of the 1 call of the turn before.") && second.includes("No text: the turn only called tools."), "a later turn says what it was given (the results of the turn before) instead of inventing a prompt");
  const call = text(insp("toolu_03"));
  for (const w of ["Tool call", "mcp__tracker__get_issue", "Connector tracker", "Name on the connector get_issue", "Input", '"id": "DEMO-12"', "Result", "Duration 2.0s", "Call id toolu_03", "only this tool", "only this connector", "Raw events (2)", '"line": 6']) ok(call.includes(w), `inspector, tool call: ${w}`);
  ok(text(insp("toolu_05")).includes("The run ended before the call was answered."), "a call the run never answered says so");

  const f = stateOf(failed);
  const ft = buildTree(f);
  const bad = insp("toolu_f1", f, ft);
  const badText = text(bad);
  for (const w of ["Failed", "The call failed. Its input is kept below, and the error is the result.", "Input", '"file_path": "/nope"', "Error", "File does not exist."]) ok(badText.includes(w), `inspector, failed tool call: ${w}`);
  ok(/class="insp-pre insp-pre-error"/.test(bad) && bad.indexOf("/nope") < bad.indexOf("File does not exist."), "… the input above the error, the error marked");

  const cx = stateOf(codexDone);
  const ct = buildTree(cx);
  const cbad = text(insp("item_5", cx, ct));
  ok(cbad.includes('"id": "NOPE-1"') && cbad.includes("issue not found") && cbad.includes("Connector gateway") && cbad.includes("Not known: the harness logs this call only when it has ended"), "codex: a failed tool call shows its input, its error, its connector — and no made-up duration");
  const cturn = text(insp("t1", cx, ct));
  ok(cturn.includes("Input 315") && cturn.includes("Output 122") && cturn.includes("Cache read 24K") && cturn.includes("Computed from the tokens and the model's price") && cturn.includes("Look at the issue first."), "codex: a turn shows tokens by type, where the cost comes from, and the reasoning the harness exposes");

  ok(/<mark>issue<\/mark>/.test(insp("item_5", cx, ct, "issue")), "the search words are marked in the inspector");
  const u = stateOf(usage);
  const ut = buildTree(u);
  const subText = text(insp("toolu_S", u, ut));
  for (const w of ["Sub-agent", "code-reader", "Task Read the handler", "Brief: the prompt the sub-agent was given", "Tokens and cost of the sub-agent's turns", "Steps of the sub-agent (2)"]) ok(subText.includes(w), `inspector, sub-agent: ${w}`);
  ok(text(insp("t3", u, ut)).includes("Prompt: the brief the sub-agent was given"), "a sub-agent's first turn shows the brief it was given as its prompt");
  const group = text(insp("agg:tool:Bash"));
  ok(group.includes("Tool Bash") && group.includes("Calls 1") && group.includes("Show only these in the trace") && group.includes("npx tsx engine/cli.ts feature DEMO-12"), "a node of the aggregated graph shows its calls, each a way to the step");
  ok(text(insp("no-such-step")).includes("The step this address names (no-such-step) is not in the trace (yet). Showing the run."), "an address that names a step that is not there shows the run, and says so");

  // A payload that was cut is fetched whole on request (the control is there; the fetch is the browser's).
  const cutState = applyEvents(emptyTrace("r1"), [
    { type: "llm.turn", id: "t1", parentStepId: null, startedAt: START, endedAt: START, costSource: "unknown", blocks: [], seq: 1, ts: START, tsSource: "observed" },
    { type: "tool.call", id: "c1", parentStepId: "t1", subagentId: null, name: "Read", input: { value: { path: "/big" }, size: 15 }, startedAt: START, seq: 2, ts: START, tsSource: "observed" },
    { type: "tool.result", id: "c1", output: { value: "the first part", size: 50_000, truncated: true, blobRef: "3" }, isError: false, endedAt: START, seq: 3, ts: START, tsSource: "observed" },
  ]);
  const cutText = text(insp("c1", cutState, buildTree(cutState)));
  ok(cutText.includes("Showing the beginning of 49 KB.") && cutText.includes("Load all of it"), "a payload that was cut for size says so and offers the whole");
}
{
  // The graph: both modes, both harnesses, and the same selection as the waterfall.
  for (const [name, events, pick] of [["claude-code", done, "toolu_03"], ["codex", codexDone, "item_5"]] as const) {
    const tree = buildTree(stateOf(events));
    const html = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: snapshotOf(events), selected: pick, onSelect: noop, initialView: "graph", initialMode: "expanded" }));
    const g = buildGraph(tree, { mode: "expanded" });
    ok(/role="group" aria-label="Run graph, expanded: \d+ nodes\. On a node, the arrow keys move to the next node, Home and End to the first and the last\. Shift and an arrow key pan, plus and minus zoom, zero fits\." tabindex="-1"/.test(html), `${name}, graph: the canvas is a group that says how to walk and move it`);
    same([count(html, /class="gn-main" tabindex="0"/g), count(html, /class="gn-main" tabindex="-1"/g)], [1, g.nodes.length - 1], `${name}, graph: one node is the graph's stop in the Tab order; the arrow keys reach the others`);
    ok(new RegExp(`data-node="${pick}"><button type="button" class="gn-main" tabindex="0"`).test(html), `${name}, graph: … the selected one`);
    same(count(html, /class="gn /g), g.nodes.length, `${name}, graph: a node per step, and the agent with what it works with`);
    same(count(html, /<path d="M [^"]+" class="ge /g), g.edges.length, `${name}, graph: an SVG path per edge`);
    ok(/class="gc-layer" style="width:\d+px;height:\d+px;transform:translate\(24px, 24px\) scale\(1\)"/.test(html), `${name}, graph: pan and zoom are one CSS transform on the layer`);
    same(count(html, /class="gn-main" tabindex="-?\d" aria-pressed="true"/g), 1, `${name}, graph: one node is the selected one`);
    ok(new RegExp(`class="gn [^"]*is-selected[^"]*"[^>]*data-node="${pick}"`).test(html), `${name}, graph: … the step the address names`);
    const node = g.nodes.find((n) => n.id === pick)!;
    ok(html.includes(`style="left:${node.x}px;top:${node.y}px;width:${node.w}px;height:${node.h}px" data-node="${pick}"`), `${name}, graph: nodes are placed where the layout says`);
    ok(/aria-label="Details of the tool call"/.test(html), `${name}, graph: the same inspector shows the selected step`);
    const timeline = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: snapshotOf(events), selected: pick, onSelect: noop, initialView: "timeline" }));
    ok(new RegExp(`aria-selected="true"[^>]*data-row="${pick}"`).test(timeline) && count(timeline, /aria-selected="true"/g) === 1, `${name}: the same step is the selected row of the timeline`);
    const inspectorOf = (h: string) => h.slice(h.indexOf('<aside class="run-side"'));
    same(inspectorOf(html), inspectorOf(timeline), `${name}: … and the inspector is the same in both views`);
    ok(/aria-label="Graph detail"/.test(html) && /aria-pressed="true"[^>]*>Expanded</.test(html) && /aria-pressed="false"[^>]*>Aggregated</.test(html), `${name}, graph: Aggregated and Expanded are a toggle`);

    const agg = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: snapshotOf(events), selected: null, onSelect: noop, initialView: "graph", initialMode: "aggregated" }));
    const ga = buildGraph(tree, { mode: "aggregated" });
    same([count(agg, /class="gn /g), count(agg, /<path d="M [^"]+" class="ge /g)], [ga.nodes.length, ga.edges.length], `${name}, aggregated: its nodes and edges`);
    ok(/class="gn-badge">\d+ calls?</.test(agg) && /class="gn-badge">\d+ turns?</.test(agg), `${name}, aggregated: call and turn counts are written on the nodes`);
    if (name === "codex") ok(/class="gn gn-toolkind gn-s-error[^"]*"/.test(agg) && /class="gn-badge gn-badge-err">1 failed</.test(agg) && /aria-label="Tool: shell, Failed, 2 calls, 1 failed/.test(agg), "codex, aggregated: a tool with a failed call carries an error badge, in words too");
  }
  // Statuses are words as well as colours; an "earlier steps" stub; the dimmed non-matches.
  const tree = buildTree(stateOf(coordinator));
  const g = buildGraph(tree, { mode: "expanded", open: new Set(["toolu_A1"]) });
  const html = renderToStaticMarkup(createElement(GraphCanvas, { graph: g, selected: "toolu_C3", onSelect: noop, matched: new Set(["toolu_C3"]) }));
  ok(/aria-label="Sub-agent: code-reviewer, Failed/.test(html) && /class="gn gn-subagent gn-s-error is-selected"/.test(html), "graph: a failed sub-agent says so in its label, not only by its colour");
  ok(/aria-expanded="true" aria-label="Close the lane of sub-agent feature-analyst"/.test(html) && /aria-expanded="false" aria-label="Open the lane of sub-agent pr-manager"/.test(html), "graph: a sub-agent's lane is opened and closed with a button that says which it is");
  ok(/class="ge ge-spawn"/.test(html), "graph: the branch to a sub-agent's lane is its own kind of edge");
  ok(count(html, /is-dim/g) === g.nodes.filter((n) => n.select && !n.select.startsWith("agg:") && n.select !== "run" && n.select !== "toolu_C3").length, "graph: with a filter set, the steps that do not match are dimmed");
  const inLane = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: snapshotOf(coordinator), selected: "toolu_a1", onSelect: noop, initialView: "graph", initialMode: "expanded" }));
  ok(/class="gn [^"]*is-selected[^"]*"[^>]*data-node="toolu_a1"/.test(inLane) && /aria-expanded="true" aria-label="Close the lane of sub-agent feature-analyst"/.test(inLane), "graph: a selected step inside a sub-agent has that sub-agent's lane open");
  const capped = buildGraph(buildTree(stateOf(bigTrace(200, 3))), { mode: "expanded", cap: 40 });
  const stub = renderToStaticMarkup(createElement(GraphCanvas, { graph: capped, selected: null, onSelect: noop }));
  ok(/aria-label="Earlier steps: 760 earlier steps, Done"/.test(stub), "graph: the stub for the steps not drawn says how many they are");
}
{
  // A live run: the indicator, follow, the step in progress, partial output.
  const part = traceOf(claudeCodeAdapter, "done.log", null, { lines: 2 });
  let s = stateOf(part);
  const seq = s.lastSeq;
  s = applyEvents(s, [
    { type: "llm.turn", id: "t9", parentStepId: null, startedAt: new Date(T0 + 30_000).toISOString(), costSource: "unknown", blocks: [], partial: true, seq: seq + 1, ts: new Date(T0 + 30_000).toISOString(), tsSource: "observed" },
    { type: "llm.delta", turnId: "t9", text: "Half a sen", seq: seq + 2, ts: new Date(T0 + 30_500).toISOString(), tsSource: "observed" },
  ]);
  const live: FollowerSnapshot = { state: s, connection: "live" };
  const html = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: live, record: { id: "r1", status: "running" }, selected: "t9", onSelect: noop, now: T0 + 45_000, onStop: noop, initialView: "timeline" }));
  const words = text(html);
  ok(/class="run-live is-live"[^>]*><span class="run-live-dot" aria-hidden="true"><\/span>Live</.test(html), "a live run shows a live indicator");
  ok(/<p class="sr-only" role="status" aria-live="polite">Run in progress\. Live\.<\/p>/.test(html), "… announced once, as a status");
  ok(/aria-pressed="false" title="Paused\. Press to follow the latest step again\.">.*?Follow<\/button>/.test(html), "… opened at a step, it stays on that step: following is paused, and one press takes it up again");
  const followed = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: live, record: { id: "r1", status: "running" }, selected: null, onSelect: noop, initialView: "timeline" }));
  ok(/aria-pressed="true" title="The view keeps the latest step in sight\. Scrolling or selecting a step pauses it\.">.*?Following<\/button>/.test(followed), "… opened without one, it is followed until the person scrolls or selects (the control says which)");
  ok(words.includes("Running") && words.includes("Elapsed") && words.includes("45s") && words.includes("Tokens so far") && words.includes("Cost so far") && />Stop<\/button>/.test(html), "… with elapsed time, running totals marked as such, and Stop");
  ok(/class="wf-row wf-k-llm wf-s-streaming is-selected"/.test(html) && /class="wf-bar wf-bar-llm wf-bar-streaming"/.test(html) && words.includes("In progress"), "the step in progress is marked in the timeline, in words too");
  ok(words.includes("Response, as it arrives") && words.includes("Half a sen") && words.includes("Streaming"), "partial model output is shown as it arrives");
  const graph = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: live, record: { id: "r1", status: "running" }, selected: null, onSelect: noop, initialView: "graph", initialMode: "expanded" }));
  ok(/class="ge ge-flow is-active"/.test(graph) && /class="gn gn-llm gn-s-streaming[^"]*"/.test(graph), "in the graph the edge to the step in progress is the animated one");
  const again = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: { state: s, connection: "reconnecting", error: "the live stream was interrupted" }, record: { id: "r1", status: "running" }, selected: null, onSelect: noop, initialView: "timeline" }));
  ok(/class="run-live is-off" title="the live stream was interrupted">Reconnecting…/.test(again) && /aria-live="polite">Live updates interrupted\. Reconnecting\.</.test(again), "a broken stream is shown and announced");

  const loading = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: { state: emptyTrace("r1"), connection: "loading" }, selected: null, onSelect: noop }));
  ok(text(loading).includes("Loading the trace…") && !/role="treegrid"/.test(loading), "before the first page: a loading line, no empty views");
  const missing = renderToStaticMarkup(createElement(RunView, { runId: "zz", snapshot: { state: emptyTrace("zz"), connection: "missing" }, selected: null, onSelect: noop, renderLog: () => createElement("p", null, "the log, as before") }));
  ok(text(missing).includes("This run has no trace.") && text(missing).includes("the log, as before"), "a run without a trace says so and still shows its log");
  const log = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: snapshotOf(done), selected: null, onSelect: noop, initialView: "log", renderLog: () => createElement("p", null, "the log, as before") }));
  ok(text(log).includes("the log, as before") && !/role="treegrid"/.test(log), "the Log view holds the run's log as the harness wrote it");
}
{
  // 5,000 steps: a long run opens in the timeline, and only a window of rows is in the page.
  const big = bigTrace(1250, 3);
  const t0 = performance.now();
  const state = stateOf(big);
  const tree = buildTree(state);
  const rows = visibleRows(tree, new Set());
  const g = buildGraph(tree, { mode: "aggregated" });
  const m = matchSteps(tree, state, { ...NO_FILTER, text: "file1250" });
  const ms = performance.now() - t0;
  same([tree.count, rows.length, g.nodes.length, m.ids], [5000, 5001, 7, ["c1250_0", "c1250_1"]], "5,000 steps: the tree, the rows, the aggregated graph and a search");
  ok(ms < 3000, `… all of it in ${Math.round(ms)}ms (well inside what a page can take per update)`);
  const html = renderToStaticMarkup(createElement(RunView, { runId: "big", snapshot: snapshotOf(big, "live"), selected: null, onSelect: noop }));
  ok(/aria-pressed="true" title="Timeline \(T\)"/.test(html), "a long run opens in the timeline");
  ok(/aria-rowcount="5002"/.test(html), "… which knows all its rows");
  const drawn = count(html, / data-row="/g);
  ok(drawn > 10 && drawn < 60, `… and draws only the ones in view (${drawn} of 5001)`);
  ok(/<div style="height:\d+px" role="presentation"><\/div>/.test(html), "… the rest is a spacer of their height, so the scrollbar is true");
  const wf = renderToStaticMarkup(createElement(Waterfall, { tree, rows, selected: "t3", onSelect: noop, onToggle: noop, matched: new Set(["c1_0"]), query: "step" }));
  ok(/class="wf-row wf-k-tool wf-s-ok is-hit"/.test(wf) && /<mark>Step<\/mark><span> 3<\/span>/.test(wf), "search matches are marked in the rows");
  const graph = renderToStaticMarkup(createElement(RunView, { runId: "big", snapshot: snapshotOf(big, "live"), selected: null, onSelect: noop, initialView: "graph" }));
  ok(/aria-pressed="true"[^>]*>Aggregated</.test(graph) && count(graph, /class="gn /g) === 7, "… and its graph opens aggregated");
  const expanded = renderToStaticMarkup(createElement(RunView, { runId: "big", snapshot: snapshotOf(big, "live"), selected: null, onSelect: noop, initialView: "graph", initialMode: "expanded" }));
  ok(text(expanded).includes("Showing the latest 400 of 5000 steps.") && text(expanded).includes("Show 400 more") && text(expanded).includes("Show all"), "expanded, it says how many of the steps it shows and offers the rest");
}

// ---------------------------------------------------------------------------
// 8. What the review found
// ---------------------------------------------------------------------------
const at = (ms: number) => new Date(T0 + ms).toISOString();
/** Events written by hand, numbered in order. Not typed as events: some of them are malformed on purpose. */
const numbered = (list: Record<string, unknown>[], from = 0): TraceEvent[] => list.map((e, i) => ({ seq: from + i + 1, ts: at((from + i) * 1000), tsSource: "observed", ...e }) as unknown as TraceEvent);
/** Every node the arrow keys, Home and End reach from the first. */
function reached(g: Graph): Set<string> {
  const seen = new Set<string>([g.nodes[0].id]);
  const todo = [g.nodes[0].id];
  while (todo.length) {
    const cur = todo.pop()!;
    for (const key of ["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"]) {
      const to = graphKey(g.nodes, cur, key);
      if (to && !seen.has(to)) {
        seen.add(to);
        todo.push(to);
      }
    }
  }
  return seen;
}
{
  // The graph, walked with the keyboard.
  const tree = buildTree(stateOf(coordinator));
  const open = buildGraph(tree, { mode: "expanded", open: new Set(["toolu_A1"]) });
  const cell = (id: string | null) => {
    const n = open.nodes.find((x) => x.id === id);
    return n ? [n.col, n.row] : null;
  };
  const firstTurn = open.nodes.find((n) => n.kind === "llm")!;
  same([graphKey(open.nodes, ROOT_ID, "ArrowRight"), graphKey(open.nodes, firstTurn.id, "ArrowLeft"), graphKey(open.nodes, ROOT_ID, "ArrowLeft"), graphKey(open.nodes, ROOT_ID, "ArrowUp")], [firstTurn.id, ROOT_ID, null, null], "graph keys: Right from the agent is the first turn, Left comes back, and there is nothing before the agent");
  same([cell(graphKey(open.nodes, "toolu_A1", "ArrowDown")), cell(graphKey(open.nodes, "toolu_A1", "ArrowRight")), cell(graphKey(open.nodes, "t2", "ArrowRight"))], [[2, 1], [3, 0], [4, 2]], "… Down is the next call of the stack, Right the next column at the nearest row — along the run's chain, and along a sub-agent's lane");
  same([graphKey(open.nodes, firstTurn.id, "Home"), graphKey(open.nodes, firstTurn.id, "End"), graphKey(open.nodes, "nowhere", "ArrowRight"), graphKey(open.nodes, firstTurn.id, "a"), graphKey([], null, "End")], [ROOT_ID, open.nodes.at(-1)!.id, ROOT_ID, null, null], "… Home and End are the first and the last node; a node that is gone starts again at the first; other keys are not the graph's");
  const graphs: [string, Graph][] = [
    ["a run, expanded", buildGraph(buildTree(stateOf(done)), { mode: "expanded" })],
    ["a run with a sub-agent's lane open", open],
    ["codex, expanded", buildGraph(buildTree(stateOf(codexDone)), { mode: "expanded" })],
    ["aggregated", buildGraph(tree, { mode: "aggregated" })],
    ["a capped long run", buildGraph(buildTree(stateOf(bigTrace(200, 3))), { mode: "expanded", cap: 40 })],
  ];
  for (const [name, g] of graphs) same(reached(g).size, g.nodes.length, `graph keys: every node of ${name} can be reached from the first (${g.nodes.length} nodes)`);

  // The Tab stop, and what is in the page.
  same([focusStop(open.nodes, "t2", "toolu_C3"), focusStop(open.nodes, "gone", "toolu_C3"), focusStop(open.nodes, null, null), focusStop(open.nodes, null, "no-such-step"), focusStop([], "t2", null)], ["t2", "toolu_C3", ROOT_ID, ROOT_ID, null], "the graph's Tab stop: the node that had the focus, else the selected one, else the first");
  const long = graphs[4][1];
  const vp = { width: 600, height: 400 };
  const v0 = { scale: 1, x: 0, y: 0 };
  const far = long.nodes.at(-1)!;
  const inPage = mounted(long.nodes, v0, vp, [far.id, null, "no-such-node", far.id]);
  ok(!inSight(long.nodes, v0, vp).includes(far) && inPage.includes(far) && inPage.length === inSight(long.nodes, v0, vp).length + 1, "culling: the node that holds the focus stays in the page when it is out of sight (once, and only it)");
  same(mounted(long.nodes, v0, null, []).length, long.nodes.length, "… everything before the viewport is known");
  const shown = reveal(v0, far, vp);
  ok(inSight([far], shown, vp, 0).length === 1 && inSight([far], v0, vp, 0).length === 0, "… and walking to it pans it into sight");
  const stopOnly = renderToStaticMarkup(createElement(GraphCanvas, { graph: open, selected: null, onSelect: noop }));
  ok(/data-node="run"><button type="button" class="gn-main" tabindex="0"/.test(stopOnly) && count(stopOnly, /class="gn-main" tabindex="0"/g) === 1, "with nothing selected the first node is the Tab stop");
  ok(/class="gn-expand is-open" tabindex="-1"/.test(stopOnly), "a lane button is in the Tab order only with its node");
}
{
  // Steps the graph has no node for are counted, and the page says so.
  const events = numbered([
    { type: "run.started", runId: "r1", harness: "claude-code", agentName: "Tester" },
    { type: "llm.turn", id: "t1", parentStepId: null, startedAt: at(0), endedAt: at(500), costSource: "unknown", blocks: [] },
    { type: "tool.call", id: "c1", parentStepId: "t1", subagentId: null, name: "Read", input: { value: { path: "/a" }, size: 12 }, startedAt: at(600) },
    { type: "tool.result", id: "c1", output: { value: "ok", size: 2 }, isError: false, endedAt: at(900) },
    { type: "tool.result", id: "lost", output: { value: "late", size: 4 }, isError: false, endedAt: at(950), orphan: true },
    { type: "annotation", kind: "rate-limit", text: "Slowed down for 3 seconds" },
    { type: "annotation", kind: "hook", text: "PostToolUse ran", stepId: "c1" },
  ]);
  const tree = buildTree(stateOf(events));
  const g = buildGraph(tree, { mode: "expanded" });
  same([tree.count, g.nodes.filter((n) => n.select && n.select !== ROOT_ID && !n.attached).map((n) => n.id), g.omitted], [5, ["t1", "c1"], 3], "expanded: a result without its call and two notes have no node — and are counted");
  same([buildGraph(tree, { mode: "aggregated" }).omitted, buildGraph(buildTree(stateOf(done)), { mode: "expanded" }).omitted, buildGraph(buildTree(emptyTrace("e")), { mode: "expanded" }).omitted], [2, 0, 0], "aggregated counts the notes (the lost result is in its tool's count); a run with neither has nothing left out");
  const page = text(renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: { state: stateOf(events), connection: "ended" }, selected: null, onSelect: noop, initialView: "graph", initialMode: "expanded" })));
  ok(page.includes("3 steps are not drawn in this graph") && page.includes("See the timeline"), "the run page says how many steps the graph leaves out, and where they are");
  const clean = text(renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: snapshotOf(done), selected: null, onSelect: noop, initialView: "graph", initialMode: "expanded" })));
  ok(!clean.includes("not drawn in this graph"), "… and says nothing when every step is drawn");
  const rows = visibleRows(tree, new Set()).map((r) => r.id);
  ok(["lost", "note:6", "note:7"].every((id) => rows.includes(id)), "… the timeline has them all");
  // A closed sub-agent stands for what is in it; opened, its notes are counted.
  const sub = numbered([
    { type: "run.started", runId: "r1", harness: "claude-code" },
    { type: "llm.turn", id: "t1", parentStepId: null, startedAt: at(0), costSource: "unknown", blocks: [] },
    { type: "tool.call", id: "s1", parentStepId: "t1", subagentId: null, name: "Task", input: { value: {}, size: 2 }, startedAt: at(100) },
    { type: "subagent.started", id: "s1", agentType: "reader" },
    { type: "llm.turn", id: "t2", parentStepId: "s1", startedAt: at(200), costSource: "unknown", blocks: [] },
    { type: "annotation", kind: "hook", text: "inside", subagentId: "s1" },
  ]);
  const st = buildTree(stateOf(sub));
  same([buildGraph(st, { mode: "expanded" }).omitted, buildGraph(st, { mode: "expanded", open: new Set(["s1"]) }).omitted], [0, 1], "a closed sub-agent stands for its steps; opened, the note in its lane is one not drawn");
}
{
  // Marks: the offsets are those of the text, not of its lower-cased copy.
  const t = "İİ abc İ";
  ok(t.toLowerCase().length !== t.length, "(lower-casing this text lengthens it)");
  same(highlight(t, "abc"), [{ text: "İİ ", hit: false }, { text: "abc", hit: true }, { text: " İ", hit: false }], "a mark sits on the word it marks, after characters that grow when lower-cased");
  same(highlight(t, "ABC İ").filter((p) => p.hit).map((p) => p.text), ["İ", "İ", "abc", "İ"], "… such a character can be searched for and is marked whole");
  for (const [txt, q] of [[t, "abc"], [t, "i"], ["ǅungla İstanbul ΣΑΣ", "stan σ"], ["plain Text", "TEXT plain"], ["", "x"], ["x", ""]] as const) same(highlight(txt, q).map((p) => p.text).join(""), txt, `… and the pieces put together are the text ("${txt}" / "${q}")`);
  same(highlight("Read the handler", "the").map((p) => [p.text, p.hit]), [["Read ", false], ["the", true], [" handler", false]], "(the usual case is as before)");
}
{
  // Streamed text that arrives before its turn is placed under its sub-agent.
  const base = numbered([
    { type: "run.started", runId: "r1", harness: "claude-code" },
    { type: "llm.turn", id: "t1", parentStepId: null, startedAt: at(0), costSource: "unknown", blocks: [] },
    { type: "tool.call", id: "s1", parentStepId: "t1", subagentId: null, name: "Task", input: { value: {}, size: 2 }, startedAt: at(100) },
    { type: "subagent.started", id: "s1", agentType: "reader" },
  ]);
  let s = applyEvents(stateOf(base), numbered([{ type: "llm.delta", turnId: "t2", parentStepId: "s1", text: "Reading" }], 4));
  const first = buildTree(s);
  same([first.steps.get("t2")!.parentId, first.steps.get("s1")!.children, first.steps.get(ROOT_ID)!.children, first.steps.get("s1")!.doing], ["s1", ["t2"], ["t1"], "Reading"], "a turn first seen as streamed text hangs under its sub-agent, not under the run");
  s = applyEvents(s, numbered([{ type: "llm.turn", id: "t2", parentStepId: "s1", startedAt: at(4000), costSource: "unknown", blocks: [], partial: true }], 5));
  same([buildTree(s).steps.get("t2")!.parentId, s.turns.get("t2")!.delta, s.turns.get("t2")!.seq], ["s1", "Reading", 5], "… and stays there, with its text and its place, when the turn's own event comes");
  const old = applyEvents(stateOf(base), numbered([{ type: "llm.delta", turnId: "t2", text: "Reading" }], 4));
  same(buildTree(old).steps.get("t2")!.parentId, ROOT_ID, "(a trace stored before the text named its place: under the run until the turn's event says where)");
  same(buildTree(applyEvents(old, numbered([{ type: "llm.turn", id: "t2", parentStepId: "s1", startedAt: at(4000), costSource: "unknown", blocks: [], partial: true }], 5))).steps.get("t2")!.parentId, "s1", "(… which it then does)");
}
{
  // The header shows the session a run resumed; the inspector of the run has one "Ended".
  const resumed = numbered([{ type: "run.started", runId: "r2", harness: "claude-code", agentName: "Implementer", resumedFrom: "sess-41", recoveryOf: "r1" }]);
  const state = stateOf(resumed);
  same([summarise(state, buildTree(state)).resumedFrom, summarise(emptyTrace("r2"), buildTree(emptyTrace("r2")), { id: "r2", resumedFrom: "sess-9" }).resumedFrom, summarise(stateOf(done), buildTree(stateOf(done))).resumedFrom], ["sess-41", "sess-9", undefined], "the summary carries the resumed session: from the trace, else from the run's record, else none");
  const head = (props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(RunView, { runId: "r2", snapshot: { state, connection: "live" }, selected: null, onSelect: noop, initialView: "timeline", ...props }));
  ok(/<dt>Resumed from<\/dt><dd title="The harness session this run carried on"><span class="run-id">session sess-41<\/span><\/dd>/.test(head()), "the header shows the session the run resumed");
  ok(/<dt>Resumed from<\/dt><dd[^>]*><a[^>]*href="\/runs\/r1"[^>]*>run r1<\/a> <span class="run-id">session sess-41<\/span>/.test(head({ resumedFromRun: "r1" })), "… with a link to the earlier run of that session where one is known");
  ok(!text(renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: snapshotOf(done), selected: null, onSelect: noop, initialView: "timeline" }))).includes("Resumed from"), "… and nothing for a run that resumed none");

  const run = renderToStaticMarkup(createElement(Inspector, { runId: "r1", state: stateOf(done), tree: buildTree(stateOf(done)), selected: null, aggregates: aggregate(buildTree(stateOf(done))), onSelect: noop }));
  same([count(run, /<dt>Ended<\/dt>/g), count(run, /<dt>Outcome<\/dt><dd>done/g)], [1, 1], "the run's inspector says how it ended (Outcome) and when (Ended): no label twice");
  for (const [name, events] of [["claude-code", done], ["codex", codexDone], ["a sub-agent run", usage], ["a failed run", failed]] as const) {
    const st = stateOf(events);
    const tr = buildTree(st);
    for (const id of tr.order) {
      const html = renderToStaticMarkup(createElement(Inspector, { runId: "r1", state: st, tree: tr, selected: id, aggregates: aggregate(tr), onSelect: noop }));
      const labels = [...html.matchAll(/<dl class="insp-facts">(.*?)<\/dl>/g)].map((m) => [...m[1].matchAll(/<dt>(.*?)<\/dt>/g)].map((d) => d[1]));
      ok(labels.every((l) => new Set(l).size === l.length), `${name}: no fact of step ${id} is listed twice`);
    }
  }
}

// ---------------------------------------------------------------------------
// 9. Empty, partial and malformed traces
// ---------------------------------------------------------------------------
/** Everything the run page does with a trace, on this one: the model, the search, the layout, and every component on every step. */
function exercise(state: TraceState, connection: FollowerSnapshot["connection"]): number {
  const tree = buildTree(state);
  const snapshot: FollowerSnapshot = { state, connection };
  const aggs = aggregate(tree);
  summarise(state, tree);
  summarise(state, tree, { id: state.runId, status: "running" }, T0 + 99_000);
  facets(tree);
  matchSteps(tree, state, { ...NO_FILTER, text: "a e" });
  matchSteps(tree, state, { text: "", tools: ["Read"], connectors: ["built-in"], errorsOnly: true });
  const rows = visibleRows(tree, new Set());
  for (const key of ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End", "PageDown"]) treeKey(rows, tree, tree.order.at(-1) ?? null, key);
  const subs = new Set([...tree.steps.values()].filter((s) => s.kind === "subagent").map((s) => s.id));
  for (const g of [buildGraph(tree, { mode: "expanded" }), buildGraph(tree, { mode: "expanded", open: subs, cap: 3 }), buildGraph(tree, { mode: "aggregated" })]) {
    for (const key of ["ArrowRight", "ArrowDown", "End"]) graphKey(g.nodes, g.nodes[0]?.id ?? null, key);
    renderToStaticMarkup(createElement(GraphCanvas, { graph: g, selected: tree.order.at(-1) ?? null, onSelect: noop, matched: new Set<string>() }));
  }
  compareRuns(figuresOf(state), figuresOf(emptyTrace("other")));
  renderToStaticMarkup(createElement(CompareView, { a: { snapshot }, b: { snapshot: { state: emptyTrace("other"), connection: "ended" } } }));
  renderToStaticMarkup(createElement(Waterfall, { tree, rows, selected: tree.order.at(-1) ?? null, onSelect: noop, onToggle: noop, query: "a" }));
  for (const view of ["graph", "timeline"] as const) for (const mode of ["expanded", "aggregated"] as const) renderToStaticMarkup(createElement(RunView, { runId: state.runId, snapshot, selected: tree.order.at(-1) ?? null, onSelect: noop, initialView: view, initialMode: mode, now: T0 + 99_000 }));
  for (const id of [...tree.order, ...aggs.keys(), "no-such-step"]) renderToStaticMarkup(createElement(Inspector, { runId: state.runId, state, tree, selected: id, aggregates: aggs, query: "a", onSelect: noop, onFilter: noop }));
  return tree.order.length;
}
{
  // Nothing at all, in every state of the connection.
  for (const c of ["loading", "live", "reconnecting", "ended", "missing"] as const) {
    exercise(emptyTrace("e"), c);
    checks++;
  }
  const empty = buildTree(emptyTrace("e"));
  same([empty.order, empty.count, empty.steps.get(ROOT_ID)!.title, buildGraph(empty, { mode: "expanded" }).nodes.map((n) => n.id), visibleRows(empty, new Set()).length], [[ROOT_ID], 0, "Run", [ROOT_ID], 1], "an empty trace is a run with no steps: one row, one node");
  const none = text(renderToStaticMarkup(createElement(RunView, { runId: "e", snapshot: { state: emptyTrace("e"), connection: "live" }, selected: null, onSelect: noop, initialView: "graph" })));
  ok(none.includes("Model not named") && none.includes("Tokens so far not reported") && none.includes("The launch prompt was not recorded"), "… drawn as such: what is not known is said to be not known");

  // Every prefix of every fixture: a run seen at any moment, live and cut off there.
  let prefixes = 0;
  for (const events of [done, coordinator, failed, usage, codexDone, codexTwo]) {
    for (let n = 0; n <= events.length; n++) {
      exercise(applyEvents(emptyTrace("r1"), events.slice(0, n)), "live");
      exercise(applyEvents(emptyTrace("r1"), events.slice(0, n), { live: false, final: true }), "ended");
      prefixes++;
    }
    // … and with its beginning missing (a cursor that starts mid-run): results before calls, turns under steps that are not there.
    for (let n = 1; n < events.length; n += 3) exercise(applyEvents(emptyTrace("r1"), events.slice(n).map((e, i) => ({ ...e, seq: i + 1 }))), "live");
  }
  checks++;
  ok(prefixes > 100, `every prefix of the six fixture traces (${prefixes}) goes through the model, the search, the layout and every component`);
}
{
  // Events with fields missing. Each of these threw, or would have.
  const bare = numbered([
    { type: "run.started" },
    { type: "llm.turn", id: "t1" },
    { type: "llm.turn", id: "t2", parentStepId: "t1", blocks: "not a list", usage: { input: 5 }, costUsd: "free", costSource: "guessed", blocksFrom: -3 },
    { type: "llm.turn", id: "t3", blocks: [null, { kind: "text" }, { kind: "text", text: { value: "said" } }, { kind: "other", text: { value: "x" } }] },
    { type: "llm.turn" },
    { type: "llm.delta", turnId: "t4" },
    { type: "llm.delta" },
    { type: "tool.call", id: "c1", parentStepId: "t1" },
    { type: "tool.call" },
    { type: "tool.result", id: "c1" },
    { type: "tool.result", id: "lost" },
    { type: "tool.result" },
    { type: "subagent.started", id: "c1" },
    { type: "subagent.ended", id: "c1", status: 7 },
    { type: "subagent.started" },
    { type: "human.request", id: "h1" },
    { type: "human.response", id: "h2", options: "yes" },
    { type: "human.request", id: "h3", options: "yes or no", prompt: 12 },
    { type: "human.request" },
    { type: "annotation" },
    { type: "annotation", kind: "permission-denial", stepId: "c1" },
    { type: "annotation", text: 42, stepId: "nowhere" },
    { type: "something.new", id: "x" },
    { type: "run.ended" },
  ]);
  const junk = [null, undefined, 7, "event", {}, { type: "llm.turn", id: "t9", blocks: [] }, { seq: "12", type: "annotation", text: "no number" }, { seq: Number.NaN, type: "annotation" }] as unknown as TraceEvent[];
  const s = applyEvents(emptyTrace("m"), [...junk, ...bare]);
  same([s.count, s.lastSeq, [...s.turns.keys()], [...s.calls.keys()], [...s.subs.keys()], [...s.humans.keys()], s.annotations.length, !!s.ended, s.final], [bare.length, bare.length, ["t1", "t2", "t3", "t4"], ["c1", "lost"], ["c1"], ["h1", "h2", "h3"], 3, true, true], "malformed events: what has no seq is not an event, what has no id has no place; the rest is kept");
  same([s.turns.get("t1")!.blocks, s.turns.get("t1")!.costSource, s.turns.get("t1")!.startedAt, s.turns.get("t2")!.usage, s.turns.get("t2")!.costUsd, s.turns.get("t3")!.blocks.length, s.turns.get("t4")!.delta], [[], "unknown", at(1000), { input: 5, output: 0, cacheRead: 0, cacheWrite: 0 }, undefined, 2, ""], "a turn without blocks has none; without a start it starts when it was logged; figures that are not figures are not counted");
  const tree = buildTree(s);
  same([tree.count, tree.steps.get("note:20")!.title, tree.steps.get("note:22")!.title, tree.steps.get("c1")!.status, tree.steps.get("t3")!.title, tree.steps.get(ROOT_ID)!.status, tree.steps.get(ROOT_ID)!.cost], [12, "Note", "42", "denied", "said", "cut", "unknown"], "the tree of a malformed trace: a note without text is still a note, a run that ended without saying how was cut off, at a cost that is not known");
  same([runTotals(s.ended), subagentStats(s.ended), runTotals(undefined), subagentStats(undefined)], [{ costSource: "unknown", partial: true }, { count: 0, failed: 0 }, { costSource: "unknown", partial: true }, { count: 0, failed: 0 }], "run.ended without totals or sub-agent figures: nothing is known, and it is partial");
  const sum = summarise(s, tree);
  same([sum.status, sum.tone, sum.turns, sum.toolCalls, sum.partial, sum.cost, sum.costSource], ["Unknown", "cut", 4, 2, true, "unknown", "unknown"], "… the header counts the turns and calls itself when the run's end gives no figure");
  const withTotals = applyEvents(emptyTrace("m"), numbered([{ type: "run.ended", status: "done", totals: { turns: 9, costUsd: 1.5, costSource: "reported", partial: false, tokens: { input: 1 } }, subagents: { count: 2 } }]));
  same([runTotals(withTotals.ended), subagentStats(withTotals.ended)], [{ tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 1.5, costSource: "reported", turns: 9, partial: false }, { count: 2, failed: 0 }], "… and what it does give stands");
  same([oneLine(undefined), oneLine(null), oneLine(42 as unknown as string), payloadText(undefined), payloadText("text" as unknown as never), payloadText({ value: undefined, size: 0 })], ["", "", "42", "", "", ""], "the text of nothing is empty");
  const n = exercise(s, "ended");
  ok(n === 13, "… and every view and every step's inspector draws it");
  exercise(applyEvents(emptyTrace("m"), bare.slice(0, -1)), "live");
  checks++;
  const insp = (id: string) => text(renderToStaticMarkup(createElement(Inspector, { runId: "m", state: s, tree, selected: id, aggregates: aggregate(tree), onSelect: noop })));
  ok(insp(ROOT_ID).includes("Outcome unknown") && insp(ROOT_ID).includes("Cost unknown") && !insp(ROOT_ID).includes("Sub-agents"), "the run's inspector on a run.ended with nothing in it");
  {
    // A run that was stopped: its inspector calls it as its header does, not "Failed".
    const stopped = applyEvents(emptyTrace("m"), numbered([{ type: "run.started", agent: "a", harness: "h" }, { type: "run.ended", status: "stopped", isError: true }]));
    const head = renderToStaticMarkup(createElement(Inspector, { runId: "m", state: stopped, tree: buildTree(stopped), selected: ROOT_ID, aggregates: aggregate(buildTree(stopped)), onSelect: noop })).match(/<header class="insp-head">.*?<\/header>/s)?.[0] ?? "";
    ok(text(head).includes("Stopped") && !text(head).includes("Failed"), "the inspector names the run by how it ended");
  }
  ok(insp("t1").includes("No text: the turn only called tools.") && insp("t3").includes("said") && insp("note:20").includes("Note") && insp("human:h3").includes("Human request"), "… and those of a turn without blocks, a note without text, a request without a kind");
}

{
  // Fields of the wrong type: an object, a list or a number where a text belongs (and the other way round).
  // Each of the texts below reached the page as a child and threw there.
  const O = { o: 1 };
  const wrong = numbered([
    { type: "run.started", runId: O, agent: O, agentName: [O], label: {}, harness: O, model: { m: 1 }, stage: O, kind: O, resumedFrom: { id: 1 }, recoveryOf: O, fallbackOf: [1], parentRunId: O, sessionId: O, effort: O, budgetUsd: "5", target: "feature", tools: "Bash", connectors: [O, "tracker"], prompt: "a prompt", ts: O, tsSource: O, line: O },
    { type: "llm.turn", id: "t1", parentStepId: O, model: { m: 1 }, startedAt: O, endedAt: 5, stopReason: O, costUsd: O, blocks: [{ kind: "text", text: "bare" }, { kind: "thinking", text: { value: O, size: "big", truncated: "yes", blobRef: O } }, { kind: "text", text: { value: "said", size: 4 } }] },
    { type: "llm.delta", turnId: "t2", parentStepId: O, text: O },
    { type: "tool.call", id: "c1", parentStepId: "t1", subagentId: O, name: { n: 1 }, connector: O, tool: [O], input: "ls", startedAt: O },
    { type: "tool.result", id: "c1", output: O, isError: O, endedAt: O, durationMs: "long" },
    { type: "tool.call", id: "c2", parentStepId: "t1", name: "Task", input: { value: { description: O, prompt: O }, size: 2 } },
    { type: "subagent.started", id: "c2", agentType: O, description: O, prompt: [O], taskId: O },
    { type: "subagent.ended", id: "c2", status: O, summary: O, model: O, tokens: O, toolUses: O, durationMs: O },
    { type: "human.request", id: "h1", kind: O, prompt: O, options: [O, "yes", 3] },
    { type: "human.response", id: "h1", kind: O, answer: O, actor: O },
    { type: "annotation", kind: O, text: O, stepId: O, subagentId: O },
    { type: "annotation", kind: "hook", text: ["a", "b"] },
    { type: "run.ended", status: O, reason: O, isError: O, result: "all of it", totals: "many", subagents: "some", durationMs: O, durationApiMs: O, ttftMs: O, openToolCalls: O },
  ]);
  const w = applyEvents(emptyTrace("w"), wrong);
  const st = w.started!;
  same([st.agent, st.agentName, st.label, st.harness, st.model, st.stage, st.resumedFrom, st.recoveryOf, st.fallbackOf, st.parentRunId, st.target, st.tools, st.connectors, st.prompt, st.budgetUsd], [undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, ["tracker"], undefined, undefined], "run.started with fields of the wrong type: each is read as missing (a list keeps its texts)");
  same([w.turns.get("t1")!.model, w.turns.get("t1")!.parentStepId, w.turns.get("t1")!.endedAt, w.turns.get("t1")!.blocks.map((b) => [b.kind, b.text.value, b.text.size, b.text.truncated, b.text.blobRef]), w.turns.get("t2")!.delta], [undefined, null, "5", [["text", "", 0, undefined, undefined], ["thinking", O, 0, true, undefined], ["text", "said", 4, undefined, undefined]], ""], "a turn's model that is an object is no model; a block whose text is no payload is an empty one");
  same([w.calls.get("c1")!.call!.name, w.calls.get("c1")!.call!.input, w.calls.get("c1")!.result!.output, w.subs.get("c2")!.started!.agentType, w.subs.get("c2")!.ended!.status, w.humans.get("h1")!.request!.options, w.annotations.map((a) => a.text), w.ended!.status, w.ended!.reason, w.ended!.result], [undefined, undefined, { value: undefined, size: 0 }, undefined, undefined, ["yes"], [undefined, undefined], undefined, undefined, undefined], "… and so for a tool's name, a payload, a sub-agent's type, a request's options, a note's text and the run's end");
  const tree = buildTree(w);
  same([tree.steps.get(ROOT_ID)!.title, tree.steps.get("t1")!.title, tree.steps.get("t1")!.detail, tree.steps.get("c1")!.title, tree.steps.get("c1")!.name, tree.steps.get("c2")!.title], ["Run", "said", undefined, "unknown", "unknown", "Sub-agent"], "the tree names them as it names what is missing");
  const texts = (v: unknown, path = "", seen = new Set<unknown>()): string[] => {
    if (v === null || typeof v !== "object" || seen.has(v)) return [];
    seen.add(v);
    if (v instanceof Map) return [...v].flatMap(([k, x]) => texts(x, `${path}.${String(k)}`, seen));
    return Object.entries(v).flatMap(([k, x]) => (["title", "detail", "model", "name", "tool", "connector", "doing"].includes(k) && x !== undefined && typeof x !== "string" ? [`${path}.${k}`] : texts(x, `${path}.${k}`, seen)));
  };
  same(texts(tree.steps), [], "no step carries anything but a text where the page draws a text");
  const sum = summarise(w, tree, { id: "w", label: {}, agentName: O, agent: O, model: O, harness: O, stage: O, resumedFrom: { id: 1 }, endReason: O, recoveryOf: O, supersededBy: O, target: "x", status: O } as never, T0);
  same([sum.agent, sum.label, sum.harness, sum.model, sum.stage, sum.resumedFrom, sum.reason, sum.links, sum.target, sum.status], ["Run", undefined, undefined, undefined, undefined, undefined, undefined, [], undefined, "Unknown"], "the header of such a run (and of such a record) says nothing where it was told nothing it can read");
  const n = exercise(w, "ended");
  ok(n > 5, "… and every view and every step's inspector draws it, where each of these threw");
  exercise(applyEvents(emptyTrace("w"), wrong.slice(0, -1)), "live");
  checks++;
  const page = text(renderToStaticMarkup(createElement(RunView, { runId: "w", snapshot: { state: w, connection: "ended" }, record: { id: "w", label: {}, resumedFrom: { id: 1 } } as never, selected: null, onSelect: noop, initialView: "timeline" })));
  ok(!page.includes("[object Object]") && page.includes("Model not named"), "the page shows no object as a text");
  // One wrong field at a time, as a reviewer served them.
  for (const [type, field, value] of [["run.started", "label", {}], ["run.started", "resumedFrom", { id: 1 }], ["llm.turn", "model", { m: 1 }], ["tool.call", "name", { n: 1 }]] as const) {
    const one = applyEvents(emptyTrace("r1"), done.map((e) => (e.type === type ? ({ ...e, [field]: value } as unknown as TraceEvent) : e)));
    exercise(one, "ended");
    checks++;
  }

  // A run the server does not know: it is not said to be running.
  const gone = summarise(emptyTrace("nope"), buildTree(emptyTrace("nope")), undefined, T0, true);
  same([gone.status, gone.live, gone.tone], ["Not found", false, "cut"], "a run with no trace and no record is not found — not running");
  const known = summarise(emptyTrace("old"), buildTree(emptyTrace("old")), { id: "old", status: "done" }, T0, true);
  same([known.status, known.live, known.tone], ["Done", false, "ok"], "… and one the server has a record of is what its record says");
  same(summarise(emptyTrace("new"), buildTree(emptyTrace("new")), undefined, T0).status, "Running", "(a trace that is still awaited is a run in progress)");
  const missing = renderToStaticMarkup(createElement(RunView, { runId: "nope", snapshot: { state: emptyTrace("nope"), connection: "missing" }, selected: null, onSelect: noop, onStop: noop }));
  ok(text(missing).includes("This run has no trace") && text(missing).includes("Not found") && !text(missing).includes("Running") && !text(missing).includes("Elapsed") && !/>Stop</.test(missing), "the page of an unknown run says so in its header too: no Running, no Elapsed, no Stop");
}

console.log(`ui run page: ok — ${checks} checks`);
