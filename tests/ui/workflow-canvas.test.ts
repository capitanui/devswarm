/**
 * The workflow canvas editor, without a browser.
 *
 *   1. the model both views edit (ui/client/src/settings/workflowModel.ts):
 *      a step put at every place of every template, a step removed with its
 *      neighbours and the send-backs rewired, a step moved, undo and redo,
 *      a template loaded, the server's problems sorted to the box or the
 *      connection they are about, the tracker status map following an edit;
 *   2. the layout (workflowGraph.ts): one box per stage along what each
 *      hands on to, the fixed stages apart, a line that wraps at a size that
 *      reads, the "+" of every forward connection, the Automations lane
 *      below with its chains as lines between the boxes themselves, nothing
 *      on top of anything — no box on a box, no connection along another,
 *      no word on another's line — every box within reach of the arrow keys;
 *   3. the markup of the canvas, the panel, the bar and the page: roles and
 *      labels, the "+" and "−", one Tab stop, every field the list has;
 *   4. the style sheet: both widths, reduced motion, and the run graph's
 *      shared sheet loaded before the sheets that build on it.
 *
 * Nothing is drawn: this checks structure and behaviour, not appearance.
 * Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadSources } from "../../engine/agents.ts";
import { DEFAULT_AUTOMATION, DEFAULT_RULES, buildCatalog, type AutomationConfig } from "../../engine/automation.ts";
import { DEFAULT_CONFIG } from "../../engine/config.ts";
import { templateStages, workflowProblems } from "../../engine/lifecycle.ts";
import { installedModules } from "../../engine/modules.ts";
import { AutomationRuntime } from "../../ui/server/automation.ts";
import { automationView } from "../../ui/server/automation-routes.ts";
import { graphKey } from "../../ui/client/src/graph/view.ts";
import { laneGroups, stageMark, type AutomationView } from "../../ui/client/src/settings/automationModel.ts";
import { WorkflowCanvas } from "../../ui/client/src/settings/WorkflowCanvas.tsx";
import type { WorkflowEditorMeta } from "../../ui/client/src/settings/WorkflowEditor.tsx";
import { Dialog, StageIdField } from "../../ui/client/src/settings/bits.tsx";
import { WorkflowPanel, type WorkflowPanelProps } from "../../ui/client/src/settings/WorkflowPanel.tsx";
import { CANVAS_MIN_WIDTH, WorkflowBar, WorkflowCanvasView, initialViewMode } from "../../ui/client/src/settings/WorkflowStudio.tsx";
import { LANE_W, READABLE_SCALE, WF_NODE_W, buildWorkflowGraph, edgeWords, fitWrap, keepSelection, readSelection, wrapFor, type WfGraph } from "../../ui/client/src/settings/workflowGraph.ts";
import {
  INSERT_KINDS,
  canRedo,
  canUndo,
  earlierSlot,
  followStatusMap,
  fromTemplate,
  historyOf,
  insertStage,
  laterSlot,
  leads,
  moveStageTo,
  problemsAt,
  problemsOf,
  record,
  redo,
  removable,
  removalImpact,
  removeStageById,
  renameProblem,
  renameStage,
  retarget,
  shiftStage,
  templateOf,
  undo,
  type FlowSlot,
  type StageDraft,
  type TemplateInfo,
} from "../../ui/client/src/settings/workflowModel.ts";
import { createElement, renderToStaticMarkup } from "../../ui/client/src/shell/testing.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(path.dirname(HERE));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ui-workflow-canvas-test-"));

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
const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const count = (html: string, re: RegExp): number => (html.match(re) ?? []).length;

const TEMPLATE_IDS = ["minimal", "standard", "full"] as const;
const templates: TemplateInfo[] = TEMPLATE_IDS.map((id) => ({ id, title: id[0].toUpperCase() + id.slice(1), description: "", stages: templateStages(id) as StageDraft[] }));
const stagesOf = (id: string): StageDraft[] => fromTemplate(templates.find((t) => t.id === id)!);
const byId = (stages: readonly StageDraft[], id: string): StageDraft => stages.find((s) => s.id === id)!;
/** The way through: from the first stage along what each hands on to. */
function way(stages: readonly StageDraft[]): string[] {
  const out: string[] = [];
  for (let cur: StageDraft | undefined = stages[0]; cur && !out.includes(cur.id); cur = leads(cur) && cur.next ? stages.find((s) => s.id === cur!.next) : undefined) out.push(cur.id);
  return out;
}
const errorsOf = (stages: readonly StageDraft[]): string[] => workflowProblems({ stages });

// ---------------------------------------------------------------------------
// 1. The model
// ---------------------------------------------------------------------------
{
  // ---- a step at every place of every template, of every kind
  for (const t of TEMPLATE_IDS) {
    const base = stagesOf(t);
    same(errorsOf(base), [], `${t}: the template is a definition the server accepts`);
    const flow = way(base);
    const slots: FlowSlot[] = [{ from: null, to: flow[0] }, ...flow.map((id) => ({ from: id, to: byId(base, id).next ?? null }))];
    for (const at of slots) {
      for (const kind of INSERT_KINDS) {
        const r = insertStage(base, at, kind);
        const what = `${t}: a ${kind} step put ${at.from ? `after ${at.from}` : `before ${at.to}`}`;
        same(r.stages.length, base.length + 1, `${what} is one stage more`);
        same(new Set(r.stages.map((s) => s.id)).size, r.stages.length, `${what} has an id no other stage has`);
        const made = byId(r.stages, r.id);
        if (kind === "question") {
          same([way(r.stages), made.next, made.back], [flow, undefined, undefined], `${what} is beside the flow: no connection changes`);
          same(r.stages.indexOf(made), at.from ? base.findIndex((s) => s.id === at.from) + 1 : 1, `${what} is listed there (never first: that is where work enters)`);
          continue;
        }
        const expected = at.from ? [...flow.slice(0, flow.indexOf(at.from) + 1), r.id, ...flow.slice(flow.indexOf(at.from) + 1)] : [r.id, ...flow];
        same(way(r.stages), expected, `${what} is on the way there: the stage before hands on to it, it hands on to the stage after`);
        same(made.next, at.to ?? "done", `${what} hands on to what was next`);
        same([made.kind, made.agent, made.until, made.back], kind === "agent" ? ["agent", "", undefined, undefined] : kind === "gate" ? ["gate", undefined, undefined, at.from ?? undefined] : ["wait", undefined, "signoff", at.from ?? undefined], `${what}: nothing else is chosen up front (a gate and a sign-off say no to the stage before)`);
        // The first stage is where work enters; a gate or a wait cannot be it, and needs somewhere to say no to.
        if (at.from) same(errorsOf(r.stages), [], `${what} leaves a definition the server accepts`);
        same(base, stagesOf(t), `${what} leaves the list it was given alone`);
      }
    }
    // The end of a branch: a stage that hands on to nothing yet.
    const open = base.map((s) => (s.id === flow[flow.length - 1] ? (({ next: _next, ...rest }) => rest)(s) : s)) as StageDraft[];
    const appended = insertStage(open, { from: flow[flow.length - 1], to: null }, "agent");
    same([byId(appended.stages, flow[flow.length - 1]).next, byId(appended.stages, appended.id).next], [appended.id, "done"], `${t}: a step appended at the end of a branch follows the last stage and ends at Done`);
  }
  const twice = insertStage(insertStage(stagesOf("standard"), { from: "analyzing", to: "awaiting_approval" }, "agent").stages, { from: "analyzing", to: "new_stage" }, "agent");
  same(twice.id, "new_stage_2", "a second new step gets a free id");
  same(insertStage([], { from: null, to: null }, "agent").stages, [{ id: "new_stage", label: "New stage", kind: "agent", agent: "", next: "done" }], "the first step of an empty workflow ends at Done");

  // ---- removing: the neighbours are reconnected, the send-backs retargeted or dropped
  const std = stagesOf("standard");
  const noReview = removeStageById(std, "review");
  same([way(noReview).includes("review"), byId(noReview, "implementing").next, errorsOf(noReview)], [false, "in_review", []], "removing a stage reconnects its predecessor to its successor");
  const impl = removalImpact(std, "implementing", { implementing: ["B-2", "A-1"], review: ["C-3"] });
  same([impl.items, impl.sendBacks.map((s) => s.id), impl.handsOnTo, impl.suggestion], [["B-2", "A-1"], ["review", "in_review"], "review", "awaiting_approval"], "what a removal does besides: the work items in the stage, who sends work back to it, where that could go instead, what the stage before will hand on to");
  const retargeted = removeStageById(std, "implementing", { backTo: "analyzing" });
  same([byId(retargeted, "awaiting_approval").next, byId(retargeted, "review").back, byId(retargeted, "in_review").back], ["review", "analyzing", "analyzing"], "… with a new target, what sent work back to it sends it there");
  const dropped = removeStageById(std, "implementing");
  same([byId(dropped, "review").back, byId(dropped, "in_review").back], [undefined, undefined], "… without one, the send-backs are dropped (the check then says which stage needs one)");
  const gateBack = removalImpact(std, "analyzing");
  same(gateBack.sendBacks.map((s) => [s.id, s.required]), [["awaiting_answers", false], ["awaiting_approval", true]], "a gate's way back is required; a question stage's is not");
  same(removalImpact(std, "review"), { items: [], sendBacks: [], handsOnTo: "in_review" }, "nothing to warn about: no items, no send-backs");
  const first = removeStageById(std, "discovered");
  same([first[0].id, way(first)[0]], ["analyzing", "analyzing"], "removing the first stage makes the next one the first");
  for (const t of TEMPLATE_IDS) for (const s of stagesOf(t)) same(removeStageById(stagesOf(t), s.id).some((x) => x.next === s.id || x.back === s.id), false, `${t}: nothing points at ${s.id} once it is removed`);

  // ---- moving
  const moved = moveStageTo(std, "review", { from: "analyzing", to: "awaiting_approval" });
  same(way(moved), ["discovered", "analyzing", "review", "awaiting_approval", "implementing", "in_review"], "a stage moved to another connection: taken out where it was, put in there");
  same([byId(moved, "review").back, byId(moved, "implementing").next], ["implementing", "in_review"], "… what it sends back to stays; what handed on to it hands on past it");
  same(moveStageTo(std, "review", { from: "implementing", to: "review" }), std, "dropped on one of its own connections: nothing changes");
  same(moveStageTo(std, "review", { from: "review", to: "in_review" }), std, "… either of them");
  same(way(moveStageTo(std, "implementing", { from: null, to: "discovered" })), ["implementing", "discovered", "analyzing", "awaiting_approval", "review", "in_review"], "a stage moved before the first stage becomes the first");
  for (const t of TEMPLATE_IDS) {
    const base = stagesOf(t);
    const flow = way(base);
    flow.forEach((id, i) => {
      const later = shiftStage(base, id, 1);
      const earlier = shiftStage(base, id, -1);
      const swap = (a: number, b: number) => flow.map((x, j) => (j === a ? flow[b] : j === b ? flow[a] : x));
      same(way(later), i < flow.length - 1 ? swap(i, i + 1) : flow, `${t}: Move Later on ${id} swaps it with the stage after (the last one stays)`);
      same(way(earlier), i > 0 ? swap(i, i - 1) : flow, `${t}: Move Earlier on ${id} swaps it with the stage before (the first one stays)`);
      same([!!laterSlot(base, id), !!earlierSlot(base, id)], [i < flow.length - 1, i > 0], `${t}: … and the panel knows which of the two ${id} has`);
      if (i < flow.length - 1) same(way(shiftStage(later, id, -1)), flow, `${t}: … later then earlier is where ${id} was`);
    });
  }
  const q = shiftStage(std, "awaiting_answers", 1);
  same([q.map((s) => s.id).indexOf("awaiting_answers"), way(q)], [std.map((s) => s.id).indexOf("awaiting_answers") + 1, way(std)], "a question stage only changes its place in the list");

  // ---- connections
  same(byId(retarget(std, "review", "back", "analyzing"), "review").back, "analyzing", "a connection pointed at another stage");
  same("back" in byId(retarget(std, "review", "back", undefined), "review"), false, "… or taken away");
  same([removable(byId(std, "review"), "back"), removable(byId(std, "awaiting_approval"), "back"), removable(byId(std, "review"), "next"), removable(byId(std, "implementing"), "back")], [true, false, false, false], "only a way back that is optional and set can be removed");

  // ---- an id is given as a whole
  const fixedIds = ["done", "canceled", "failed", "blocked", "backlog"];
  const at = std.findIndex((s) => s.id === "implementing");
  same(
    [renameProblem(std, at, "review_prep", fixedIds), renameProblem(std, at, "implementing", fixedIds), !!renameProblem(std, at, "review", fixedIds), !!renameProblem(std, at, "", fixedIds), !!renameProblem(std, at, "done", fixedIds)],
    [null, null, true, true, true],
    "an id can be given when it is the stage's own or nobody's; not another stage's, not none, not a fixed stage's",
  );
  // What the field would do if it renamed with every letter: on the way to review_prep the text reads "review".
  const typed1 = "review_prep".split("").reduce((acc, _ch, i) => renameStage(acc, at, "review_prep".slice(0, i + 1)), std);
  ok(byId(typed1, "awaiting_approval").next !== "review_prep" && "review_prep".split("").some((_c, i) => !!renameProblem(std, at, "review_prep".slice(0, i + 1), fixedIds)), "letter by letter the connections would be lost on the way (the text passes through another stage's id) — which is why an id on the way is refused");
  const whole = renameStage(std, at, "review_prep");
  same(
    [byId(whole, "awaiting_approval").next, byId(whole, "review").back, byId(whole, "in_review").back, byId(whole, "review_prep").next, byId(whole, "review").next, errorsOf(whole)],
    ["review_prep", "review_prep", "review_prep", "review", "in_review", []],
    "given as a whole, every connection follows the renamed stage and no other stage's is touched",
  );

  // ---- undo and redo
  let h = historyOf(std);
  same([canUndo(h), canRedo(h)], [false, false], "a session starts with nothing to undo");
  const a = insertStage(std, { from: "analyzing", to: "awaiting_approval" }, "agent").stages;
  const b = removeStageById(a, "review");
  h = record(record(h, a), b);
  same([h.past.length, h.present === b, canUndo(h), canRedo(h)], [2, true, true, false], "each edit is a step");
  same(record(h, structuredClone(b)), h, "an edit that changes nothing is not a step");
  h = undo(h);
  same([h.present, canRedo(h)], [a, true], "undo goes back one edit");
  h = undo(undo(h));
  same([h.present, canUndo(h)], [std, false], "… down to where the session began, and no further");
  h = redo(redo(redo(h)));
  same([h.present, canRedo(h)], [b, false], "redo does them again, and no further");
  h = record(undo(h), std);
  same([canRedo(h), h.present], [false, std], "an edit after an undo leaves nothing to redo");
  let typed = historyOf(std);
  for (const label of ["S", "Se", "Sec"]) typed = record(typed, std.map((s) => (s.id === "review" ? { ...s, label } : s)), "label:review");
  same([typed.past.length, byId(typed.present, "review").label, byId(undo(typed).present, "review").label], [1, "Sec", "Code review"], "the letters of one field are one step");
  typed = record(typed, std.map((s) => (s.id === "review" ? { ...s, label: "Sec", retries: 2 } : s)), "retries:review");
  same(typed.past.length, 2, "… another field is another step");
  let long = historyOf(0);
  for (let i = 1; i <= 250; i++) long = record(long, i);
  same([long.past.length, long.past[0]], [200, 50], "the history keeps the last 200 steps");

  // ---- templates
  same(TEMPLATE_IDS.map((t) => templateOf(stagesOf(t), templates)), ["minimal", "standard", "full"], "a template loaded is that template");
  same([templateOf(a, templates), templateOf(noReview, templates), templateOf(undo(record(historyOf(std), a)).present, templates)], ["custom", "custom", "standard"], "an edited definition is custom; undone, it is the template again");

  // ---- the server's problems, by box and connection
  const broken = retarget(std, "awaiting_approval", "next", undefined);
  const problems = problemsOf(
    [
      { path: "workflow.stages[3] (awaiting_approval)", message: 'a gate needs "next": where an approval leads' },
      { path: "workflow.stages[5] (review).back", message: "no stage 'nowhere'" },
      { path: "workflow.stages[4] (implementing)", message: "the agent 'ghost' has no definition" },
      { path: "workflow.stages", message: "no path leads to 'done'" },
      { path: "tracker.statusMap.review", message: "not about the workflow" },
      { path: "workflow.stages[3] (awaiting_approval)", message: 'a gate needs "next": where an approval leads' },
    ],
    ["workflow.stages[5] (review): nothing reaches this stage", "workflow.stages: 1 work item is in the stage 'x'", "tracker: something else"],
    broken,
  );
  same(
    problems,
    [
      { severity: "error", message: 'a gate needs "next": where an approval leads', index: 3, stage: "awaiting_approval", edge: "next" },
      { severity: "error", message: "back: no stage 'nowhere'", index: 5, stage: "review", edge: "back" },
      { severity: "error", message: "the agent 'ghost' has no definition", index: 4, stage: "implementing" },
      { severity: "error", message: "no path leads to 'done'" },
      { severity: "warning", message: "nothing reaches this stage", index: 5, stage: "review" },
    ],
    "problems are sorted to the stage — and the connection — they are about; one of the workflow as a whole has neither; what is said twice is listed once; what is not about the workflow is left out",
  );
  same([problemsAt(problems, 5).map((p) => p.severity), problemsAt(problems, 0)], [["error", "warning"], []], "the problems of one box");
  const real = problemsOf(errorsOf(broken).map((line) => ({ path: line.slice(0, line.indexOf(": ")), message: line.slice(line.indexOf(": ") + 2) })), [], broken);
  ok(real.some((p) => p.stage === "awaiting_approval" && p.edge === "next"), `what the engine says about a gate that leads nowhere lands on that gate's connection (${JSON.stringify(real)})`);

  // ---- the tracker status map follows
  const map = { review: "In Review", implementing: { status: "In Progress" } };
  same(followStatusMap(map, std, std.map((s) => (s.id === "review" ? { ...s, id: "checking" } : s))), { checking: "In Review", implementing: { status: "In Progress" } }, "a renamed stage keeps its tracker status");
  same(followStatusMap(map, std, noReview), { implementing: { status: "In Progress" } }, "a removed stage's entry goes with it");
  same([followStatusMap(undefined, std, noReview), followStatusMap(map, std, a)], [undefined, map], "a map that is not set stays unset; an added stage changes nothing");
}

// ---------------------------------------------------------------------------
// 2. The layout
// ---------------------------------------------------------------------------
const FIXED = [
  { id: "done", label: "Done" },
  { id: "canceled", label: "Canceled" },
  { id: "failed", label: "Failed" },
  { id: "blocked", label: "Blocked" },
  { id: "backlog", label: "Backlog" },
];
const cfgAll = structuredClone(DEFAULT_CONFIG) as any;
const agents = loadSources(REPO, cfgAll).agents;
const modules = installedModules();
function viewOf(template: string, modulesOn = false): AutomationView {
  const stages = templateStages(template);
  const catalog = buildCatalog({ agents, stages, modules, moduleOn: () => modulesOn });
  const cfg: AutomationConfig = { ...structuredClone(DEFAULT_AUTOMATION), rules: structuredClone(DEFAULT_RULES), paused: false };
  const stageIds = () => stages.filter((s) => s.kind === "agent").map((s) => s.id);
  const runtime = new AutomationRuntime({ swarmDir: path.join(tmp, `${template}-${modulesOn}`, ".swarm"), automation: () => cfg, catalog: () => catalog, stageIds, log: () => {} });
  for (const s of catalog.startables) runtime.registerStarter(s.id, { start: () => ({ started: true }) });
  return automationView({ root: tmp, runtime, catalog: () => catalog, stageIds, baseUrl: () => "http://127.0.0.1:7999", log: () => {}, moduleTitle: (id) => modules.find((m) => m.id === id)?.title ?? id }) as unknown as AutomationView;
}
const view = viewOf("standard");
const graphOf = (stages: StageDraft[], opts: { wrap?: number; problems?: ReturnType<typeof problemsOf>; items?: Record<string, string[]>; lane?: boolean } = {}): WfGraph =>
  buildWorkflowGraph({ stages, fixed: FIXED, problems: opts.problems ?? [], mark: (st) => stageMark(view, st), lane: opts.lane === false ? [] : laneGroups(view), items: opts.items ?? {}, ...(opts.wrap ? { wrap: opts.wrap } : {}) });
/** A connection's path as straight pieces (a rounded corner as the two pieces through its corner point). */
function pieces(d: string): Array<[number, number, number, number]> {
  const out: Array<[number, number, number, number]> = [];
  const tok = d.replace(/,/g, " ").trim().split(/\s+/);
  let x = 0;
  let y = 0;
  const to = (nx: number, ny: number) => {
    out.push([x, y, nx, ny]);
    x = nx;
    y = ny;
  };
  for (let i = 0; i < tok.length; ) {
    const c = tok[i++];
    const n = () => Number(tok[i++]);
    if (c === "M") (x = n()), (y = n());
    else if (c === "L") to(n(), n());
    else if (c === "H") to(n(), y);
    else if (c === "V") to(x, n());
    else if (c === "Q") {
      const cx = n();
      const cy = n();
      const ex = n();
      const ey = n();
      to(cx, cy);
      to(ex, ey);
    } else if (c === "C") {
      i += 4;
      const ex = n();
      const ey = n();
      x = ex;
      y = ey;
    } else throw new Error(`a path command the test does not read: ${c} in ${d}`);
  }
  return out;
}
/** The connections of which a piece runs along a piece of another: on the same line, for more than a corner's length. */
const along = (g: WfGraph): string[] => {
  const out: string[] = [];
  const all = g.edges.map((e) => ({ id: e.id, from: e.from, parts: pieces(e.path) }));
  for (let i = 0; i < all.length; i++)
    for (let j = i + 1; j < all.length; j++) {
      // Two lines out of one box may share their first stretch: that is one line that branches.
      if (all[i].from === all[j].from) continue;
      for (const [ax, ay, bx, by] of all[i].parts)
        for (const [cx, cy, dx, dy] of all[j].parts) {
          const horizontal = Math.abs(ay - by) < 0.5 && Math.abs(cy - dy) < 0.5 && Math.abs(ay - cy) < 4 && Math.min(Math.max(ax, bx), Math.max(cx, dx)) - Math.max(Math.min(ax, bx), Math.min(cx, dx)) > 10;
          const vertical = Math.abs(ax - bx) < 0.5 && Math.abs(cx - dx) < 0.5 && Math.abs(ax - cx) < 4 && Math.min(Math.max(ay, by), Math.max(cy, dy)) - Math.max(Math.min(ay, by), Math.min(cy, dy)) > 10;
          if (horizontal || vertical) out.push(`${all[i].id} ∥ ${all[j].id}`);
        }
    }
  return [...new Set(out)];
};
/** The words of connections that sit on one another, or on the + of a connection. */
const wordsOnTop = (g: WfGraph): string[] => {
  const out: string[] = [];
  const words = g.edges.filter((e) => e.label);
  for (let i = 0; i < words.length; i++) {
    for (let j = i + 1; j < words.length; j++) if (Math.abs(words[i].mid.x - words[j].mid.x) < 48 && Math.abs(words[i].mid.y - words[j].mid.y) < 16) out.push(`${words[i].id} × ${words[j].id}`);
    for (const h of g.handles) if (Math.abs(words[i].mid.x - h.x) < 36 && Math.abs(words[i].mid.y - h.y) < 20) out.push(`${words[i].id} × ${h.id}`);
  }
  return out;
};
/** The connections that run through a box that is not one of their ends. */
const through = (g: WfGraph): string[] => {
  const out: string[] = [];
  for (const e of g.edges)
    for (const [ax, ay, bx, by] of pieces(e.path))
      for (const n of g.nodes) {
        if (n.id === e.from || n.id === e.to) continue;
        if (Math.max(ax, bx) > n.x + 2 && Math.min(ax, bx) < n.x + n.w - 2 && Math.max(ay, by) > n.y + 2 && Math.min(ay, by) < n.y + n.h - 2) out.push(`${e.id} through ${n.id}`);
      }
  return [...new Set(out)];
};
const overlap = (g: WfGraph): string[] => {
  const out: string[] = [];
  const boxes = [...g.nodes, ...g.refs];
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) if (boxes[i].x < boxes[j].x + boxes[j].w && boxes[j].x < boxes[i].x + boxes[i].w && boxes[i].y < boxes[j].y + boxes[j].h && boxes[j].y < boxes[i].y + boxes[i].h) out.push(`${boxes[i].id} × ${boxes[j].id}`);
  return out;
};
{
  const std = stagesOf("standard");
  const g = graphOf(std);
  const node = (id: string) => g.nodes.find((n) => n.id === id)!;
  same(g.nodes.filter((n) => n.kind === "stage").map((n) => n.id), std.map((s) => `stage:${s.id}`), "one box per stage");
  same(g.nodes.filter((n) => n.kind === "end").map((n) => n.id), FIXED.map((f) => `end:${f.id}`), "… and one per fixed stage");
  const flow = way(std);
  ok(flow.every((id, i) => i === 0 || (node(`stage:${id}`).x > node(`stage:${flow[i - 1]}`).x && node(`stage:${id}`).y === node(`stage:${flow[0]}`).y)), "the lifecycle reads left to right along what each stage hands on to");
  ok(node("end:done").x > node(`stage:${flow[flow.length - 1]}`).x && node("end:done").y === node(`stage:${flow[0]}`).y, "Done ends it");
  same([node("stage:awaiting_answers").x === node("stage:analyzing").x, node("stage:awaiting_answers").y > node("stage:analyzing").y], [true, true], "a question stage sits under the stage its answers go back to");
  const aside = FIXED.filter((f) => f.id !== "done").map((f) => node(`end:${f.id}`));
  ok(aside.every((n) => n.compact && n.y > node("stage:awaiting_answers").y + node("stage:awaiting_answers").h) && g.captions.some((c) => c.id === "cap:fixed"), "the other fixed stages stand apart, under their own heading");
  same(g.edges.filter((e) => e.kind === "next").map((e) => `${e.from}>${e.to}`), flow.map((id, i) => `stage:${id}>${i < flow.length - 1 ? `stage:${flow[i + 1]}` : "end:done"}`), "hands on to: one solid connection per stage of the way");
  same(
    g.edges.filter((e) => e.kind !== "next" && e.kind !== "chain" && e.kind !== "drive").map((e) => [e.select, e.kind, e.label]),
    [
      ["edge:awaiting_answers:back", "answer", "answers"],
      ["edge:awaiting_approval:back", "reject", "no"],
      ["edge:review:back", "back", "back"],
      ["edge:in_review:back", "back", "back"],
    ],
    "sends back to: dashed, and a gate's no and a question's answers are kinds of their own",
  );
  same(g.handles.map((h) => [h.id, h.at]), [["h:start", { from: null, to: "discovered" }], ...flow.map((id) => [`h:stage:${id}>next`, { from: id, to: byId(std, id).next }])], "a + before the first stage and on every forward connection, each knowing its place");
  ok(g.handles.every((h) => /^Add a step (before|between) /.test(h.label)), "… each named for where it adds");
  const open = graphOf(retarget(std, "in_review", "next", undefined));
  same(open.handles[open.handles.length - 1], { ...open.handles[open.handles.length - 1], id: "h:stage:in_review>end", at: { from: "in_review", to: null } }, "a branch that ends has a + at its end");
  same(graphOf([], { lane: false }).handles.map((h) => [h.id, h.at, h.label]), [["h:start", { from: null, to: null }, "Add the first step"]], "an empty workflow has one +: the first step");

  // ---- marks
  const marked = graphOf(retarget(std, "awaiting_approval", "next", undefined), {
    problems: [
      { severity: "error", message: "a gate needs next", index: 3, stage: "awaiting_approval", edge: "next" },
      { severity: "error", message: "no stage 'x'", index: 5, stage: "review", edge: "back" },
      { severity: "warning", message: "nothing reaches it", index: 4, stage: "implementing" },
    ],
    items: { review: ["A-1", "B-2"] },
  });
  const mn = (id: string) => marked.nodes.find((n) => n.id === id)!;
  same([mn("stage:awaiting_approval").errors, mn("stage:implementing").warnings, mn("stage:discovered").errors, mn("stage:review").items], [["a gate needs next"], ["nothing reaches it"], [], 2], "a problem is marked on the box it belongs to; a box says how many work items are in it");
  same(marked.edges.filter((e) => e.problem).map((e) => e.select), ["edge:review:back"], "… and on the connection, where it is about one");
  ok(g.nodes.filter((n) => n.kind === "stage" && n.tone === "agent").every((n) => n.badges.some((b) => b.text === "tick")) && node("stage:awaiting_approval").badges.some((b) => b.text === "person"), "each box carries how its agent is started, or who decides there");
  ok(node("stage:review").badges.some((b) => b.text === "skips") && node("stage:in_review").badges.some((b) => b.text === "holds PR"), "… and its policy: skipped when its agent cannot run, holds the item while pull requests are open");

  // ---- the Automations lane, below
  const lane = g.nodes.filter((n) => n.kind === "auto");
  ok(lane.length >= 5 && lane.every((n) => n.y >= g.lifecycleHeight && n.select === `auto:${n.id.slice(5)}`), `the Automations lane is on the same canvas, below the lifecycle (${lane.length} boxes)`);
  ok(g.captions.some((c) => c.text === "Automations") && g.height > g.lifecycleHeight, "… under its heading");
  same(graphOf(std, { lane: false }).nodes.some((n) => n.kind === "auto"), false, "no lane, no lane boxes");

  // ---- wrapping, and nothing on top of anything
  for (const t of TEMPLATE_IDS) {
    for (const wrap of [undefined, 1, 2, 3, 4, 6]) {
      const base = stagesOf(t);
      const gg = graphOf(base, wrap ? { wrap } : {});
      const what = `${t}, ${wrap ?? "one"} to a line`;
      same(overlap(gg), [], `${what}: no box is on top of another`);
      same(along(gg), [], `${what}: no connection runs along another — each has a line of its own`);
      same(wordsOnTop(gg), [], `${what}: no word of a connection sits on another's, or on a +`);
      same(through(gg), [], `${what}: no connection runs through a box`);
      ok(gg.nodes.every((n) => n.x >= 0 && n.y >= 0 && n.x + n.w <= gg.width && n.y + n.h <= gg.height), `${what}: every box is inside the canvas`);
      same(new Set(gg.nodes.map((n) => `${n.col}:${n.row}`)).size, gg.nodes.length, `${what}: every box has a place of its own for the keyboard`);
      const reached = new Set<string>([gg.nodes[0].id]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const id of [...reached]) for (const key of ["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"]) {
          const to = graphKey(gg.nodes, id, key);
          if (to && !reached.has(to)) (reached.add(to), (grew = true));
        }
      }
      same(reached.size, gg.nodes.length, `${what}: the arrow keys reach every box`);
      if (wrap) {
        const fl = way(base);
        const rows = new Set(fl.map((id) => gg.nodes.find((n) => n.id === `stage:${id}`)!.y));
        same([rows.size, gg.wrap], [Math.ceil(fl.length / wrap), wrap], `${what}: the lifecycle goes on in a next line, as text does`);
        ok(Math.max(...fl.map((id) => gg.nodes.find((n) => n.id === `stage:${id}`)!.col)) < wrap, `${what}: no line is longer`);
        same(gg.edges.filter((e) => e.kind === "next").length, fl.length, `${what}: every stage still hands on`);
        same(gg.handles.length, fl.length + 1, `${what}: … with its +`);
      }
    }
  }
  same([wrapFor(undefined), wrapFor(0), wrapFor(289), wrapFor(590), wrapFor(925), wrapFor(1200), wrapFor(99999)], [undefined, undefined, 1, 2, 3, 5, 12], "how many boxes a line holds follows the width of the canvas");
  // The canvas opens at a size that reads: the lines are as long as fit it at no less than READABLE_SCALE.
  for (const w of [289, 590, 925, 1200, 1600]) {
    const gg = graphOf(stagesOf("full"), { wrap: wrapFor(w), lane: false });
    ok(gg.lifecycleWidth * READABLE_SCALE <= w, `a canvas ${w}px wide shows a line of the lifecycle whole at ${READABLE_SCALE} or more (${gg.wrap} to a line, ${gg.lifecycleWidth}px)`);
    ok(wrapFor(w) === 12 || graphOf(stagesOf("full"), { wrap: wrapFor(w)! + 1, lane: false }).lifecycleWidth * READABLE_SCALE > w, `… and no shorter than it has to be`);
  }
  ok(READABLE_SCALE >= 0.85, "the smallest size a canvas opens at keeps a 14px title at 12px or more");
  // Between two lines every connection has a track of its own, and each way back enters its target at a place of its own.
  {
    const full = graphOf(stagesOf("full"), { wrap: 3, lane: false });
    const ways = full.edges.filter((e) => e.to === "stage:implementing" && e.kind !== "next");
    const tracks = ways.filter((e) => ["stage:in_review", "stage:testing", "stage:awaiting_test_signoff"].includes(e.from));
    same([tracks.length, new Set(tracks.map((e) => e.mid.y)).size], [3, 3], "three ways back from the next line to one stage run on three tracks");
    const ends = tracks.map((e) => pieces(e.path).pop()!).map((p) => p[2]);
    ok(new Set(ends).size === 3 && Math.min(...ends.map((x, i) => Math.min(...ends.filter((_y, j) => j !== i).map((y) => Math.abs(x - y))))) >= 24, `… and arrive at three places along it (${ends.join(", ")})`);
    const round = full.edges.find((e) => e.id === "stage:verifying>next")!;
    ok(tracks.every((e) => Math.abs(e.mid.y - Math.max(...pieces(round.path).filter((p) => p[1] === p[3]).map((p) => p[1]))) >= 16), "… none of them the track of the connection that goes round to the next line");
    const plus = full.handles.find((h) => h.edge === round.id)!;
    const last = full.nodes.find((n) => n.id === "stage:verifying")!;
    ok(plus.x > last.x + last.w && plus.x < last.x + last.w + 48 && plus.y === last.y + last.h / 2, "the + of a connection that goes round is next to the box it comes from");
    const skip = graphOf(retarget(stagesOf("full"), "analyzing_metrics", "back", "analyzing"), { wrap: 3, lane: false });
    same([along(skip), through(skip)], [[], []], "a way back that skips a line goes up the margin, beside the boxes");
  }
  // Who a gate waits for follows who decides there.
  {
    const policy = buildWorkflowGraph({ stages: stagesOf("full"), fixed: FIXED, mark: (st) => (st.waits ? { ruleId: `${st.waits}:${st.id}`, badge: "policy", words: "approve when the checks pass", automatic: true, outward: false } : undefined) });
    const person = buildWorkflowGraph({ stages: stagesOf("full"), fixed: FIXED, mark: (st) => (st.waits ? { ruleId: `${st.waits}:${st.id}`, badge: "person", words: "Decided by a person", automatic: false, outward: false } : undefined) });
    const d = (g: WfGraph, id: string) => g.nodes.find((n) => n.id === id)!.detail;
    same(
      [d(policy, "stage:awaiting_approval"), d(policy, "stage:awaiting_test_signoff"), d(policy, "stage:awaiting_answers"), d(person, "stage:awaiting_approval"), d(person, "stage:awaiting_test_signoff")],
      ["A policy approves or rejects", "A policy signs off", "Waits for your answers", "Waits for your approval", "Waits for your sign-off"],
      "a gate and a sign-off a policy decides do not say they wait for you",
    );
  }
  // The Automations lane with the modules on: chains that go on in another row are lines between the boxes themselves.
  {
    const on = viewOf("standard", true);
    const groups = laneGroups(on);
    const crossing = groups.flatMap((gr) => gr.rows.flatMap((r) => [...(r.fromId ? [[`auto:${r.fromId}`, `auto:${r.nodes[0].id}`]] : []), ...(r.toId ? [[`auto:${r.nodes[r.nodes.length - 1].id}`, `auto:${r.toId}`]] : [])]));
    ok(crossing.length >= 1 && groups.length >= 3, `the lane has chains that go on in another row (${crossing.length}) and several modules (${groups.length})`);
    for (const wrap of [1, 3, 6]) {
      const gg = buildWorkflowGraph({ stages: stagesOf("standard"), fixed: FIXED, mark: (st) => stageMark(on, st), lane: groups, wrap });
      same(gg.refs, [], `lane, ${wrap} to a line: nothing is a stub that stands for a box drawn elsewhere`);
      ok(crossing.every(([a, b]) => gg.edges.some((e) => e.kind === "chain" && e.from === a && e.to === b)), `lane, ${wrap} to a line: every such chain is a line from the box itself to the box itself`);
      ok(gg.edges.filter((e) => e.kind === "chain").every((e) => gg.nodes.some((n) => n.id === e.from) && gg.nodes.some((n) => n.id === e.to)), `lane, ${wrap} to a line: … both ends boxes of the canvas`);
      same([overlap(gg), through(gg)], [[], []], `lane, ${wrap} to a line: no box on a box, no line through a box`);
      same(new Set(gg.nodes.map((n) => `${n.col}:${n.row}`)).size, gg.nodes.length, `lane, ${wrap} to a line: every box has a place of its own for the keyboard`);
      const drive = gg.edges.filter((e) => e.kind === "drive");
      same(drive.map((e) => [e.from, e.to]), [["auto:tick", "cap:lifecycle"]], `lane, ${wrap} to a line: the tick is joined to the lifecycle it moves work through`);
      const [, , ex, ey] = pieces(drive[0].path).pop()!;
      ok(ey < gg.nodes.find((n) => n.kind === "stage")!.y && ex <= gg.captions.find((c) => c.id === "cap:lifecycle")!.x, "… its line ends at the lifecycle's heading");
    }
    const lane = graphOf(stagesOf("standard")).nodes.filter((n) => n.kind === "auto");
    ok(lane.every((n) => n.w === LANE_W && LANE_W > WF_NODE_W), "a box of the lane is wider than a stage's: its title and what starts it are sentences");
    const long = lane.filter((n) => n.title.length > 30 || (n.detail ?? "").length > 40);
    ok(long.length > 0 && long.every((n) => (n.titleLines === 2 || n.detailLines === 2) && n.h > lane.find((x) => !x.titleLines && !x.detailLines)!.h), "a title or a trigger too long for one line is given two, and the box the height for it");
    ok(lane.every((n) => n.title.length <= 60 && (n.detail ?? "").length <= 84), `… which holds every title and trigger of the catalog (longest: ${Math.max(...lane.map((n) => n.title.length))} and ${Math.max(...lane.map((n) => (n.detail ?? "").length))} letters)`);
    const quiet = buildWorkflowGraph({ stages: stagesOf("standard"), fixed: FIXED, lane: [{ id: "core", title: "Lifecycle", rows: [{ nodes: [{ id: "tick", kind: "start", title: "Lifecycle tick", kicker: "job", badge: "off", words: "Switched off", quiet: true, outward: false, paused: false }] }] }] });
    ok(quiet.edges.find((e) => e.kind === "drive")?.quiet === true && /switched off/.test(quiet.captions.find((c) => c.id === "cap:driven")!.text), "a tick that is switched off is still joined to the lifecycle, and said to be off");
  }
  // Fit lays the lifecycle out to show all of the canvas largest.
  {
    const input = { stages: stagesOf("full"), fixed: FIXED, lane: laneGroups(viewOf("full", true)) };
    const room = { width: 925, height: 630 };
    const scale = (wrap: number) => {
      const gg = buildWorkflowGraph({ ...input, wrap });
      return Math.min(1, (room.width - 32) / gg.width, (room.height - 32) / gg.height);
    };
    const best = fitWrap(input, room);
    ok([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].every((w) => scale(best) >= scale(w) - 1e-9) && scale(best) > scale(wrapFor(room.width)!), `Fit chooses the line length that shows everything largest (${best} to a line at ${scale(best).toFixed(2)}, against ${scale(wrapFor(room.width)!).toFixed(2)} for the reading layout)`);
  }
  // An edit that leaves stages off the way: they are still drawn, once.
  const loose = graphOf(retarget(std, "analyzing", "next", "implementing"));
  same([loose.nodes.filter((n) => n.kind === "stage").length, overlap(loose)], [std.length, []], "a stage nothing hands on to any more is still on the canvas");
  const twins = graphOf(std.map((s) => (s.id === "review" ? { ...s, id: "implementing" } : s)));
  same(new Set(twins.nodes.map((n) => n.id)).size, twins.nodes.length, "two stages with one id (an id being typed) are two boxes");

  // ---- selections and words
  same([readSelection("stage:review"), readSelection("edge:review:back"), readSelection("end:done"), readSelection("auto:pr-sync"), readSelection(null), readSelection("nonsense")], [{ kind: "stage", id: "review" }, { kind: "edge", id: "review", field: "back" }, { kind: "end", id: "done" }, { kind: "auto", id: "pr-sync" }, null, null], "what is selected is a stage, a connection, a fixed stage or an automation");
  same([keepSelection("stage:review", g), keepSelection("stage:gone", g), keepSelection("edge:review:back", g), keepSelection("edge:implementing:back", g), keepSelection(null, g)], ["stage:review", null, "edge:review:back", null, null], "a selection lasts while what it names is on the canvas");
  same(
    [edgeWords(byId(std, "implementing"), "next", "Code review"), edgeWords(byId(std, "awaiting_approval"), "next", "Implementing"), edgeWords(byId(std, "awaiting_approval"), "back", "Analyzing"), edgeWords(byId(std, "review"), "back", "Implementing"), edgeWords(byId(std, "awaiting_answers"), "back", "Analyzing")],
    [
      "Implementing hands on to Code review",
      "Approved at Awaiting approval, the work item goes to Implementing",
      "Rejected at Awaiting approval, the work item goes back to Analyzing",
      "Code review sends work back to Implementing (a failure, a bug report)",
      "Once the questions of Awaiting answers are answered, the work item goes back to Analyzing",
    ],
    "a connection says what it means, with the names of both ends",
  );
}

// ---------------------------------------------------------------------------
// 3. The markup
// ---------------------------------------------------------------------------
const noop = () => {};
const meta: WorkflowEditorMeta = {
  templates,
  kinds: ["agent", "gate", "question", "wait"],
  waitConditions: ["pr-merged", "signoff"],
  missingPolicies: ["block", "skip"],
  fixedStages: FIXED,
  terminalStages: ["done", "canceled", "failed", "blocked"],
  agents: ["feature-analyst", "feature-implementer", "code-reviewer", "pr-manager", "sec-auditor"],
  stageItems: { review: ["A-1"] },
};
{
  const std = stagesOf("standard");
  const g = graphOf(std);
  const canvas = renderToStaticMarkup(createElement(WorkflowCanvas, { graph: g, selected: "stage:review", onSelect: noop, onInsert: noop, onRemove: noop, onMove: noop, onShift: noop }));
  ok(/class="gc wfc"[^>]*role="group"[^>]*aria-label="Workflow canvas: 7 stages\./.test(canvas), "canvas: a labelled group that says how many stages and how the keyboard works");
  same(count(canvas, /data-node="/g), g.nodes.length, "canvas: every box is drawn");
  same(count(canvas, /class="gn-main[^"]*"[^>]*tabindex="0"/g) + count(canvas, /tabindex="0"[^>]*class="gn-main/g), 1, "canvas: one Tab stop among the boxes (the arrow keys walk the rest)");
  ok(/data-node="stage:review"[^>]*>\s*<button[^>]*aria-pressed="true"/.test(canvas) || /aria-pressed="true"[^>]*aria-label="[^"]*Code review/.test(canvas), "canvas: the selected box says so");
  same(count(canvas, /class="wfc-plus[^"]*"/g), g.handles.length, "canvas: a + per forward connection and one before the first stage");
  ok(g.handles.every((h) => canvas.includes(`aria-label="${h.label}"`)) && count(canvas, /aria-haspopup="menu"/g) === g.handles.length, "canvas: each + is a button named for its place, that opens a menu");
  same(count(canvas, /class="wfn-remove"/g), std.length, "canvas: a − on every stage box, none on a fixed stage or an automation");
  ok(std.every((s) => canvas.includes(`aria-label="Remove ${s.label}"`)), "canvas: … named for its stage");
  same(count(canvas, /class="wfc-edge-label /g), 4, "canvas: each way back has its word, a button that selects it");
  same([count(canvas, /class="ge wfe wfe-next/g), count(canvas, /class="ge wfe wfe-back/g), count(canvas, /class="ge wfe wfe-reject/g), count(canvas, /class="ge wfe wfe-answer/g)], [6, 2, 1, 1], "canvas: hands on to, sends back to, a gate's no and a question's answers are drawn apart");
  ok(/class="gc-tools"/.test(canvas) && /aria-label="Zoom in"/.test(canvas) && /aria-label="Fit the graph to the view"/.test(canvas), "canvas: the run graph's zoom bar");
  ok(/<button[^>]*>\s*Lifecycle\s*<\/button>/.test(canvas) && /<button[^>]*>\s*Automations\s*<\/button>/.test(canvas), "canvas: … with the two parts of the canvas to go to, at the size that reads");
  ok(/class="gn-top">(?:(?!gn-title).)*class="wfn-badges"><span class="gn-badge wfn-badge-auto"[^>]*>tick</.test(canvas) && /class="gn-sub">(?:(?!<\/button>).)*class="gn-badge wfn-badge-plain"[^>]*>skips</.test(canvas), "canvas: how a box is started stands beside what it is; its policy beside its agent");
  ok(/class="ge wfe wfe-drive/.test(canvas) && /id="wfa-drive"/.test(canvas), "canvas: the line from the tick to the lifecycle is drawn in its own way");
  ok(!/class="wfc-menu"/.test(canvas), "canvas: no menu until a + is pressed");
  ok(/Lifecycle/.test(text(canvas)) && /Automations/.test(text(canvas)) && /In every workflow/.test(text(canvas)), "canvas: the lifecycle, the fixed stages and the Automations lane have their headings");
  const errCanvas = renderToStaticMarkup(createElement(WorkflowCanvas, { graph: graphOf(std, { problems: [{ severity: "error", message: "no stage 'x'", index: 5, stage: "review", edge: "back" }] }), selected: null, onSelect: noop, onInsert: noop, onRemove: noop, onMove: noop, onShift: noop }));
  ok(/data-node="stage:review"/.test(errCanvas) && /class="gn wfn[^"]*is-error/.test(errCanvas) && /wfe-back[^"]*is-error/.test(errCanvas), "canvas: a problem is marked on its box and its connection");
  ok(/aria-label="[^"]*Code review[^"]*1 problem/.test(errCanvas), "canvas: … and said in the box's name");
  const off = renderToStaticMarkup(createElement(WorkflowCanvas, { graph: g, selected: null, onSelect: noop, onInsert: noop, onRemove: noop, onMove: noop, onShift: noop, disabled: true }));
  same(count(off, /class="wfc-plus[^"]*"[^>]*disabled=""/g) + count(off, /disabled=""[^>]*class="wfc-plus/g), g.handles.length, "canvas: nothing is added while the definition is being saved");

  // ---- the panel
  const automation = { view, error: null, reload: noop };
  const panelProps = (selection: string | null, over: Partial<WorkflowPanelProps> = {}): WorkflowPanelProps => ({
    selection,
    stages: std,
    meta,
    problems: [],
    saved: std,
    automation,
    statusMap: { review: "In Review" },
    mappable: [...std.map((s) => s.id), "done", "canceled"],
    items: { review: ["A-1"] },
    agentName: (id) => id,
    onStages: noop,
    onStatus: noop,
    onSelect: noop,
    onInsert: noop,
    onRemove: noop,
    onShift: noop,
    onClose: noop,
    onToast: noop,
    ...over,
  });
  const panel = (selection: string | null, over: Partial<WorkflowPanelProps> = {}) => renderToStaticMarkup(createElement(WorkflowPanel, panelProps(selection, over)));
  const review = panel("stage:review");
  ok(/<aside class="wfp is-open"[^>]*data-selection="stage:review"/.test(review), "panel: open for the selected box");
  for (const label of ["Name of stage 6", "Id of stage 6", "Kind of Code review", "Agent for Code review", "Hands On To — Code review", "Sends Work Back To — Code review", "When the agent of Code review cannot run", "How many times Code review may send work back", "Cost cap of a run in Code review", "Tracker status for Code review", "Tracker transition for Code review"]) ok(review.includes(`aria-label="${label}"`), `panel: a stage has "${label}"`);
  ok(/Resume an interrupted run/.test(text(review)) && /test rounds/i.test(text(review)) && /Holds the item while its pull requests are open/.test(text(review)), "panel: … recoverable, test rounds and holding the item while its pull requests are open");
  ok(/value="In Review"/.test(review), "panel: the tracker status is the one of the status map");
  ok(meta.agents!.every((id) => review.includes(`<option value="${id}"`)), "panel: the agent is chosen from the agents that exist");
  ok(/tracker status map and automation rules know the stage by/.test(text(review)) && /connections of other stages and its tracker status follow/.test(text(review)) && /when you leave the field, or with Enter/.test(text(review)), "panel: the id says what changing it does, and when it is changed");
  const idField = renderToStaticMarkup(createElement(StageIdField, { value: "review", label: "Id of stage 6", problem: () => null, onCommit: noop }));
  ok(/<input[^>]*aria-label="Id of stage 6"[^>]*value="review"/.test(idField) && !/role="alert"/.test(idField), "the id field holds the stage's id, and says nothing while it is that");
  const dialog = renderToStaticMarkup(createElement(Dialog, { title: "Remove Code review?", onClose: noop, actions: createElement("button", { type: "button" }, "Keep The Stage"), children: "…" }));
  ok(/role="dialog"[^>]*aria-modal="true"[^>]*aria-label="Remove Code review\?"[^>]*tabindex="-1"/.test(dialog) || /role="dialog"[\s\S]*tabindex="-1"/.test(dialog.slice(0, dialog.indexOf(">", dialog.indexOf('role="dialog"')) + 1)), "a dialog can take the focus itself (it takes the keyboard when it opens: tests/ui in a browser)");
  ok(/Move Earlier/.test(review) && /Move Later/.test(review) && /Add A Step After/.test(review) && />\s*Remove\s*</.test(review), "panel: move, add after and remove are there too");
  ok(/1 work item is in this stage/.test(text(review)), "panel: the work items in the stage are named");
  ok(/class="au-inline"[^>]*data-rule="stage:review"/.test(review) && /aria-label="Trigger kind"/.test(review), "panel: how the stage's agent is started is set here");
  const gate = panel("stage:awaiting_approval");
  ok(gate.includes('aria-label="Approved → Goes To — Awaiting approval"') && gate.includes('aria-label="Rejected → Back To — Awaiting approval"') && !gate.includes('aria-label="Agent for'), "panel: a gate has where yes and no lead, and no agent");
  ok(/data-rule="gate:awaiting_approval"/.test(gate) && count(gate, /type="radio"/g) >= 2, "panel: … and who decides there");
  const unsaved = panel("stage:approval", { stages: insertStage(std, { from: "implementing", to: "review" }, "gate").stages });
  ok(!/class="au-inline"/.test(unsaved) && /Save the workflow first/.test(text(unsaved)), "panel: a stage that is not stored yet says its automation is set once it is");
  const first = panel("stage:discovered");
  ok(/<button[^>]*disabled=""[^>]*>\s*Move Earlier/.test(first) && !/<button[^>]*disabled=""[^>]*>\s*Move Later/.test(first), "panel: the first stage cannot move earlier");
  const withProblem = panel("stage:review", { problems: [{ severity: "error", message: "no stage 'x'", index: 5, stage: "review", edge: "back" }] });
  ok(/no stage &#x27;x&#x27;|no stage 'x'/.test(withProblem), "panel: the problems of the box are listed in it");
  const edge = panel("edge:review:back");
  ok(/Code review sends work back to Implementing/.test(text(edge)) && /<select/.test(edge) && />\s*Remove[^<]*</.test(edge), "panel: a connection says what it means, can be pointed elsewhere and — a way back that is optional — removed");
  const need = panel("edge:awaiting_approval:back");
  ok(/Rejected at Awaiting approval/.test(text(need)) && !/<button[^>]*>\s*Remove This Connection/.test(need), "panel: a gate's way back cannot be removed");
  const fwd = panel("edge:implementing:next");
  ok(/Implementing hands on to Code review/.test(text(fwd)) && /Add A Step Here/i.test(text(fwd)), "panel: a forward connection offers a step there");
  const end = panel("end:done");
  ok(/data-selection="end:done"/.test(end) && /aria-label="Name of done"/.test(end) && /Tracker status for/.test(end), "panel: a fixed stage has its name and tracker status");
  const auto = panel(`auto:${g.nodes.find((n) => n.kind === "auto")!.id.slice(5)}`);
  ok(/class="au-inline"/.test(auto) && /aria-label="Trigger kind"/.test(auto) && /In Words/i.test(text(auto)), "panel: an automation box has its trigger, its guards, and the rule in words");
  const blank = panel(null);
  ok(/<aside class="wfp"[^>]*data-selection=""[^>]*hidden=""/.test(blank) && text(blank).trim() === "", "panel: with nothing selected it is in the page, empty and out of sight — it lies over the canvas when it opens, so nothing moves");

  // ---- the bar
  const bar = (over: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(WorkflowBar, { mode: "canvas", onMode: noop, template: "standard", templates, onTemplate: noop, canUndo: false, canRedo: false, onUndo: noop, onRedo: noop, checking: false, errors: 0, dirty: false, ...over } as any));
  const b0 = bar();
  ok(/aria-label="View of the definition"/.test(b0) && /aria-pressed="true"[^>]*>\s*Canvas/.test(b0) && /aria-pressed="false"[^>]*>\s*List/.test(b0), "bar: Canvas and List, the one in use pressed");
  same([...b0.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]), ["minimal", "standard", "full", "custom"], "bar: the three templates, and custom");
  ok(/<option value="custom" disabled=""/.test(b0), "bar: custom is not something to choose: it is what an edited definition shows as");
  ok(/<option value="standard"[^>]*selected=""/.test(b0) && !/Unsaved changes/.test(b0), "bar: the template the definition is");
  ok(/<button[^>]*disabled=""[^>]*>\s*Undo/.test(b0) && /<button[^>]*disabled=""[^>]*>\s*Redo/.test(b0) && /Valid/.test(b0), "bar: nothing to undo yet; the definition is valid");
  const b1 = bar({ template: "custom", canUndo: true, errors: 2, dirty: true, mode: "list" });
  ok(/<option value="custom"[^>]*selected=""[^>]*>\s*Custom/.test(b1) && !/<button[^>]*disabled=""[^>]*>\s*Undo/.test(b1) && /2 problems/.test(b1) && /Unsaved changes/.test(b1) && /aria-pressed="true"[^>]*>\s*List/.test(b1), "bar: a custom definition shows as custom, with its problems and that it is unsaved");
  ok(/Checking/.test(bar({ checking: true })), "bar: says when the check is running");

  // ---- the page
  const page = (problems: ReturnType<typeof problemsOf>) => renderToStaticMarkup(createElement(WorkflowCanvasView, { stages: std, meta, problems, checking: false, saved: std, automation, statusMap: {}, mappable: [], agentName: (id: string) => id, onStages: noop, onStatus: noop, onToast: noop }));
  const clean = page([]);
  ok(/class="wfs-problems"[^>]*role="region"[^>]*aria-label="Problems of the definition"/.test(clean) && /No problems: the definition can be saved/.test(clean), "page: the problems strip says there are none");
  ok(clean.indexOf('class="gc wfc"') > 0 && clean.indexOf('class="gc wfc"') < clean.indexOf('class="wfp"'), "page: the canvas, then the panel that opens over its side");
  ok(/class="wfs-legend"/.test(clean) && /hands on to/.test(text(clean)) && /sends back to/.test(text(clean)) && /the tick moves work/.test(text(clean)) && /Delete/.test(text(clean)), "page: what the lines mean and what the keys do is said under the canvas, whatever is selected");
  const bad = page([
    { severity: "error", message: 'a gate needs "next"', index: 3, stage: "awaiting_approval", edge: "next" },
    { severity: "error", message: "no path leads to 'done'" },
    { severity: "warning", message: "nothing reaches it", index: 5, stage: "review" },
  ]);
  ok(/class="wfs-problems has-errors"/.test(bad) && /2 problems — fix them to save/.test(text(bad)), "page: the strip counts what keeps the definition from being saved");
  ok(/<button type="button" class="wfs-problem"><span class="wfs-problem-where">Awaiting approval<\/span>/.test(bad) && /class="wfs-problem wfs-problem-general"><span class="wfs-problem-where">Workflow<\/span>/.test(bad), "page: a problem of a stage is a button that goes to its box; one of the workflow as a whole is not");
  ok(/nothing reaches it/.test(bad), "page: warnings are listed too");

  // ---- which view
  same([initialViewMode(1440, null), initialViewMode(390, null), initialViewMode(CANVAS_MIN_WIDTH, null), initialViewMode(CANVAS_MIN_WIDTH - 1, null), initialViewMode(undefined, null)], ["canvas", "list", "canvas", "list", "canvas"], "the list is the view below a narrow width");
  same([initialViewMode(390, "canvas"), initialViewMode(1440, "list"), initialViewMode(390, "nonsense")], ["canvas", "list", "list"], "… unless one was chosen in this browser");
}

// ---------------------------------------------------------------------------
// 4. The style sheets
// ---------------------------------------------------------------------------
{
  const src = path.join(REPO, "ui", "client", "src");
  const css = fs.readFileSync(path.join(src, "settings", "workflowCanvas.css"), "utf8");
  const shared = fs.readFileSync(path.join(src, "graph", "graph.css"), "utf8");
  const run = fs.readFileSync(path.join(src, "run", "run.css"), "utf8");
  const main = fs.readFileSync(path.join(src, "main.tsx"), "utf8");
  ok(/@media \(prefers-reduced-motion: reduce\)/.test(css) && /@media \(prefers-reduced-motion: reduce\)/.test(shared), "style: both sheets honour reduced motion");
  ok(/@media \(max-width: 900px\)[\s\S]*\.wfp\.is-open\s*\{[^}]*position: fixed/.test(css), "style: at narrow widths the panel is a bottom sheet, there only while something is selected");
  const sheet = /@media \(max-width: 900px\)[\s\S]*?\.wfp\.is-open\s*\{[^}]*max-height: (\d+)vh/.exec(css);
  ok(sheet && Number(sheet[1]) <= 45, `style: … and less than half the window high, so that the selected box shows over it (${sheet?.[1]}vh)`);
  ok(/(^|\n)\.wfp\s*\{[^}]*position: absolute/.test(css) && /\.wfs-body\s*\{[^}]*position: relative/.test(css) && /\.wfp\[hidden\]\s*\{[^}]*display: none/.test(css), "style: the panel lies over the canvas (which keeps its whole width) and takes no room when nothing is selected");
  ok(/\.wfc-menu\s*\{[^}]*position: fixed/.test(css), "style: the menu of a + is placed in the window, not in the canvas (which may reach below the fold)");
  ok(/\.wfn-two\s*\{[^}]*line-clamp: 2/.test(css), "style: a box of the lane can set its title and its trigger in two lines");
  ok(/:focus-visible/.test(css), "style: the focus is visible");
  for (const cls of [".gc", ".gc-tools", ".gc-layer", ".gn", ".gn-main", ".ge"]) ok(new RegExp(`(^|\\n)${cls.replace(".", "\\.")}\\s*[{,]`).test(shared) && !new RegExp(`(^|\\n)${cls.replace(".", "\\.")}\\s*\\{`).test(run), `style: ${cls} is in the shared sheet, not the run page's`);
  const at = (name: string) => main.indexOf(`import "./${name}";`);
  ok(at("graph/graph.css") > 0 && at("graph/graph.css") < at("run/run.css") && at("graph/graph.css") < at("settings/workflowCanvas.css"), "style: the shared sheet is loaded before the sheets that build on it");
  // The run page and the editor share one view, one hook, one zoom bar.
  const runCanvas = fs.readFileSync(path.join(src, "run", "GraphCanvas.tsx"), "utf8");
  const editor = fs.readFileSync(path.join(src, "settings", "WorkflowCanvas.tsx"), "utf8");
  for (const piece of ["useCanvasView", "CanvasTools"]) ok(runCanvas.includes(piece) && editor.includes(piece), `the run graph and the editor both use ${piece}`);
  ok(/from "\.\.\/graph\/view"/.test(editor) && /from "\.\.\/graph\/view"/.test(fs.readFileSync(path.join(src, "run", "graphLayout.ts"), "utf8")), "… and the same view arithmetic and keyboard walk");
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`ui workflow canvas: ok — ${checks} checks`);
