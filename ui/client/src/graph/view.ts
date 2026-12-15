/**
 * What every graph canvas of the client shares, whatever it draws (a run:
 * run/graphLayout.ts; the workflow definition: settings/workflowGraph.ts):
 * the size of a box and the gaps between boxes, the path of an edge that
 * flows from one box to the next, the view (pan, zoom, fit, bring a box into
 * sight), which boxes are worth putting in the page, and where an arrow key
 * takes the keyboard. Pure.
 */

/** A node holds three lines at a size that reads at 100%: what it is, its title, and a line of detail and badges. */
export const NODE_W = 248;
export const NODE_H = 84;
export const GAP_X = 48;
export const GAP_Y = 16;

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The path of an edge that flows from the right side of one box into the left side of another. */
export function flowPath(a: Box, b: Box): string {
  const sx = a.x + a.w;
  const sy = a.y + a.h / 2;
  const ex = b.x;
  const ey = b.y + b.h / 2;
  if (sy === ey && ex >= sx) return `M ${sx} ${sy} H ${ex}`;
  const dx = Math.max(24, Math.round(Math.abs(ex - sx) / 2));
  return `M ${sx} ${sy} C ${sx + dx} ${sy}, ${ex - dx} ${ey}, ${ex} ${ey}`;
}

// ---------------------------------------------------------------------------
// The view: pan and zoom
// ---------------------------------------------------------------------------

/** The canvas is drawn at `translate(x, y) scale(scale)`. */
export interface View {
  scale: number;
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export const MIN_SCALE = 0.1;
export const MAX_SCALE = 2;
/** Fit may go below the smallest zoom a person can step to: a long chain is shown whole (as its shape), however small. */
export const FIT_MIN_SCALE = 0.01;
const clampScale = (s: number): number => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));

/** The view that shows the whole graph, never enlarged. */
export function fitView(graph: Size, viewport: Size, pad = 24): View {
  if (!(graph.width > 0) || !(graph.height > 0) || !(viewport.width > 0) || !(viewport.height > 0)) return { scale: 1, x: pad, y: pad };
  const room = (side: number): number => Math.max(1, side - 2 * pad);
  const scale = Math.max(FIT_MIN_SCALE, Math.min(1, room(viewport.width) / graph.width, room(viewport.height) / graph.height));
  // Centred when it is smaller than the viewport, from the top left corner otherwise.
  const x = Math.max(pad, (viewport.width - graph.width * scale) / 2);
  const y = Math.max(pad, (viewport.height - graph.height * scale) / 2);
  return { scale, x: Math.round(x), y: Math.round(y) };
}

/** Zoom by a factor, keeping the point (px, py) of the viewport where it is. */
export function zoomAt(v: View, factor: number, px: number, py: number): View {
  // From a fitted view smaller than the smallest zoom, zooming out stays where it is; it does not jump in.
  const scale = v.scale < MIN_SCALE ? Math.min(MAX_SCALE, Math.max(v.scale, v.scale * factor)) : clampScale(v.scale * factor);
  const k = scale / v.scale;
  return { scale, x: px - (px - v.x) * k, y: py - (py - v.y) * k };
}

/** What a wheel event asks of a canvas. */
export interface WheelInput {
  deltaX: number;
  deltaY: number;
  /** 0 pixels, 1 lines, 2 pages (WheelEvent.deltaMode). */
  deltaMode: number;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

/** The most one wheel event zooms by, either way: a fast flick of a mouse wheel does not jump across the whole range. */
const WHEEL_STEP_MAX = 1.25;

/**
 * A wheel event as a zoom factor or a pan, in pixels.
 *
 * Ctrl/Cmd + wheel (a pinch on a trackpad) always zooms. On a canvas whose
 * wheel zooms (`wheelZooms`: the run graph), the plain wheel zooms too —
 * except a sideways scroll (a trackpad's swipe) and Shift + wheel, which pan.
 * Otherwise the wheel pans (Shift turns it sideways where the browser does not).
 */
export function wheelAction(e: WheelInput, wheelZooms: boolean): { zoom: number } | { pan: { dx: number; dy: number } } {
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
  const dx = e.deltaX * unit;
  const dy = e.deltaY * unit;
  const step = (rate: number) => ({ zoom: Math.min(WHEEL_STEP_MAX, Math.max(1 / WHEEL_STEP_MAX, Math.exp(-dy * rate))) });
  if (e.ctrlKey || e.metaKey) return step(0.01);
  const sideways = Math.abs(dx) > Math.abs(dy);
  if (wheelZooms && !e.shiftKey && !sideways) return step(0.002);
  // Shift + wheel pans sideways; a browser that already turned it into deltaX is left as it is.
  if (e.shiftKey && !sideways) return { pan: { dx: dy, dy: 0 } };
  return { pan: { dx, dy } };
}

/** The view moved (not zoomed) so the box is in sight, with a margin. Unchanged when it already is. */
export function reveal(v: View, box: Box, viewport: Size, margin = 40): View {
  if (!(viewport.width > 0) || !(viewport.height > 0)) return v;
  const left = box.x * v.scale + v.x;
  const top = box.y * v.scale + v.y;
  const right = left + box.w * v.scale;
  const bottom = top + box.h * v.scale;
  let { x, y } = v;
  if (right > viewport.width - margin) x -= right - (viewport.width - margin);
  if (left + (x - v.x) < margin) x += margin - (left + (x - v.x));
  if (bottom > viewport.height - margin) y -= bottom - (viewport.height - margin);
  if (top + (y - v.y) < margin) y += margin - (top + (y - v.y));
  return x === v.x && y === v.y ? v : { scale: v.scale, x, y };
}

/** The nodes that are in sight (and a margin round it): the ones worth drawing. Everything when the viewport is not known yet. */
export function inSight<T extends Box>(nodes: readonly T[], v: View, viewport: Size | null, margin = 240): T[] {
  if (!viewport || !(viewport.width > 0) || !(viewport.height > 0)) return [...nodes];
  const x0 = (-v.x - margin) / v.scale;
  const y0 = (-v.y - margin) / v.scale;
  const x1 = (viewport.width - v.x + margin) / v.scale;
  const y1 = (viewport.height - v.y + margin) / v.scale;
  return nodes.filter((n) => n.x + n.w >= x0 && n.x <= x1 && n.y + n.h >= y0 && n.y <= y1);
}

/**
 * The nodes to put in the page: those in sight, and — wherever the canvas
 * is — the ones named in `keep` (the node that holds the keyboard focus, the
 * selected one), so that panning never takes the focus away.
 */
export function mounted<T extends Box & { id: string }>(nodes: readonly T[], v: View, viewport: Size | null, keep: readonly (string | null | undefined)[]): T[] {
  const out = inSight(nodes, v, viewport);
  if (out.length === nodes.length) return out;
  const have = new Set(out.map((n) => n.id));
  for (const id of keep) {
    if (!id || have.has(id)) continue;
    const n = nodes.find((x) => x.id === id);
    if (n) {
      out.push(n);
      have.add(id);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The keyboard
// ---------------------------------------------------------------------------

/** Where a node stands in the grid the keyboard walks. */
export interface Cell {
  id: string;
  col: number;
  row: number;
}

/** The node the keyboard starts from: the one that had the focus, else the selected one, else the first. */
export function focusStop(nodes: readonly { id: string; select?: string }[], focused: string | null, selected: string | null): string | null {
  if (focused && nodes.some((n) => n.id === focused)) return focused;
  const sel = selected ? nodes.find((n) => n.select === selected) : undefined;
  return sel?.id ?? nodes[0]?.id ?? null;
}

/**
 * Where a key takes the focus from a node (null: nowhere — the key is not
 * one of these, or there is nothing that way).
 *
 *   Right / Left   the nearest column that way that has a node, at the nearest row
 *   Down / Up      the next node in the same column; where the column ends, the nearest row that way
 *   Home / End     the first and the last node, in the order of the graph
 *
 * Every node can be reached: Left and Right visit every column that has a
 * node, and Up and Down every node of a column.
 */
export function graphKey(nodes: readonly Cell[], current: string | null, key: string): string | null {
  if (!nodes.length) return null;
  if (key === "Home") return nodes[0].id;
  if (key === "End") return nodes[nodes.length - 1].id;
  const dir = key === "ArrowRight" ? [1, 0] : key === "ArrowLeft" ? [-1, 0] : key === "ArrowDown" ? [0, 1] : key === "ArrowUp" ? [0, -1] : null;
  if (!dir) return null;
  const cur = current ? nodes.find((n) => n.id === current) : undefined;
  if (!cur) return nodes[0].id;
  const [dx, dy] = dir;
  let best: Cell | null = null;
  let bestScore: [number, number, number] | null = null;
  for (const n of nodes) {
    if (n.id === cur.id) continue;
    const dc = n.col - cur.col;
    const dr = n.row - cur.row;
    let score: [number, number, number];
    if (dx !== 0) {
      if (dc * dx <= 0) continue;
      score = [Math.abs(dc), Math.abs(dr), dr];
    } else {
      if (dr * dy <= 0) continue;
      // The same column first, then the nearest row, then the nearest column.
      score = [dc === 0 ? 0 : 1, Math.abs(dr), Math.abs(dc)];
    }
    if (!bestScore || score[0] < bestScore[0] || (score[0] === bestScore[0] && (score[1] < bestScore[1] || (score[1] === bestScore[1] && score[2] < bestScore[2])))) {
      best = n;
      bestScore = score;
    }
  }
  return best?.id ?? null;
}
