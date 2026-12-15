/**
 * The waterfall's logic: which rows are shown (collapsed parents, a filter),
 * which of them are drawn (row windowing), where a step's bar sits on the
 * time axis, and what the arrow keys do in the tree. Pure.
 */
import { ROOT_ID, type Step, type TraceTree } from "./traceModel";

export interface Row {
  id: string;
  /** 1 = the run. */
  level: number;
  hasChildren: boolean;
  expanded: boolean;
  posInSet: number;
  setSize: number;
}

/** The rows of the tree, top to bottom. `only` (a filter): the steps that may be shown. */
export function visibleRows(tree: TraceTree, collapsed: ReadonlySet<string>, only?: ReadonlySet<string>): Row[] {
  const rows: Row[] = [];
  if (!tree.steps.has(ROOT_ID)) return rows;
  const stack: { id: string; level: number; pos: number; size: number }[] = [{ id: ROOT_ID, level: 1, pos: 1, size: 1 }];
  while (stack.length) {
    const cur = stack.pop()!;
    const s = tree.steps.get(cur.id)!;
    const kids = only ? s.children.filter((c) => only.has(c)) : s.children;
    const expanded = kids.length > 0 && !collapsed.has(cur.id);
    rows.push({ id: cur.id, level: cur.level, hasChildren: kids.length > 0, expanded, posInSet: cur.pos, setSize: cur.size });
    if (expanded) for (let i = kids.length - 1; i >= 0; i--) stack.push({ id: kids[i], level: cur.level + 1, pos: i + 1, size: kids.length });
  }
  return rows;
}

export interface RowWindow {
  /** Rows [start, end) are drawn. */
  start: number;
  end: number;
  padTop: number;
  padBottom: number;
}

/** The rows to draw for a scroll position: the ones in view and a few around them. */
export function windowRows(count: number, rowHeight: number, scrollTop: number, viewportHeight: number, overscan = 8): RowWindow {
  if (count <= 0 || rowHeight <= 0) return { start: 0, end: 0, padTop: 0, padBottom: 0 };
  const first = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const shown = Math.ceil(Math.max(viewportHeight, rowHeight) / rowHeight);
  const start = Math.max(0, Math.min(count - 1, first - overscan));
  const end = Math.min(count, Math.max(start + 1, first + shown + overscan));
  return { start, end, padTop: start * rowHeight, padBottom: (count - end) * rowHeight };
}

export interface TimeWindow {
  from: number;
  to: number;
}

/** A step's bar on the time axis, in percent of the window. Null when the step has no time or lies outside. */
export function barOf(s: Pick<Step, "startMs" | "endMs">, w: TimeWindow): { left: number; width: number } | null {
  if (s.startMs === undefined || !(w.to > w.from)) return null;
  const end = s.endMs ?? s.startMs;
  if (end < w.from || s.startMs > w.to) return null;
  const span = w.to - w.from;
  const from = Math.max(s.startMs, w.from);
  const to = Math.min(end, w.to);
  const left = ((from - w.from) / span) * 100;
  // A step with no length is still a mark.
  const width = Math.max(((to - from) / span) * 100, 0.4);
  return { left: Math.min(left, 100 - 0.4), width: Math.min(width, 100 - Math.min(left, 100 - 0.4)) };
}

/** The window narrowed (factor < 1) or widened round a point in time, kept inside the run. */
export function zoomWindow(w: TimeWindow, full: TimeWindow, factor: number, centre?: number): TimeWindow {
  const fullSpan = full.to - full.from;
  if (!(fullSpan > 0)) return full;
  const span = Math.min(fullSpan, Math.max((w.to - w.from) * factor, fullSpan / 4096));
  if (span >= fullSpan) return full;
  const c = Math.min(full.to, Math.max(full.from, centre ?? (w.from + w.to) / 2));
  let from = c - span / 2;
  from = Math.max(full.from, Math.min(from, full.to - span));
  return { from, to: from + span };
}

export interface KeyMove {
  /** The row to select. */
  select?: string;
  /** A row to open or close. */
  toggle?: { id: string; collapsed: boolean };
}

/** What a key does in the tree (the ARIA treegrid keys). */
export function treeKey(rows: readonly Row[], tree: TraceTree, current: string | null, key: string, page = 10): KeyMove {
  if (!rows.length) return {};
  const at = current ? rows.findIndex((r) => r.id === current) : -1;
  const clamp = (i: number) => rows[Math.max(0, Math.min(rows.length - 1, i))].id;
  switch (key) {
    case "ArrowDown":
      return { select: clamp(at + 1) };
    case "ArrowUp":
      return { select: clamp(at < 0 ? 0 : at - 1) };
    case "PageDown":
      return { select: clamp(at + page) };
    case "PageUp":
      return { select: clamp(at < 0 ? 0 : at - page) };
    case "Home":
      return { select: rows[0].id };
    case "End":
      return { select: rows[rows.length - 1].id };
    case "ArrowRight": {
      if (at < 0) return { select: rows[0].id };
      const r = rows[at];
      if (r.hasChildren && !r.expanded) return { toggle: { id: r.id, collapsed: false } };
      if (r.hasChildren && rows[at + 1]) return { select: rows[at + 1].id };
      return {};
    }
    case "ArrowLeft": {
      if (at < 0) return { select: rows[0].id };
      const r = rows[at];
      if (r.hasChildren && r.expanded) return { toggle: { id: r.id, collapsed: true } };
      const parent = tree.steps.get(r.id)?.parentId;
      return parent && rows.some((x) => x.id === parent) ? { select: parent } : {};
    }
    default:
      return {};
  }
}
