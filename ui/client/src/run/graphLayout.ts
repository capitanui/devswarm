/**
 * The run as a graph, in the manner of a workflow canvas.
 *
 * The agent is the root node. Under it hang what it works with: its model,
 * the harness's own tools and each connector, with call and error counts.
 *
 *   Expanded     the chain as it ran, left to right: a model turn, the tool
 *                calls it made stacked in the next column, the next turn. A
 *                sub-agent is a node in that stack; opened, its own chain
 *                runs in a lane below.
 *   Aggregated   one node per model, connector, tool and sub-agent type,
 *                with call counts, time and error counts.
 *
 * Not every step has a node: a note, and a call or a result that hangs
 * under no model turn (its call or its turn is not in the log), are in the
 * timeline only. The graph counts them (`omitted`) so the page can say so.
 *
 * A run is a tree with ordered children, so the layout is a deterministic
 * walk: columns are steps of the chain, rows are stacks and lanes. Nodes are
 * boxes with a position, edges are SVG paths between them. Pure — the
 * component (GraphCanvas.tsx) only draws what this returns.
 */
import { GAP_X, GAP_Y, NODE_H, NODE_W, flowPath, type Box } from "../graph/view";
import { BUILT_IN, ROOT_ID, stepDuration, type Step, type StepStatus, type TraceTree } from "./traceModel";

// The geometry, the view (pan, zoom, fit) and the keyboard walk are shared with the workflow canvas: graph/view.ts.
export { FIT_MIN_SCALE, GAP_X, GAP_Y, MAX_SCALE, MIN_SCALE, NODE_H, NODE_W, fitView, focusStop, graphKey, inSight, mounted, reveal, wheelAction, zoomAt, type Size, type View } from "../graph/view";

export type GraphMode = "aggregated" | "expanded";
/** Above this many steps a run opens in Aggregated. */
export const AGGREGATE_ABOVE = 150;
/** The most steps a lane of the expanded graph draws at once. */
export const EXPANDED_CAP = 400;

export function defaultMode(tree: TraceTree): GraphMode {
  return tree.count > AGGREGATE_ABOVE ? "aggregated" : "expanded";
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

export type AggregateKind = "model" | "connector" | "tool" | "subagent" | "human";

export interface Aggregate {
  /** `agg:<kind>:<name>` — also what selecting its node selects. */
  id: string;
  kind: AggregateKind;
  name: string;
  title: string;
  /** For a tool: the connector it belongs to. */
  connector?: string;
  stepIds: string[];
  calls: number;
  errors: number;
  /** The time of its calls, added up. */
  ms: number;
  tokens: number;
  /** One of its steps is in progress. */
  running: boolean;
  waiting: boolean;
}

export const isAggregateId = (id: string | null | undefined): boolean => !!id && id.startsWith("agg:");

/** The steps of a run grouped by model, connector, tool and sub-agent type. */
export function aggregate(tree: TraceTree): Map<string, Aggregate> {
  const out = new Map<string, Aggregate>();
  const add = (kind: AggregateKind, name: string, title: string, s: Step, connector?: string) => {
    const id = `agg:${kind}:${name}`;
    let a = out.get(id);
    if (!a) {
      a = { id, kind, name, title, ...(connector ? { connector } : {}), stepIds: [], calls: 0, errors: 0, ms: 0, tokens: 0, running: false, waiting: false };
      out.set(id, a);
    }
    a.stepIds.push(s.id);
    a.calls++;
    if (s.status === "error" || s.status === "denied") a.errors++;
    if (s.status === "streaming") a.running = true;
    if (s.status === "waiting") a.waiting = true;
    a.ms += (s.kind === "llm" || s.kind === "tool" ? (s.ownMs ?? stepDuration(s)) : stepDuration(s)) ?? 0;
    if (s.kind === "llm") a.tokens += s.ownTokens ?? 0;
  };
  for (const id of tree.order) {
    const s = tree.steps.get(id)!;
    if (s.kind === "llm") add("model", s.model ?? "unknown", s.model ?? "Model (not named)", s);
    else if (s.kind === "tool") {
      const c = s.connector ?? BUILT_IN;
      add("connector", c, c === BUILT_IN ? "Built-in tools" : c, s);
      add("tool", s.name ?? "unknown", s.tool ?? s.name ?? "unknown", s, c);
    } else if (s.kind === "subagent") add("subagent", s.title, s.title, s);
    else if (s.kind === "human") add("human", "requests", "Waiting on a person", s);
  }
  return out;
}

const aggStatus = (a: Aggregate): StepStatus => (a.waiting ? "waiting" : a.running ? "streaming" : a.errors ? "error" : "ok");

// ---------------------------------------------------------------------------
// The graph
// ---------------------------------------------------------------------------

export type GraphNodeKind = "agent" | "model" | "connector" | "toolkind" | "llm" | "tool" | "subagent" | "human" | "more";
export type EdgeKind = "flow" | "attach" | "spawn";

export interface GraphNode {
  id: string;
  kind: GraphNodeKind;
  /** What selecting the node selects: a step id or an aggregate id. Absent for the "earlier steps" stub. */
  select?: string;
  title: string;
  detail?: string;
  status: StepStatus;
  calls?: number;
  errors?: number;
  ms?: number;
  tokens?: number;
  /** A running sub-agent: what it is doing now. */
  doing?: string;
  /** A model turn: its number among the turns of its lane (1 = the first), so the order of the run can be read off the nodes. */
  turn?: number;
  /** A model turn: what it cost, where that is known. */
  costUsd?: number;
  /** A tool call: its connector, when it is not one of the harness's own tools. */
  connector?: string;
  /** A sub-agent with steps of its own: it can be opened into a lane. */
  expandable?: boolean;
  expanded?: boolean;
  /** The "earlier steps" stub: how many steps it stands for. */
  hidden?: number;
  col: number;
  row: number;
  /** Hangs under the agent (set in from the column's edge). */
  attached?: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  /** Leads to the step in progress. */
  active: boolean;
  path: string;
}

export interface Graph {
  mode: GraphMode;
  nodes: GraphNode[];
  edges: GraphEdge[];
  width: number;
  height: number;
  /** The steps of the lanes that are open (expanded) or of the run (aggregated), and how many of them are drawn. */
  total: number;
  shown: number;
  /** Steps that have no node in this graph and are behind no stub or closed lane: notes, and calls and results under no model turn. */
  omitted: number;
}

export interface GraphOptions {
  mode: GraphMode;
  /** The sub-agents opened into a lane (expanded mode). */
  open?: ReadonlySet<string>;
  /** The most steps a lane draws; the latest are kept. */
  cap?: number;
}

const INDENT = 24;

type Draft = Omit<GraphNode, "x" | "y" | "w" | "h">;

function stepNode(s: Step, col: number, row: number, turn?: number): Draft {
  const kind: GraphNodeKind = s.kind === "llm" ? "llm" : s.kind === "subagent" ? "subagent" : s.kind === "human" ? "human" : "tool";
  // A turn and a call show their own time; a sub-agent and a request the time of all that is under them.
  const ms = s.kind === "llm" || s.kind === "tool" ? (s.ownMs ?? stepDuration(s)) : stepDuration(s);
  // A turn shows its own tokens (what is under it has nodes of its own); a sub-agent those of its whole lane.
  const tokens = s.kind === "llm" ? (s.ownTokens ?? s.tokenTotal) : s.tokenTotal;
  return {
    id: s.id,
    kind,
    select: s.id,
    title: s.title,
    ...(s.detail ? { detail: s.detail } : {}),
    status: s.status,
    ...(s.errors ? { errors: s.errors } : {}),
    ...(ms !== undefined ? { ms } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(s.doing ? { doing: s.doing } : {}),
    ...(turn !== undefined ? { turn } : {}),
    ...(s.kind === "llm" && s.costUsd !== undefined ? { costUsd: s.costUsd } : {}),
    ...(s.kind === "tool" && s.connector && s.connector !== BUILT_IN ? { connector: s.connector } : {}),
    col,
    row,
  };
}

function aggNode(a: Aggregate, kind: GraphNodeKind, col: number, row: number, attached = false): Draft {
  return {
    id: a.id,
    kind,
    select: a.id,
    title: a.title,
    ...(a.kind === "tool" && a.connector && a.connector !== BUILT_IN ? { detail: a.connector } : {}),
    status: aggStatus(a),
    calls: a.calls,
    errors: a.errors,
    ms: a.ms,
    ...(a.tokens ? { tokens: a.tokens } : {}),
    col,
    row,
    ...(attached ? { attached } : {}),
  };
}

function agentNode(tree: TraceTree): Draft {
  const root = tree.steps.get(ROOT_ID)!;
  const ms = stepDuration(root);
  return { id: ROOT_ID, kind: "agent", select: ROOT_ID, title: root.title, ...(root.detail ? { detail: root.detail } : {}), status: root.status, ...(root.errors ? { errors: root.errors } : {}), ...(ms !== undefined ? { ms } : {}), ...(root.tokenTotal !== undefined ? { tokens: root.tokenTotal } : {}), col: 0, row: 0 };
}

const byUse = (a: Aggregate, b: Aggregate): number => b.calls - a.calls || a.name.localeCompare(b.name);

export function buildGraph(tree: TraceTree, opts: GraphOptions): Graph {
  const nodes: Draft[] = [];
  const links: { from: string; to: string; kind: EdgeKind }[] = [];
  if (!tree.steps.has(ROOT_ID)) return { mode: opts.mode, nodes: [], edges: [], width: 0, height: 0, total: 0, shown: 0, omitted: 0 };
  const aggs = [...aggregate(tree).values()];
  const of = (k: AggregateKind) => aggs.filter((a) => a.kind === k).sort(byUse);
  nodes.push(agentNode(tree));
  let total = 0;
  let shown = 0;
  let omitted = 0;

  if (opts.mode === "aggregated") {
    let row = 0;
    for (const m of of("model")) {
      nodes.push(aggNode(m, "model", 1, row++));
      links.push({ from: ROOT_ID, to: m.id, kind: "flow" });
    }
    const tools = of("tool");
    for (const c of of("connector")) {
      nodes.push(aggNode(c, "connector", 1, row));
      links.push({ from: ROOT_ID, to: c.id, kind: "flow" });
      const mine = tools.filter((t) => (t.connector ?? BUILT_IN) === c.name);
      mine.forEach((t, i) => {
        nodes.push(aggNode(t, "toolkind", 2, row + i));
        links.push({ from: c.id, to: t.id, kind: "flow" });
      });
      row += Math.max(1, mine.length);
    }
    for (const a of of("subagent")) {
      nodes.push(aggNode(a, "subagent", 1, row++));
      links.push({ from: ROOT_ID, to: a.id, kind: "flow" });
    }
    for (const h of of("human")) {
      nodes.push(aggNode(h, "human", 1, row++));
      links.push({ from: ROOT_ID, to: h.id, kind: "flow" });
    }
    total = shown = tree.count;
    // Every model turn, call, sub-agent and request is counted in a node; a note is in none.
    for (const s of tree.steps.values()) if (s.kind === "annotation") omitted++;
  } else {
    // What the agent works with, hung under it.
    let r = 1;
    for (const a of [...of("model"), ...of("connector")]) {
      nodes.push(aggNode(a, a.kind === "model" ? "model" : "connector", 0, r++, true));
      links.push({ from: ROOT_ID, to: a.id, kind: "attach" });
    }
    const cap = Math.max(1, opts.cap ?? EXPANDED_CAP);
    const open = opts.open ?? new Set<string>();
    let nextRow = 0;
    const lane = (parentId: string, col0: number, from: string, fromKind: EdgeKind): void => {
      const parent = tree.steps.get(parentId)!;
      const kids = (s: Step) => s.children.map((id) => tree.steps.get(id)).filter((c): c is Step => !!c);
      const isItem = (s: Step) => s.kind === "llm" || s.kind === "human";
      const isCall = (s: Step) => s.kind === "tool" || s.kind === "subagent";
      const items = kids(parent).filter(isItem);
      const callsOf = (s: Step) => (s.kind === "llm" ? kids(s).filter(isCall) : []);
      /** A step with no node, and everything under it. */
      const leftOut = (s: Step) => {
        omitted += 1 + s.size;
      };
      // In the lane but not of its chain: a note about the run, a call or a result that hangs under no turn.
      for (const s of kids(parent)) if (!isItem(s)) leftOut(s);
      // The number of each model turn in this lane, counted from the lane's first turn (also past the stub).
      let turns = 0;
      const turnOf = items.map((s) => (s.kind === "llm" ? ++turns : undefined));
      const sizes = items.map((s) => 1 + callsOf(s).length);
      const all = sizes.reduce((a, b) => a + b, 0);
      total += all;
      // The latest steps that fit under the cap (always at least the last one).
      let first = items.length;
      let kept = 0;
      while (first > 0 && (kept === 0 || kept + sizes[first - 1] <= cap)) kept += sizes[--first];
      shown += kept;
      const row0 = nextRow;
      let col = col0;
      let height = 1;
      let prev: string[] = [from];
      let prevKind: EdgeKind = fromKind;
      if (first > 0) {
        const id = `more:${parentId}`;
        nodes.push({ id, kind: "more", title: `${all - kept} earlier steps`, detail: "Not drawn. Show them from the bar above the graph.", status: "ok", hidden: all - kept, col, row: row0 });
        links.push({ from, to: id, kind: fromKind });
        prev = [id];
        prevKind = "flow";
        col++;
      }
      const lanes: { id: string; col: number }[] = [];
      for (let i = first; i < items.length; i++) {
        const s = items[i];
        nodes.push(stepNode(s, col, row0, turnOf[i]));
        for (const p of prev) links.push({ from: p, to: s.id, kind: prevKind });
        prevKind = "flow";
        const calls = callsOf(s);
        // Under a drawn step but not drawn: a note on a turn or on a call, steps under a request.
        for (const c of kids(s)) if (!calls.includes(c)) leftOut(c);
        for (const c of calls) {
          const inner = c.kind === "subagent" && kids(c).some((k) => k.kind === "llm");
          // An opened sub-agent's lane counts its own; a closed one stands for what is in it.
          if (!inner) for (const k of kids(c)) leftOut(k);
        }
        if (!calls.length) {
          prev = [s.id];
          col++;
          continue;
        }
        calls.forEach((c, k) => {
          const n = stepNode(c, col + 1, row0 + k);
          if (c.kind === "subagent") {
            const inner = kids(c).some((k) => k.kind === "llm");
            n.expandable = inner;
            n.expanded = inner && open.has(c.id);
            if (n.expanded) lanes.push({ id: c.id, col: col + 2 });
          }
          nodes.push(n);
          links.push({ from: s.id, to: c.id, kind: "flow" });
        });
        height = Math.max(height, calls.length);
        prev = calls.map((c) => c.id);
        col += 2;
      }
      nextRow = Math.max(nextRow, row0 + height);
      for (const l of lanes) lane(l.id, l.col, l.id, "spawn");
    };
    lane(ROOT_ID, 1, ROOT_ID, "flow");
  }

  // Positions.
  const placed: GraphNode[] = nodes.map((n) => {
    const x = n.col * (NODE_W + GAP_X) + (n.attached ? INDENT : 0);
    return { ...n, x, y: n.row * (NODE_H + GAP_Y), w: NODE_W - (n.attached ? INDENT : 0), h: NODE_H };
  });
  const at = new Map(placed.map((n) => [n.id, n]));
  const edges: GraphEdge[] = [];
  for (const l of links) {
    const a = at.get(l.from);
    const b = at.get(l.to);
    if (!a || !b) continue;
    edges.push({ id: `${l.from}>${l.to}`, from: l.from, to: l.to, kind: l.kind, active: b.status === "streaming", path: edgePath(a, b, l.kind) });
  }
  const width = placed.reduce((m, n) => Math.max(m, n.x + n.w), 0);
  const height = placed.reduce((m, n) => Math.max(m, n.y + n.h), 0);
  return { mode: opts.mode, nodes: placed, edges, width, height, total, shown, omitted };
}

/** The path of an edge between two boxes. */
export function edgePath(a: Box, b: Box, kind: EdgeKind): string {
  if (kind === "attach") {
    // Down the agent's left edge, then into the side of what hangs under it.
    const x = a.x + 12;
    return `M ${x} ${a.y + a.h} V ${b.y + b.h / 2} H ${b.x}`;
  }
  return flowPath(a, b);
}
