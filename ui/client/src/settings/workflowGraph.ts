/**
 * The workflow definition as a graph, in the manner of the run graph
 * (run/graphLayout.ts): boxes with a position, connections as SVG paths.
 *
 *   Lifecycle     one box per stage, left to right along what each hands on
 *                 to, from the stage work enters to Done; where the canvas
 *                 is narrower than the way is long at a size that reads, it
 *                 goes on in a next line, as text does (`wrap`). A stage
 *                 that is not on that way (a question stage, a branch) sits
 *                 in the row below, under the stage it belongs to. The fixed
 *                 stages every workflow has stand apart, under the flow.
 *   Connections   "hands on to" is a solid line with a + on it (a stage can
 *                 be put there); "sends back to" is a dashed arc over the
 *                 row; a gate's or a sign-off's "no" and the answers to
 *                 questions are drawn in their own way. Between two lines
 *                 every connection has a track of its own: the one that
 *                 goes round to the next line on top, then one per way back
 *                 to an earlier line — none lies on another, and each word
 *                 sits on its own line, next to the box it comes from.
 *   Automations   below the lifecycle: the agents and jobs that are not
 *                 stages and the decisions that follow them, by module,
 *                 each chain read left to right (automationModel.ts). A
 *                 chain that goes on in another row or another module is a
 *                 line from the box itself, and the tick that moves work
 *                 through the stages is joined to the lifecycle.
 *
 * Pure — the component (WorkflowCanvas.tsx) only draws what this returns,
 * and the keyboard walks the `col` and `row` given here (graph/view.ts).
 */
import { NODE_H, flowPath, type Box } from "../graph/view";
import type { LaneGroup, LaneNode, StageMark } from "./automationModel";
import { leads, sendsBack, type FlowSlot, type Problem, type StageDraft } from "./workflowModel";

export type WfTone = "agent" | "idle" | "gate" | "question" | "wait" | "end" | "job" | "decision";
/** `chain`: one automation is followed by another. `drive`: the tick that moves work through the lifecycle. */
export type WfEdgeKind = "next" | "back" | "reject" | "answer" | "chain" | "drive";

export interface WfBadge {
  text: string;
  tone: "plain" | "auto" | "outward" | "paused" | "warn";
  title?: string;
  /** It says how the box is started or who decides: it stands beside what the box is. The others stand beside the detail. */
  lead?: boolean;
}

export interface WfNode extends Box {
  /** Unique in the graph; what the keyboard walks. */
  id: string;
  /** What selecting the box selects: `stage:<id>`, `end:<id>` or `auto:<target>`. */
  select: string;
  kind: "stage" | "end" | "auto";
  tone: WfTone;
  col: number;
  row: number;
  /** The line above the title: what the box is. */
  kicker: string;
  title: string;
  /** The line below: the agent, what is waited for, what starts it. */
  detail?: string;
  /** The detail is an agent's name (set in the monospace stack). */
  mono?: boolean;
  badges: WfBadge[];
  errors: string[];
  warnings: string[];
  /** A stage: its id and its place in the list. */
  stageId?: string;
  index?: number;
  /** Work items in the stage now. */
  items?: number;
  /** Nothing automatic is in effect (a manual job, a decision left to the person). */
  quiet?: boolean;
  compact?: boolean;
  /** How many lines its title and its detail are given (an automation's can be long): 1 unless said. */
  titleLines?: number;
  detailLines?: number;
}

export interface WfEdge {
  id: string;
  /** What selecting it selects: `edge:<stage id>:<next|back>`; absent for a line of the Automations lane. */
  select?: string;
  from: string;
  to: string;
  kind: WfEdgeKind;
  path: string;
  /** The word on a connection that is not "hands on to". */
  label?: string;
  /** Where its label or its + sits. */
  mid: { x: number; y: number };
  /** What it says to a screen reader, and in the panel. */
  words: string;
  problem: boolean;
  /** Nothing automatic is in effect along it (the tick is switched off). */
  quiet?: boolean;
}

/** A + on the canvas: a place where a stage can be put. */
export interface WfHandle {
  id: string;
  x: number;
  y: number;
  at: FlowSlot;
  label: string;
  /** The box it belongs to in the Tab order and for the + key. */
  owner?: string;
  /** The connection it sits on, when it sits on one. */
  edge?: string;
}

export interface WfCaption {
  id: string;
  x: number;
  y: number;
  text: string;
  level: 1 | 2;
}

/** What a chain of the lane comes from or ends in, when that is not a box of the canvas: said in words. */
export interface WfRef extends Box {
  id: string;
  text: string;
}

export interface WfGraph {
  nodes: WfNode[];
  edges: WfEdge[];
  handles: WfHandle[];
  captions: WfCaption[];
  refs: WfRef[];
  width: number;
  height: number;
  /** How wide and how far down the lifecycle reaches (the Automations lane is below): what a canvas shows first. */
  lifecycleWidth: number;
  lifecycleHeight: number;
  /** Where the Automations lane begins; absent without one. */
  automationsY?: number;
  /** How many boxes a line of the lifecycle was given; absent when it is one line. */
  wrap?: number;
}

/** A stage's box: narrower than a run's (graph/view.ts), so that more of them stand in a line at a size that reads. */
export const WF_NODE_W = 216;
/** The gap between two columns: room for the + of a connection. */
export const WF_GAP_X = 48;
const PITCH = WF_NODE_W + WF_GAP_X;
/** A box of the Automations lane: wider, its title and what starts it are sentences. */
export const LANE_W = 280;
const LANE_PITCH = LANE_W + WF_GAP_X;
/** The gap between the lifecycle's rows: room for a connection's word. */
const ROW_GAP = 48;
const CAPTION_H = 44;
const END_H = 40;
const END_W = 168;
const END_GAP = 8;
const END_GAP_X = 12;
/** The left margin: room for the + before the first stage, and for the lines that run up and down beside the boxes. */
const LEFT = 48;
const RIGHT = 24;
/** How far over its row the first arc runs, and each further one over the one below: room for its word. */
const ARC_BASE = 22;
const ARC_STEP = 18;
/** Between two lines of a lifecycle that wraps, each connection has a track; this is how far they are apart. */
const TRACK = 18;
/** Between two rows of the Automations lane: room for a line that goes on in another row. */
const LANE_GAP_Y = 24;
/** The first row of the Automations lane, for the keyboard: far below any row of the lifecycle. */
const LANE_ROW0 = 100;
/**
 * The smallest scale a canvas opens at: its text (14px titles, 12px for the
 * rest) still reads. A line of the lifecycle holds as many boxes as fit the
 * canvas at this scale; fewer, and the canvas opens at full size.
 */
export const READABLE_SCALE = 0.85;

/** How many boxes a line of the lifecycle holds on a canvas this wide, so that it reads when the canvas opens. */
export function wrapFor(canvasWidth: number | undefined): number | undefined {
  if (!canvasWidth || !(canvasWidth > 0)) return undefined;
  return Math.max(1, Math.min(12, Math.floor((canvasWidth / READABLE_SCALE - LEFT - RIGHT - WF_GAP_X / 2 + WF_GAP_X) / PITCH)));
}

export interface WorkflowGraphInput {
  stages: readonly StageDraft[];
  /** The fixed stages every workflow has, with what they are called. */
  fixed: ReadonlyArray<{ id: string; label: string }>;
  problems?: readonly Problem[];
  agentName?(id: string): string;
  /** What a stage shows about automation: how its agent is started, who decides. */
  mark?(stage: { id: string; kind: string; waits?: string; agent?: string }): StageMark | undefined;
  /** The Automations lane. */
  lane?: readonly LaneGroup[];
  /** The work items in each stage. */
  items?: Readonly<Record<string, readonly string[]>>;
  /** How many boxes a line of the lifecycle holds before it goes on in the next (as text wraps). Left out: one line. */
  wrap?: number;
}

const KIND_WORDS: Record<string, string> = { agent: "Agent", gate: "Approval gate", question: "Questions", wait: "Wait", terminal: "Fixed stage" };
export const kindWords = (kind: string): string => KIND_WORDS[kind] ?? kind;

/** What a stage waits on the person for, as the automation model names it. */
export const waitsOf = (s: Pick<StageDraft, "kind" | "until">): "gate" | "question" | "signoff" | undefined => (s.kind === "gate" ? "gate" : s.kind === "question" ? "question" : s.kind === "wait" && s.until === "signoff" ? "signoff" : undefined);

/** The words of a connection: what it means, with the names of both ends. */
export function edgeWords(stage: Pick<StageDraft, "kind" | "until" | "label" | "id">, field: "next" | "back", target: string): string {
  const name = stage.label || stage.id || "The stage";
  if (field === "next") return stage.kind === "gate" ? `Approved at ${name}, the work item goes to ${target}` : stage.kind === "wait" ? `Once ${name} is over, the work item goes to ${target}` : `${name} hands on to ${target}`;
  if (stage.kind === "question") return `Once the questions of ${name} are answered, the work item goes back to ${target}`;
  if (stage.kind === "gate" || stage.kind === "wait") return `Rejected at ${name}, the work item goes back to ${target}`;
  return `${name} sends work back to ${target} (a failure, a bug report)`;
}

const backKind = (s: StageDraft): WfEdgeKind => (s.kind === "question" ? "answer" : s.kind === "gate" || s.kind === "wait" ? "reject" : "back");
const BACK_LABEL: Record<string, string> = { back: "back", reject: "no", answer: "answers" };

/** A rounded arc over a row: up from one box, along, down into another. */
function arcPath(sx: number, sy: number, tx: number, ty: number, ya: number): string {
  const dir = tx < sx ? -1 : 1;
  const r = Math.min(8, Math.abs(tx - sx) / 2);
  return `M ${sx} ${sy} V ${ya + r} Q ${sx} ${ya}, ${sx + dir * r} ${ya} H ${tx - dir * r} Q ${tx} ${ya}, ${tx} ${ya + r} V ${ty}`;
}

/** Between two boxes that are not side by side in a row: out of the top or the bottom of one, into the other. */
function crossPath(a: Box, b: Box): { path: string; mid: { x: number; y: number } } {
  const down = b.y > a.y;
  const sx = a.x + a.w / 2;
  const sy = down ? a.y + a.h : a.y;
  const ex = b.x + b.w / 2;
  const ey = down ? b.y : b.y + b.h;
  if (sx === ex) return { path: `M ${sx} ${sy} V ${ey}`, mid: { x: sx, y: (sy + ey) / 2 } };
  const dy = Math.max(16, Math.abs(ey - sy) / 2) * (down ? 1 : -1);
  return { path: `M ${sx} ${sy} C ${sx} ${sy + dy}, ${ex} ${ey - dy}, ${ex} ${ey}`, mid: { x: (sx + ex) / 2, y: (sy + ey) / 2 } };
}

/** A line through points with its corners rounded: every connection that goes round something. */
function roundedPath(points: Array<[number, number]>, r = 8): string {
  // Two points in one place make no corner.
  const pts = points.filter((p, i) => i === 0 || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1]);
  let d = `M ${pts[0][0]} ${pts[0][1]}`;
  for (let i = 1; i < pts.length; i++) {
    const [x, y] = pts[i];
    const next = pts[i + 1];
    if (!next) {
      d += ` L ${x} ${y}`;
      break;
    }
    const [px, py] = pts[i - 1];
    const before = Math.min(r, Math.hypot(x - px, y - py) / 2);
    const after = Math.min(r, Math.hypot(next[0] - x, next[1] - y) / 2);
    const ux = Math.sign(x - px);
    const uy = Math.sign(y - py);
    const vx = Math.sign(next[0] - x);
    const vy = Math.sign(next[1] - y);
    d += ` L ${x - ux * before} ${y - uy * before} Q ${x} ${y}, ${x + vx * after} ${y + vy * after}`;
  }
  return d;
}

export function buildWorkflowGraph(input: WorkflowGraphInput): WfGraph {
  const { stages } = input;
  const problems = input.problems ?? [];
  const agentName = input.agentName ?? ((id: string) => id);
  const wrap = input.wrap && input.wrap >= 1 ? Math.floor(input.wrap) : Infinity;
  const flow = stages.map((s, index) => ({ s, index })).filter(({ s }) => s.kind !== "terminal");
  // A stage is found by its id; where a draft has an id twice, the first has it.
  const byId = new Map<string, { s: StageDraft; index: number }>();
  for (const e of flow) if (!byId.has(e.s.id)) byId.set(e.s.id, e);
  const fixedIds = new Set(input.fixed.map((f) => f.id));

  // ---- Where each stage stands -------------------------------------------------
  // A place is a line of the lifecycle (it wraps like text when `wrap` says how many boxes a line holds), a column in
  // that line, and a row: 0 is the way through, below it what is not on the way.
  interface Place {
    line: number;
    col: number;
    row: number;
  }
  const cell = new Map<number, Place>();
  const taken = new Set<string>();
  const put = (index: number, at: Place) => {
    cell.set(index, at);
    taken.add(`${at.line}:${at.col}:${at.row}`);
  };
  const free = (line: number, col: number, row: number) => !taken.has(`${line}:${col}:${row}`);
  const nth = (n: number): Place => (wrap === Infinity ? { line: 0, col: n, row: 0 } : { line: Math.floor(n / wrap), col: n % wrap, row: 0 });
  // The way through: from the first stage along what each hands on to.
  let onWay = 0;
  for (let cur = flow[0]; cur && !cell.has(cur.index); ) {
    put(cur.index, nth(onWay++));
    const next = leads(cur.s) && cur.s.next ? byId.get(cur.s.next) : undefined;
    if (!next) break;
    cur = next;
  }
  // What is not on it: under the stage it belongs to.
  const placeOf = (id: string | undefined): Place | undefined => {
    const e = id ? byId.get(id) : undefined;
    return e ? cell.get(e.index) : undefined;
  };
  for (const e of flow) {
    if (cell.has(e.index)) continue;
    const feeder = flow.find((x) => cell.has(x.index) && leads(x.s) && x.s.next === e.s.id);
    const before = flow[flow.indexOf(e) - 1];
    const fed = feeder ? cell.get(feeder.index)! : undefined;
    const ahead = placeOf(e.s.next);
    const anchor: Place = placeOf(e.s.back) ?? (fed ? { ...fed, col: fed.col + 1 } : undefined) ?? (ahead ? { ...ahead, col: Math.max(0, ahead.col - 1) } : undefined) ?? (before ? cell.get(before.index) : undefined) ?? { line: 0, col: 0, row: 0 };
    const line = anchor.line;
    let want = anchor.col;
    // A chain of stages off the way runs on to the right; one stage may sit under another.
    let cur: typeof e | undefined = e;
    while (cur && !cell.has(cur.index)) {
      let row = 1;
      while (!free(line, want, row) && row < 3) row++;
      while (!free(line, want, row)) want++;
      put(cur.index, { line, col: want, row });
      want++;
      cur = leads(cur.s) && cur.s.next ? byId.get(cur.s.next) : undefined;
    }
  }
  // Done ends the way through; the other fixed stages stand apart, in a row under the lifecycle.
  const done = input.fixed.find((f) => f.id === "done");
  const others = input.fixed.filter((f) => f.id !== "done");
  const doneAt = nth(onWay);
  const places = [...cell.values(), ...(done ? [doneAt] : [])];
  const lines = Math.max(1, ...places.map((c) => c.line + 1));
  const lastCol = Math.max(0, ...places.map((c) => c.col));
  /** A box stands under this one, in its column. */
  const hasUnder = (at: Place) => [...cell.values()].some((c) => c.line === at.line && c.col === at.col && c.row > at.row);

  // ---- The ways back -------------------------------------------------------------
  // Within the first row of a line: an arc over it. To a stage of an earlier line: up into the room between the lines,
  // along a track of its own, and into that stage from below. Anything else: straight across.
  interface Arc {
    index: number;
    line: number;
    lo: number;
    hi: number;
    level: number;
  }
  /** A way back to an earlier line: it leaves along a track over its own line, and arrives along one under the target's. */
  interface Up {
    index: number;
    target: number;
    from: Place;
    to: Place;
    /** The line over which it leaves, and under whose predecessor it arrives: the same unless it skips a line. */
    leave: number;
    arrive: number;
    /** Which of the lines running up the left margin is its (when it skips a line). */
    lane: number;
  }
  const arcs: Arc[] = [];
  const ups: Up[] = [];
  for (const e of flow) {
    const at = cell.get(e.index)!;
    const to = e.s.back ? byId.get(e.s.back) : undefined;
    const target = to ? cell.get(to.index) : undefined;
    if (!sendsBack(e.s) || !to || !target || to.index === e.index || at.row !== 0 || target.row !== 0) continue;
    if (at.line === target.line) arcs.push({ index: e.index, line: at.line, lo: Math.min(at.col, target.col), hi: Math.max(at.col, target.col), level: 0 });
    else if (target.line < at.line) ups.push({ index: e.index, target: to.index, from: at, to: target, leave: at.line, arrive: target.line + 1, lane: -1 });
  }
  // The short arcs nearest the row; one that spans another goes over it.
  arcs.sort((a, b) => a.hi - a.lo - (b.hi - b.lo) || a.lo - b.lo);
  const placedArcs: Arc[] = [];
  for (const a of arcs) {
    while (placedArcs.some((p) => p.line === a.line && p.level === a.level && p.lo <= a.hi && a.lo <= p.hi)) a.level++;
    placedArcs.push(a);
  }
  let marginLanes = 0;
  for (const u of ups) if (u.leave !== u.arrive) u.lane = marginLanes++;
  // The left margin holds the + before the first stage and the lines that run up beside the boxes: wider where there are many.
  const left = Math.max(LEFT, 36 + 6 * marginLanes);
  // The tracks between line l - 1 and line l, from the top: the connection that goes round to line l; what arrives
  // from further down; then what leaves line l — the leftmost box nearest its own row, so that no two cross.
  const trackOf = new Map<string, number>();
  const tracks: number[] = [];
  for (let l = 1; l < lines; l++) {
    let n = 1;
    for (const u of ups.filter((x) => x.arrive === l && x.leave !== l)) trackOf.set(`${u.index}:arrive`, n++);
    for (const u of ups.filter((x) => x.leave === l).sort((a, b) => b.from.col - a.from.col)) {
      trackOf.set(`${u.index}:leave`, n);
      if (u.arrive === l) trackOf.set(`${u.index}:arrive`, n);
      n++;
    }
    tracks[l] = n;
  }

  // ---- Geometry: over each line the tracks, then a band for its arcs, its row of boxes, and the rows under it ----
  const top: number[] = [];
  const band: number[] = [];
  const trackTop: number[] = [];
  let yCur = CAPTION_H;
  for (let l = 0; l < lines; l++) {
    if (l > 0) {
      trackTop[l] = yCur + 16;
      yCur = trackTop[l] + (tracks[l] - 1) * TRACK + 8;
    }
    const mine = arcs.filter((a) => a.line === l);
    const levels = mine.length ? Math.max(...mine.map((a) => a.level)) + 1 : 0;
    band[l] = levels ? ARC_BASE + (levels - 1) * ARC_STEP + 12 : l > 0 ? 12 : 0;
    top[l] = yCur;
    const under = Math.max(0, ...[...cell.values()].filter((c) => c.line === l).map((c) => c.row));
    yCur += band[l] + NODE_H + under * (NODE_H + ROW_GAP);
  }
  const xOf = (c: number) => left + c * PITCH;
  const yOf = (at: { line: number; row: number }) => top[at.line] + band[at.line] + at.row * (NODE_H + ROW_GAP);
  const trackY = (line: number, key: string) => trackTop[line] + (trackOf.get(key) ?? 0) * TRACK;
  /** The row a place is on, for the keyboard. */
  const rowOf = (at: Place) => at.line * 10 + at.row;
  /** How far right the boxes of a line reach. */
  const lineRight = (l: number) => Math.max(...places.filter((c) => c.line === l).map((c) => xOf(c.col) + WF_NODE_W), left + WF_NODE_W);

  const nodes: WfNode[] = [];
  const edges: WfEdge[] = [];
  const handles: WfHandle[] = [];
  const captions: WfCaption[] = [{ id: "cap:lifecycle", x: left, y: 0, text: "Lifecycle", level: 1 }];
  const refs: WfRef[] = [];

  // ---- The stages ---------------------------------------------------------------
  const nodeIds = new Set<string>();
  const nodeOf = new Map<number, WfNode>();
  for (const e of flow) {
    const { s, index } = e;
    const at = cell.get(index)!;
    const waits = waitsOf(s);
    const mark = input.mark?.({ id: s.id, kind: s.kind, ...(waits ? { waits } : {}), ...(s.agent ? { agent: s.agent } : {}) });
    const mine = problems.filter((p) => p.index === index);
    const skips = s.kind === "agent" && s.onMissing === "skip";
    const tone: WfTone = s.kind === "agent" ? (s.agent ? "agent" : "idle") : s.kind === "gate" ? "gate" : s.kind === "question" ? "question" : "wait";
    // Who a gate or a sign-off waits for follows who decides there: a policy, once one is in effect.
    const decided = !!mark?.automatic && (waits === "gate" || waits === "signoff");
    const detail =
      s.kind === "agent"
        ? s.agent
          ? agentName(s.agent)
          : skips
            ? "No agent: the stage is passed"
            : "No agent: work waits here"
        : s.kind === "gate"
          ? decided
            ? "A policy approves or rejects"
            : "Waits for your approval"
          : s.kind === "question"
            ? "Waits for your answers"
            : s.until === "pr-merged"
              ? "Until the pull requests merge"
              : decided
                ? "A policy signs off"
                : "Waits for your sign-off";
    const badges: WfBadge[] = [];
    if (mark) badges.push({ text: mark.badge, tone: mark.automatic ? "auto" : "plain", title: mark.words, lead: true });
    if (s.kind === "agent" && s.agent && skips) badges.push({ text: "skips", tone: "plain", title: "Skipped when its agent cannot run" });
    if (s.kind === "agent" && s.until === "pr-merged") badges.push({ text: "holds PR", tone: "plain", title: "Holds the item while its pull requests are open" });
    if (s.kind === "agent" && s.retries !== undefined) badges.push({ text: `${s.retries}×`, tone: "plain", title: `May send work back ${s.retries} time${s.retries === 1 ? "" : "s"}` });
    const count = input.items?.[s.id]?.length ?? 0;
    let id = `stage:${s.id}`;
    if (nodeIds.has(id) || !s.id) id = `stage:${s.id}#${index}`;
    nodeIds.add(id);
    const n: WfNode = {
      id,
      select: `stage:${s.id}`,
      kind: "stage",
      tone,
      col: at.col,
      row: rowOf(at),
      kicker: kindWords(s.kind),
      title: s.label || s.id || `Stage ${index + 1}`,
      detail,
      ...(s.kind === "agent" && s.agent ? { mono: true } : {}),
      badges,
      errors: mine.filter((p) => p.severity === "error").map((p) => p.message),
      warnings: mine.filter((p) => p.severity === "warning").map((p) => p.message),
      stageId: s.id,
      index,
      ...(count ? { items: count } : {}),
      x: xOf(at.col),
      y: yOf(at),
      w: WF_NODE_W,
      h: NODE_H,
    };
    nodes.push(n);
    nodeOf.set(index, n);
  }

  // ---- The fixed stages, apart ----------------------------------------------------
  const labelOf = (id: string): string => stages.find((s) => s.kind === "terminal" && s.id === id)?.label || input.fixed.find((f) => f.id === id)?.label || id;
  const ends = new Map<string, WfNode>();
  const endNode = (f: { id: string }, c: number, r: number, box: Box, compact: boolean): WfNode => {
    const n: WfNode = { id: `end:${f.id}`, select: `end:${f.id}`, kind: "end", tone: "end", col: c, row: r, kicker: "Fixed stage", title: labelOf(f.id), badges: [], errors: [], warnings: [], ...(input.items?.[f.id]?.length ? { items: input.items[f.id].length } : {}), ...(compact ? { compact: true } : {}), ...box };
    ends.set(f.id, n);
    nodes.push(n);
    return n;
  };
  if (done) endNode(done, doneAt.col, rowOf(doneAt), { x: xOf(doneAt.col), y: yOf(doneAt), w: WF_NODE_W, h: NODE_H }, false);
  /** How far right the lifecycle's boxes reach: the fixed stages and the Automations lane are set within it. */
  const flowRight = xOf(lastCol) + WF_NODE_W;
  let bottom = yCur;
  if (others.length) {
    // As many to a row as the lifecycle is wide.
    const perRow = Math.max(1, Math.floor((flowRight - left + END_GAP_X) / (END_W + END_GAP_X)));
    const y = bottom + 28;
    captions.push({ id: "cap:fixed", x: left, y, text: "In every workflow, off the flow", level: 2 });
    others.forEach((f, i) => endNode(f, i % perRow, lines * 10 + Math.floor(i / perRow), { x: left + (i % perRow) * (END_W + END_GAP_X), y: y + 22 + Math.floor(i / perRow) * (END_H + END_GAP), w: END_W, h: END_H }, true));
    bottom = y + 22 + Math.ceil(others.length / perRow) * (END_H + END_GAP) - END_GAP;
  }
  /** Where the lifecycle ends: what the canvas shows first. */
  const lifecycleHeight = bottom + 16;

  // ---- The connections --------------------------------------------------------------
  const lineOf = new Map<string, number>();
  for (const [index, at] of cell) lineOf.set(nodeOf.get(index)!.id, at.line);
  if (done) lineOf.set("end:done", doneAt.line);
  const targetOf = (id: string | undefined): WfNode | undefined => {
    if (!id) return undefined;
    const st = byId.get(id);
    return st ? nodeOf.get(st.index) : fixedIds.has(id) ? ends.get(id) : undefined;
  };
  const edgeProblem = (index: number, field: "next" | "back") => problems.some((p) => p.severity === "error" && p.index === index && p.edge === field);
  /** How "hands on to" is drawn from one box to another, and where its + sits. */
  const forward = (a: WfNode, b: WfNode): { path: string; mid: { x: number; y: number } } => {
    const la = lineOf.get(a.id);
    const lb = lineOf.get(b.id);
    if (b.x > a.x && Math.abs(b.y - a.y) < NODE_H + ROW_GAP + 1 && (la ?? 0) === (lb ?? 0)) return { path: flowPath(a, b), mid: { x: (a.x + a.w + b.x) / 2, y: (a.y + a.h / 2 + b.y + b.h / 2) / 2 } };
    if (la !== undefined && lb !== undefined && lb === la + 1 && b.x <= a.x) {
      // Round to the start of the next line: out to the right of the line, down to the top track between the lines,
      // back along it, and in from the left. Its + is where it turns, next to the box it comes from.
      const sx = a.x + a.w;
      const sy = a.y + a.h / 2;
      const ey = b.y + b.h / 2;
      const along = trackTop[lb];
      const out = lineRight(la) + WF_GAP_X / 2;
      const into = b.x - 22;
      return { path: roundedPath([[sx, sy], [out, sy], [out, along], [into, along], [into, ey], [b.x, ey]]), mid: { x: out, y: sy } };
    }
    return crossPath(a, b);
  };
  /**
   * Where each way back from a later line enters its target: spread along the right half of its lower side, in the
   * order they come from (the left half is where a box under it sends its own way back up).
   */
  const entry = (u: Up, b: WfNode): number => {
    const same = ups.filter((x) => x.target === u.target).sort((p, q) => p.from.line - q.from.line || p.from.col - q.from.col);
    return b.x + b.w * (0.45 + (0.45 * (same.indexOf(u) + 0.5)) / same.length);
  };
  for (const e of flow) {
    const { s, index } = e;
    const a = nodeOf.get(index)!;
    // Hands on to.
    if (leads(s)) {
      const b = s.next && s.next !== s.id ? targetOf(s.next) : undefined;
      if (b) {
        const drawn = forward(a, b);
        const id = `${a.id}>next`;
        edges.push({ id, select: `edge:${s.id}:next`, from: a.id, to: b.id, kind: "next", path: drawn.path, mid: drawn.mid, words: edgeWords(s, "next", b.title), problem: edgeProblem(index, "next") });
        handles.push({ id: `h:${id}`, x: drawn.mid.x, y: drawn.mid.y, at: { from: s.id, to: s.next! }, label: `Add a step between ${a.title} and ${b.title}`, owner: a.id, edge: id });
      } else {
        // The end of a branch: nothing follows yet.
        handles.push({ id: `h:${a.id}>end`, x: a.x + a.w + WF_GAP_X / 2, y: a.y + a.h / 2, at: { from: s.id, to: null }, label: `Add a step after ${a.title}`, owner: a.id });
      }
    }
    // Sends back to.
    if (sendsBack(s) && s.back && s.back !== s.id) {
      const b = targetOf(s.back);
      if (!b) continue;
      const kind = backKind(s);
      const arc = arcs.find((x) => x.index === index);
      const up = ups.find((x) => x.index === index);
      let drawn: { path: string; mid: { x: number; y: number } };
      if (arc) {
        // Out of the top a little before the middle, in a little after it: two arcs at one box do not meet. Arcs into
        // one box come in side by side — the one that runs over the others nearest the middle, so that none crosses.
        const sx = a.x + a.w * 0.35;
        const into = arcs.filter((x) => stages[x.index].back === s.back).sort((p, q) => p.level - q.level);
        const tx = b.x + b.w * (0.65 - into.indexOf(arc) * (into.length > 1 ? Math.min(0.1, 0.22 / (into.length - 1)) : 0));
        const ya = a.y - ARC_BASE - arc.level * ARC_STEP;
        drawn = { path: arcPath(sx, a.y, tx, b.y, ya), mid: { x: (sx + tx) / 2, y: ya } };
      } else if (up) {
        const sx = a.x + a.w * 0.35;
        const leave = trackY(up.leave, `${index}:leave`);
        const arrive = trackY(up.arrive, `${index}:arrive`);
        // Into the target from below — or, where a box stands under it, beside that box and in from the left.
        const side = hasUnder(up.to);
        const ex = side ? b.x - 10 : entry(up, b);
        const last: Array<[number, number]> = side ? [[ex, b.y + b.h - 14], [b.x, b.y + b.h - 14]] : [[ex, b.y + b.h]];
        // One that skips a line goes up the left margin, on a line of its own.
        const mx = 10 + up.lane * 6;
        const pts: Array<[number, number]> = up.lane < 0 ? [[sx, a.y], [sx, leave], [ex, leave], ...last] : [[sx, a.y], [sx, leave], [mx, leave], [mx, arrive], [ex, arrive], ...last];
        // Its word is on its own track, next to the box it comes from.
        const run = (up.lane < 0 ? ex : mx) - sx;
        drawn = { path: roundedPath(pts), mid: { x: sx + Math.sign(run) * Math.min(Math.abs(run) / 2, 64), y: leave } };
      } else drawn = crossPath(a, b);
      edges.push({ id: `${a.id}>back`, select: `edge:${s.id}:back`, from: a.id, to: b.id, kind, path: drawn.path, label: BACK_LABEL[kind], mid: drawn.mid, words: edgeWords(s, "back", b.title), problem: edgeProblem(index, "back") });
    }
  }
  // Before the first stage; or the first stage of all.
  const first = flow[0] ? nodeOf.get(flow[0].index) : undefined;
  if (first) handles.unshift({ id: "h:start", x: first.x - 22, y: first.y + first.h / 2, at: { from: null, to: flow[0].s.id }, label: `Add a step before ${first.title}`, owner: first.id });
  else handles.push({ id: "h:start", x: left + 12, y: yOf({ line: 0, row: 0 }) + NODE_H / 2, at: { from: null, to: null }, label: "Add the first step" });
  const lifecycleWidth = Math.max(flowRight, ...nodes.map((n) => n.x + n.w), ...handles.map((h) => h.x + 14)) + RIGHT;

  // ---- The Automations lane ------------------------------------------------------------
  const lane = input.lane ?? [];
  let automationsY: number | undefined;
  if (lane.length) {
    let y = bottom + 48;
    automationsY = y;
    captions.push({ id: "cap:automations", x: left, y, text: "Automations", level: 1 });
    y += CAPTION_H - 8;
    let row = Math.max(LANE_ROW0, lines * 10 + 10 + others.length);
    // As many side by side as the lifecycle is wide.
    const perLine = Math.max(1, Math.floor((flowRight - left + WF_GAP_X) / LANE_PITCH));
    /** Each box of the lane, with the row it stands in: a line to another row runs in the room between two rows. */
    const placed = new Map<string, { n: WfNode; rowTop: number; rowBottom: number }>();
    const links: Array<{ from: string; to: string }> = [];
    const chains: Array<[WfNode, WfNode]> = [];
    for (const g of lane) {
      captions.push({ id: `cap:lane:${g.id}`, x: left, y, text: g.title, level: 2 });
      y += 26;
      // Chains (and what stands alone: a chain of one) are set side by side, as many as the lane is wide; each row of
      // boxes stands in the middle of its band.
      let band: WfNode[] = [];
      let used = 0;
      const lineBreak = () => {
        if (!band.length) return;
        const h = Math.max(...band.map((n) => n.h));
        for (const n of band) {
          n.y = y + (h - n.h) / 2;
          placed.set(n.id, { n, rowTop: y, rowBottom: y + h });
        }
        band = [];
        used = 0;
        y += h + LANE_GAP_Y;
        row++;
      };
      for (const r of g.rows) {
        if (used > 0 && used + r.nodes.length > perLine) lineBreak();
        const mine = r.nodes.map((ln, c) => laneNode(ln, used + c, row, left + (used + c) * LANE_PITCH, y));
        mine.forEach((n, c) => {
          nodes.push(n);
          band.push(n);
          const prev = mine[c - 1];
          if (prev) chains.push([prev, n]);
        });
        if (r.fromId && mine[0]) links.push({ from: `auto:${r.fromId}`, to: mine[0].id });
        if (r.toId && mine.length) links.push({ from: mine[mine.length - 1].id, to: `auto:${r.toId}` });
        used += mine.length;
      }
      lineBreak();
      y += 10;
    }
    bottom = y - 10 - LANE_GAP_Y;
    for (const [prev, n] of chains) edges.push({ id: `${prev.id}>${n.id}`, from: prev.id, to: n.id, kind: "chain", path: flowPath(prev, n), mid: { x: (prev.x + prev.w + n.x) / 2, y: prev.y + prev.h / 2 }, words: `${prev.title} is followed by ${n.title}`, problem: false });

    // A chain that goes on in another row (of another module, too): a line from the box itself. Down, it leaves under
    // its row, runs down the left margin and comes in from the left; up, it leaves over its row and comes in from below.
    const laneBoxes = [...placed.values()].map((p) => p.n);
    const marginOf = new Map<string, number>();
    const marginX = (source: string) => {
      if (!marginOf.has(source)) marginOf.set(source, marginOf.size);
      return 16 + (marginOf.get(source)! % 4) * 6;
    };
    const clear = (x: number, y0: number, y1: number, but: WfNode[]) => !laneBoxes.some((n) => !but.includes(n) && n.x - 6 < x && x < n.x + n.w + 6 && n.y < Math.max(y0, y1) && Math.min(y0, y1) < n.y + n.h);
    for (const l of links) {
      const a = placed.get(l.from);
      const b = placed.get(l.to);
      if (!a || !b || edges.some((e) => e.from === l.from && e.to === l.to)) continue;
      const S = a.n;
      const T = b.n;
      let pts: Array<[number, number]>;
      if (T.y > S.y) {
        const sx = S.x + S.w * 0.3;
        const under = a.rowBottom + 9;
        const mx = marginX(S.id);
        const ey = T.y + T.h / 2;
        if (T.x === left) pts = [[sx, S.y + S.h], [sx, under], [mx, under], [mx, ey], [T.x, ey]];
        else {
          const over = b.rowTop - 9;
          const ex = T.x + T.w * 0.3;
          pts = [[sx, S.y + S.h], [sx, under], [mx, under], [mx, over], [ex, over], [ex, T.y]];
        }
      } else {
        const sx = S.x + S.w * 0.7;
        const over = a.rowTop - 9;
        const ex = T.x + T.w * 0.7;
        const under = b.rowBottom + 9;
        pts = clear(ex, T.y + T.h, over, [S, T]) ? [[sx, S.y], [sx, over], [ex, over], [ex, T.y + T.h]] : [[sx, S.y], [sx, over], [marginX(S.id), over], [marginX(S.id), under], [ex, under], [ex, T.y + T.h]];
      }
      edges.push({ id: `${S.id}>${T.id}`, from: S.id, to: T.id, kind: "chain", path: roundedPath(pts), mid: { x: pts[1][0], y: pts[1][1] }, words: T.y > S.y ? `${S.title} is followed by ${T.title}` : `${S.title} starts ${T.title}`, problem: false });
    }

    // The tick is what moves work through the lifecycle (it starts the agent of every stage marked "tick"): a line
    // from it up the left margin to the lifecycle's heading, so that the two parts of the canvas are one picture.
    const tick = placed.get("auto:tick");
    if (tick) {
      const T = tick.n;
      const from: Array<[number, number]> = T.x === left ? [[T.x, T.y + T.h / 2]] : [[T.x + T.w * 0.3, T.y], [T.x + T.w * 0.3, tick.rowTop - 9]];
      const at = from[from.length - 1][1];
      edges.push({ id: "auto:tick>lifecycle", from: T.id, to: "cap:lifecycle", kind: "drive", path: roundedPath([...from, [6, at], [6, 9], [left - 8, 9]]), mid: { x: 6, y: at }, words: `${T.title} moves work through the lifecycle: it starts the agent of every stage marked tick`, problem: false, ...(T.quiet ? { quiet: true } : {}) });
      captions.push({ id: "cap:driven", x: left + 92, y: 2, text: T.quiet ? "the tick that moves work through it is switched off (below)" : "work is moved through it by the lifecycle tick (below)", level: 2 });
    }
  }

  const right = Math.max(lifecycleWidth - RIGHT, ...nodes.map((n) => n.x + n.w), ...refs.map((r) => r.x + r.w), ...handles.map((h) => h.x + 14));
  return { nodes, edges, handles, captions, refs, width: right + RIGHT, height: bottom + 24, lifecycleWidth, lifecycleHeight, ...(automationsY !== undefined ? { automationsY } : {}), ...(wrap !== Infinity ? { wrap } : {}) };
}

/**
 * How many boxes to a line show all of the canvas largest in a room of this size: what Fit lays the lifecycle out
 * to. (The line that reads best on a canvas — `wrapFor` — is rarely the one that fits best: the lane below makes the
 * graph tall, and a longer line uses the width a tall graph leaves empty.)
 */
export function fitWrap(input: Omit<WorkflowGraphInput, "wrap">, room: { width: number; height: number }, pad = 16): number {
  let best = 1;
  let bestScale = 0;
  for (let wrap = 1; wrap <= 12; wrap++) {
    const g = buildWorkflowGraph({ ...input, wrap });
    const scale = Math.min(1, (room.width - 2 * pad) / g.width, (room.height - 2 * pad) / g.height);
    if (scale > bestScale + 1e-6) {
      best = wrap;
      bestScale = scale;
    }
  }
  return best;
}

/** How many lines a text of this length takes in a box of the lane (at most two). */
const linesOf = (text: string | undefined, perLine: number): number => (text && text.length > perLine ? 2 : 1);

function laneNode(ln: LaneNode, col: number, row: number, x: number, y: number): WfNode {
  const badges: WfBadge[] = [{ text: ln.paused ? "paused" : ln.badge, tone: ln.paused ? "paused" : ln.outward ? "outward" : ln.quiet ? "plain" : "auto", title: ln.words, lead: true }];
  if (ln.outward && !ln.paused) badges.push({ text: "acts outside", tone: "outward", title: "It acts outside the swarm without a person", lead: true });
  const detail = ln.problem ?? ln.words;
  // A title or a trigger too long for one line is given two: nothing is cut that a second line holds.
  const titleLines = linesOf(ln.title, 30);
  const detailLines = linesOf(detail, 40);
  return {
    id: `auto:${ln.id}`,
    select: `auto:${ln.id}`,
    kind: "auto",
    tone: ln.kind === "decision" ? "decision" : "job",
    col,
    row,
    kicker: ln.kicker,
    title: ln.title,
    detail,
    badges,
    errors: ln.problem ? [ln.problem] : [],
    warnings: [],
    quiet: ln.quiet,
    ...(titleLines > 1 ? { titleLines } : {}),
    ...(detailLines > 1 ? { detailLines } : {}),
    x,
    y,
    w: LANE_W,
    h: NODE_H + (titleLines - 1) * 18 + (detailLines - 1) * 16,
  };
}

/** What a box says to a screen reader. */
export function nodeLabel(n: WfNode): string {
  const parts = [`${n.kicker}: ${n.title}`];
  if (n.detail) parts.push(n.detail);
  for (const b of n.badges) parts.push(b.title ?? b.text);
  if (n.items) parts.push(`${n.items} work item${n.items === 1 ? "" : "s"} here`);
  if (n.errors.length) parts.push(`${n.errors.length} problem${n.errors.length === 1 ? "" : "s"}: ${n.errors.join("; ")}`);
  if (n.warnings.length) parts.push(`${n.warnings.length} warning${n.warnings.length === 1 ? "" : "s"}`);
  return parts.join(". ");
}

// ---------------------------------------------------------------------------
// The selection
// ---------------------------------------------------------------------------

export type WfSelection = { kind: "stage"; id: string } | { kind: "end"; id: string } | { kind: "auto"; id: string } | { kind: "edge"; id: string; field: "next" | "back" };

/** A selection id (`stage:<id>`, `end:<id>`, `auto:<target>`, `edge:<stage id>:<next|back>`) read. Null for anything else. */
export function readSelection(select: string | null | undefined): WfSelection | null {
  if (!select) return null;
  const i = select.indexOf(":");
  const kind = select.slice(0, i);
  const rest = select.slice(i + 1);
  if (kind === "stage" || kind === "end" || kind === "auto") return { kind, id: rest };
  if (kind === "edge") {
    const j = rest.lastIndexOf(":");
    const field = rest.slice(j + 1);
    if (j >= 0 && (field === "next" || field === "back")) return { kind: "edge", id: rest.slice(0, j), field };
  }
  return null;
}

/** The selection that still names something in the graph; null once what it named is gone. */
export function keepSelection(select: string | null, graph: Pick<WfGraph, "nodes" | "edges">): string | null {
  if (!select) return null;
  return graph.nodes.some((n) => n.select === select) || graph.edges.some((e) => e.select === select) ? select : null;
}
