/**
 * The workflow definition as a canvas, in the visual language of the run
 * graph: the boxes and connections workflowGraph.ts places, on the shared
 * ground that pans and zooms (graph/useCanvasView.ts, graph/graph.css).
 *
 * It is an editor. A + sits on every "hands on to" connection, before the
 * first stage and at the end of a branch: it opens a small menu of the kinds
 * a step can be, and the step is put there. A − sits on every stage. A stage
 * dragged onto a + moves there. A click on a box or on a connection selects
 * it — the page shows its settings beside the canvas.
 *
 * The keyboard: the canvas is one stop in the Tab order — the box that last
 * had the focus. From there the arrow keys walk the boxes (graph/view.ts,
 * as on the run graph), Home and End go to the first and the last, Enter
 * selects the box and moves to its settings, + (or Insert) adds a step after
 * it, Delete (or Backspace) removes it, Alt + Left / Right move it earlier
 * or later, Escape drops the selection. Tab goes on to the box's + and −.
 * Shift + arrow pans and 0 fits; on the canvas itself + and − zoom.
 *
 * It opens at a size that reads (workflowGraph.ts lays a line of the
 * lifecycle out to fit the canvas at no less than READABLE_SCALE), on the
 * lifecycle; "Automations" in its bar goes to the lane below at the same
 * size, and Fit shows all of it at once — the page lays the lifecycle out
 * again for that, so the whole canvas is used.
 *
 * It holds no stage and makes no edit itself: every change is asked of the
 * page (`onInsert`, `onRemove`, `onMove`, `onShift`), which applies it to the
 * draft through workflowModel.ts.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { CanvasGlyph, CanvasTools } from "../graph/CanvasTools";
import { useCanvasView, useLayout } from "../graph/useCanvasView";
import { fitView, focusStop, graphKey, reveal, type Size } from "../graph/view";
import { READABLE_SCALE, nodeLabel, wrapFor, type WfEdgeKind, type WfGraph, type WfHandle, type WfNode, type WfTone } from "./workflowGraph";
import type { FlowSlot, InsertKind } from "./workflowModel";

export interface WorkflowCanvasProps {
  graph: WfGraph;
  /** The selection id of the selected box or connection. */
  selected: string | null;
  /** `toPanel`: the keyboard selected it — the focus goes on to its settings. */
  onSelect(select: string | null, opts?: { toPanel?: boolean }): void;
  onInsert(at: FlowSlot, kind: InsertKind): void;
  onRemove(stageId: string): void;
  /** A stage was dropped on a +. */
  onMove(stageId: string, at: FlowSlot): void;
  /** Move a stage one step earlier (-1) or later (+1). */
  onShift(stageId: string, by: -1 | 1): void;
  /** Put the keyboard on the box with this selection id (`n` changes with every request). */
  focus?: { select: string; n: number } | null;
  /** Nothing can be edited (the definition is being saved). */
  disabled?: boolean;
  /** The canvas was measured: its width (the page lays the lifecycle out to fit it). */
  onWidth?(width: number): void;
  /**
   * A view was asked for in the bar: the lifecycle or the Automations lane at the size that reads, or all of it
   * (`size` is the room there is). The page may lay the lifecycle out again for it; the canvas then shows it.
   */
  onView?(view: CanvasViewKind, size: Size): void;
  /** How much of the canvas something lies over (the settings panel): a box is brought into sight in what is left. */
  inset?: { right: number; bottom: number };
  /** Changes when the definition was replaced as a whole (a template was loaded): the canvas opens again. */
  resetKey?: number;
}

export type CanvasViewKind = "read" | "automations" | "fit";

const glyph = (d: ReactNode) => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {d}
  </svg>
);

/** What kind of box it is, as a sign beside its kind's name. */
const TONE_ICON: Record<WfTone, ReactNode> = {
  agent: glyph(
    <>
      <path d="M8 1.5 13.5 4.75v6.5L8 14.5 2.5 11.25v-6.5z" />
      <circle cx="8" cy="8" r="1.75" />
    </>,
  ),
  idle: glyph(<path d="M8 1.5 13.5 4.75v6.5L8 14.5 2.5 11.25v-6.5z" strokeDasharray="2 2" />),
  gate: glyph(
    <>
      <path d="M8 1.75 14.25 8 8 14.25 1.75 8z" />
      <path d="m5.75 8 1.75 1.75 3-3.25" />
    </>,
  ),
  question: glyph(
    <>
      <path d="M3 2.5h10v8H8.5L5.5 13.5v-3H3z" />
      <path d="M6.75 5.5a1.25 1.25 0 1 1 1.75 1.15c-.3.15-.5.4-.5.85" />
      <path d="M8 8.9v.01" />
    </>,
  ),
  wait: glyph(
    <>
      <path d="M4 2.5h8M4 13.5h8" />
      <path d="M5 2.5c0 3 3 3.5 3 5.5s-3 2.5-3 5.5M11 2.5c0 3-3 3.5-3 5.5s3 2.5 3 5.5" />
    </>,
  ),
  end: glyph(
    <>
      <path d="M4 14V2.5" />
      <path d="M4 3h8l-1.75 2.75L12 8.5H4" />
    </>,
  ),
  job: glyph(
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 4.75V8l2.25 1.5" />
    </>,
  ),
  decision: glyph(
    <>
      <path d="M8 1.75 14.25 8 8 14.25 1.75 8z" />
      <path d="M8 5.5v3M8 10.6v.01" />
    </>,
  ),
};

const MARK = {
  ok: glyph(<path d="m3 8.5 3.25 3.25L13 4.75" />),
  error: glyph(
    <>
      <path d="M8 2 14.5 13.5h-13z" />
      <path d="M8 6.5v3M8 11.6v.01" />
    </>,
  ),
};

const INSERT_TEXT: Record<InsertKind, { label: string; hint: string }> = {
  agent: { label: "Agent", hint: "An agent works the step" },
  gate: { label: "Approval Gate", hint: "You approve or reject" },
  question: { label: "Questions", hint: "Waits for your answers" },
  wait: { label: "Wait", hint: "For your sign-off, or merged pull requests" },
};

const MARKER: Record<WfEdgeKind | "sel" | "err", string> = { next: "wfa-next", back: "wfa-back", reject: "wfa-reject", answer: "wfa-answer", chain: "wfa-chain", drive: "wfa-drive", sel: "wfa-sel", err: "wfa-err" };

/** A + within this distance (in the layer's own pixels) of a dragged stage takes it. */
const DROP_REACH = 110;

export function WorkflowCanvas({ graph, selected, onSelect, onInsert, onRemove, onMove, onShift, focus, disabled, onWidth, onView, inset, resetKey }: WorkflowCanvasProps) {
  const { box, viewport: measured, v, setView, move, zoom, handlers, viewKey } = useCanvasView(graph, { ignore: ".gn, .gc-tools, .wfc-plus, .wfc-edge-label, .wfc-menu, .wfe-hit" });
  const fitted = useRef<string | null>(null);
  /** The view the canvas was last asked to show; `n` changes with every request. */
  const [want, setWant] = useState<{ view: CanvasViewKind; n: number }>({ view: "read", n: 0 });
  const insetRight = Math.max(0, inset?.right ?? 0);
  const insetBottom = Math.max(0, inset?.bottom ?? 0);
  /** The part of the canvas nothing lies over: where a box is brought into sight. */
  const viewport = useMemo<Size | null>(() => (measured ? { width: Math.max(120, measured.width - insetRight), height: Math.max(120, measured.height - insetBottom) } : null), [measured, insetRight, insetBottom]);
  /** The box the keyboard is on. */
  const [focused, setFocused] = useState<string | null>(null);
  /** The focus is to be put on a box once it is drawn: that box, or — true — the one the keyboard starts from. */
  const focusNext = useRef<string | boolean>(false);
  const held = useRef<string | null>(null);
  /** The menu of a +: which kind of step to put there. */
  const [menu, setMenu] = useState<WfHandle | null>(null);
  const menuEl = useRef<HTMLDivElement>(null);
  /** Where the menu is, in the window; null until it is measured. */
  const [menuAt, setMenuAt] = useState<{ left: number; top: number } | null>(null);
  /** A stage being dragged: where the pointer is (in the layer), and the + it would drop on. */
  const [drag, setDrag] = useState<{ node: string; x: number; y: number; over: string | null } | null>(null);
  const press = useRef<{ node: WfNode; x: number; y: number; active: boolean } | null>(null);
  const noClick = useRef(false);

  const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes]);
  const selectedNode = selected ? (graph.nodes.find((n) => n.select === selected) ?? null) : null;
  const stop = focusStop(graph.nodes, focused, selected);

  const width = measured?.width;
  useEffect(() => {
    if (width) onWidth?.(width);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [width]);

  const show = (view: CanvasViewKind) => {
    setWant((w) => ({ view, n: w.n + 1 }));
    if (measured) onView?.(view, { width: Math.max(120, measured.width - insetRight), height: Math.max(120, measured.height - insetBottom) });
  };
  // A template was loaded: the canvas opens again, on the lifecycle.
  const firstReset = useRef(resetKey);
  useEffect(() => {
    if (firstReset.current === resetKey) return;
    firstReset.current = resetKey;
    show("read");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  // The view the canvas shows when it opens, and when one is asked for:
  //   read          the lifecycle from its top, at full size where a line of it fits the canvas and never smaller
  //                 than the size that still reads (the page lays the lines out for exactly that);
  //   automations   the lane below it, at the same size;
  //   fit           all of it.
  // Taken once per request and per layout: the page lays the lifecycle out again when the canvas is measured and when
  // all of it is to be shown. An edit, and a panel that opens, leave the view where it is.
  useEffect(() => {
    if (!measured || !viewport || !graph.nodes.length) return;
    if (want.view !== "fit" && onWidth && graph.wrap !== wrapFor(measured.width)) return;
    const key = `${want.n}:${graph.wrap ?? 0}`;
    if (fitted.current === key) return;
    fitted.current = key;
    if (want.view === "fit") return setView(fitView(graph, viewport, 16));
    const scale = Math.max(READABLE_SCALE, Math.min(1, measured.width / Math.max(1, graph.lifecycleWidth)));
    setView({ scale, x: 0, y: want.view === "automations" && graph.automationsY !== undefined ? 12 - graph.automationsY * scale : 12 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, measured, want]);

  // The selected box is kept in sight.
  const selKey = selectedNode ? `${selectedNode.id}:${selectedNode.x}:${selectedNode.y}` : "";
  useEffect(() => {
    if (!selectedNode || !viewport) return;
    setView((cur) => (cur ? reveal(cur, selectedNode, viewport) : cur));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selKey, viewport]);

  // The page asks for the keyboard to be put on a box (a new step, a problem that was clicked).
  const asked = focus ? `${focus.select}:${focus.n}` : "";
  useEffect(() => {
    if (!focus) return;
    const n = graph.nodes.find((x) => x.select === focus.select);
    if (!n) return;
    focusNext.current = n.id;
    setFocused(n.id);
    if (viewport) setView((cur) => (cur ? reveal(cur, n, viewport) : cur));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked]);

  // The box that held the focus is gone (removed, undone): the focus goes to the Tab stop instead of nowhere.
  useEffect(() => {
    const id = held.current;
    if (!id || byId.has(id)) return;
    held.current = null;
    const now = typeof document === "undefined" ? null : document.activeElement;
    if (now && now !== document.body && !box.current?.contains(now)) return;
    focusNext.current = true;
  });
  useEffect(() => {
    const want = focusNext.current === true ? stop : focusNext.current;
    if (!want) return;
    const el = [...(box.current?.querySelectorAll<HTMLElement>("[data-node]") ?? [])].find((x) => x.dataset.node === want)?.querySelector<HTMLElement>(".gn-main");
    if (!el) return;
    focusNext.current = false;
    el.focus({ preventScroll: true });
  });

  // The menu is placed in the window, not in the canvas: under its + where there is room, over it where there is not —
  // the canvas may reach below the fold, and a menu nobody sees is no menu. A + out of sight is scrolled to first.
  useLayout(() => {
    if (!menu) return setMenuAt(null);
    const plus = [...(box.current?.querySelectorAll<HTMLElement>("[data-handle]") ?? [])].find((x) => x.dataset.handle === menu.id);
    const place = () => {
      const m = menuEl.current;
      if (!plus || !m) return;
      const r = plus.getBoundingClientRect();
      const w = m.offsetWidth;
      const h = m.offsetHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const under = r.bottom + 6;
      const top = under + h <= vh - 8 ? under : r.top - 6 - h >= 8 ? r.top - 6 - h : Math.max(8, vh - h - 8);
      setMenuAt({ left: Math.round(Math.max(8, Math.min(vw - w - 8, r.left + r.width / 2 - 16))), top: Math.round(top) });
    };
    if (plus) {
      const r = plus.getBoundingClientRect();
      if (r.top < 0 || r.bottom > window.innerHeight) plus.scrollIntoView({ block: "nearest" });
    }
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu, v.x, v.y, v.scale]);
  // It takes the focus once it is placed (it is in the window then: nothing has to scroll), and closes on a press anywhere else.
  const placedMenu = !!menu && !!menuAt;
  useEffect(() => {
    if (placedMenu && !menuEl.current?.contains(document.activeElement)) menuEl.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
  }, [placedMenu, menu]);
  useEffect(() => {
    if (!menu) return;
    const away = (e: Event) => {
      if (!menuEl.current?.contains(e.target as Node)) setMenu(null);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [menu]);

  const walkTo = (id: string) => {
    const n = byId.get(id);
    if (!n) return;
    focusNext.current = true;
    setFocused(id);
    if (viewport) move((cur) => reveal(cur, n, viewport));
  };
  /** The + a box's own key opens: the one after it, else the one it owns. */
  const plusOf = (n: WfNode): WfHandle | undefined => graph.handles.find((h) => h.owner === n.id && h.at.from === n.stageId) ?? graph.handles.find((h) => h.owner === n.id);
  const closeMenu = (refocus: boolean) => {
    const owner = menu?.owner;
    setMenu(null);
    if (!refocus) return;
    if (owner && byId.has(owner)) walkTo(owner);
    else box.current?.querySelector<HTMLElement>(".wfc-plus")?.focus({ preventScroll: true });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey) return;
    if ((e.target as HTMLElement).closest(".wfc-menu")) return;
    const on = (e.target as HTMLElement).closest?.<HTMLElement>("[data-node]")?.dataset.node ?? null;
    const node = on ? byId.get(on) : undefined;
    if (node && e.altKey) {
      if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && node.stageId !== undefined && !disabled) {
        e.preventDefault();
        focusNext.current = true;
        onShift(node.stageId, e.key === "ArrowLeft" ? -1 : 1);
      }
      return;
    }
    if (e.altKey) return;
    if (node && !e.shiftKey) {
      const to = graphKey(graph.nodes, node.id, e.key);
      if (to) {
        e.preventDefault();
        if (to !== node.id) walkTo(to);
        return;
      }
      if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") return e.preventDefault();
    }
    if (node && !disabled && (e.key === "+" || e.key === "Insert")) {
      const h = plusOf(node);
      if (h) {
        e.preventDefault();
        setMenu(h);
      }
      return;
    }
    if (node && !disabled && node.stageId !== undefined && (e.key === "Delete" || e.key === "Backspace") && (e.target as HTMLElement).closest(".gn-main")) {
      e.preventDefault();
      // The focus goes to the box before it once it is gone.
      const before = graph.edges.find((x) => x.to === node.id && x.kind === "next")?.from;
      if (before) setFocused(before);
      onRemove(node.stageId);
      return;
    }
    if (e.key === "Escape") {
      if (selected) onSelect(null);
      return;
    }
    if (e.key === "0") {
      e.preventDefault();
      return show("fit");
    }
    viewKey(e, { zoomKeys: !node });
  };

  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(menuEl.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      items[(at + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      items[e.key === "Home" ? 0 : items.length - 1]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    } else if (e.key === "Tab") closeMenu(false);
  };

  const onNodeFocus = (e: FocusEvent<HTMLElement>, n: WfNode) => {
    held.current = n.id;
    setFocused(n.id);
    let byKeyboard = false;
    try {
      byKeyboard = e.target.matches(":focus-visible");
    } catch {
      /* a browser without :focus-visible: the view is left where it is */
    }
    if (byKeyboard && viewport) setView((cur) => (cur ? reveal(cur, n, viewport) : cur));
  };
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    if ((e.target as Node).isConnected) held.current = null;
  };

  // ---- Dragging a stage onto a + ----------------------------------------------------
  const inLayer = (e: PointerEvent<HTMLElement>): { x: number; y: number } => {
    const r = box.current?.getBoundingClientRect();
    return { x: (e.clientX - (r?.left ?? 0) - v.x) / v.scale, y: (e.clientY - (r?.top ?? 0) - v.y) / v.scale };
  };
  /** The + a dragged stage would drop on: the nearest within reach that is not one of its own connections. */
  const dropAt = (n: WfNode, x: number, y: number): WfHandle | undefined => {
    let best: WfHandle | undefined;
    let bestD = DROP_REACH;
    for (const h of graph.handles) {
      if (h.at.from === n.stageId || h.at.to === n.stageId) continue;
      const d = Math.hypot(h.x - x, h.y - y);
      if (d < bestD) (best = h), (bestD = d);
    }
    return best;
  };
  const onNodeDown = (e: PointerEvent<HTMLDivElement>, n: WfNode) => {
    if (disabled || e.button !== 0 || n.stageId === undefined || (e.target as HTMLElement).closest(".wfn-remove")) return;
    press.current = { node: n, x: e.clientX, y: e.clientY, active: false };
  };
  const onNodeMove = (e: PointerEvent<HTMLDivElement>) => {
    const p = press.current;
    if (!p) return;
    if (!p.active) {
      if (Math.abs(e.clientX - p.x) + Math.abs(e.clientY - p.y) < 6) return;
      p.active = true;
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }
    const at = inLayer(e);
    setDrag({ node: p.node.id, x: at.x, y: at.y, over: dropAt(p.node, at.x, at.y)?.id ?? null });
  };
  const onNodeUp = (e: PointerEvent<HTMLDivElement>) => {
    const p = press.current;
    press.current = null;
    if (!p?.active) return;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    const at = inLayer(e);
    const target = e.type === "pointercancel" ? undefined : dropAt(p.node, at.x, at.y);
    setDrag(null);
    // The press ends on the box it began on: that is a drop, not a click.
    noClick.current = true;
    setTimeout(() => (noClick.current = false), 0);
    if (target && p.node.stageId !== undefined) {
      focusNext.current = true;
      setFocused(p.node.id);
      onMove(p.node.stageId, target.at);
    }
  };

  const dragged = drag ? byId.get(drag.node) : undefined;
  const stages = graph.nodes.filter((n) => n.kind === "stage").length;

  return (
    <div
      className={`gc wfc${drag ? " is-dragging" : ""}`}
      ref={box}
      role="group"
      aria-label={`Workflow canvas: ${stages} ${stages === 1 ? "stage" : "stages"}. On a box, the arrow keys move to the next box, Enter opens its settings, plus adds a step after it, Delete removes it, Alt and Left or Right move it earlier or later. Shift and an arrow key pan, zero fits.`}
      tabIndex={-1}
      style={{ "--wfc-inset-right": `${insetRight}px` } as CSSProperties}
      {...handlers}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
    >
      <CanvasTools scale={v.scale} onZoom={zoom} onFit={() => show("fit")}>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => show("read")} title="The lifecycle, at the size that reads">
          Lifecycle
        </button>
        {graph.automationsY !== undefined && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => show("automations")} title="The agents, jobs and decisions beside the lifecycle, at the size that reads">
            Automations
          </button>
        )}
        <span className="gc-tools-sep" aria-hidden="true" />
      </CanvasTools>
      <div className="gc-layer" style={{ width: graph.width, height: graph.height, transform: `translate(${v.x}px, ${v.y}px) scale(${v.scale})` }}>
        <svg className="gc-edges wfc-edges" width={graph.width} height={graph.height} viewBox={`0 0 ${Math.max(1, graph.width)} ${Math.max(1, graph.height)}`} focusable="false">
          <defs>
            {Object.values(MARKER).map((id) => (
              <marker key={id} id={id} className={id} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0.5 0.5 7.5 4 0.5 7.5z" />
              </marker>
            ))}
          </defs>
          {graph.edges.map((e) => {
            const isSel = !!e.select && e.select === selected;
            return (
              <g key={e.id}>
                <path d={e.path} className={`ge wfe wfe-${e.kind}${isSel ? " is-selected" : ""}${e.problem ? " is-error" : ""}${e.quiet ? " is-quiet" : ""}`} fill="none" markerEnd={`url(#${isSel ? MARKER.sel : e.problem ? MARKER.err : MARKER[e.kind]})`} aria-hidden="true" />
                {e.select && <path d={e.path} className="wfe-hit" fill="none" data-edge={e.select} onClick={() => onSelect(e.select as string)} aria-hidden="true" />}
              </g>
            );
          })}
        </svg>
        {graph.captions.map((c) => (
          <div key={c.id} className={`wfc-caption wfc-caption-${c.level}`} style={{ left: c.x, top: c.y }}>
            {c.text}
          </div>
        ))}
        {graph.refs.map((r) => (
          <div key={r.id} className="wfc-ref" style={{ left: r.x, top: r.y, width: r.w, height: r.h }}>
            {r.text}
          </div>
        ))}
        {graph.nodes.map((n) => {
          const isSel = n.select === selected;
          const tab = n.id === stop ? 0 : -1;
          return (
            <div
              key={n.id}
              className={`gn wfn wfn-${n.tone}${n.compact ? " wfn-compact" : ""}${isSel ? " is-selected" : ""}${n.errors.length ? " is-error" : n.warnings.length ? " is-warn" : ""}${n.quiet ? " is-quiet" : ""}${drag?.node === n.id ? " is-moving" : ""}`}
              style={{ left: n.x, top: n.y, width: n.w, height: n.h }}
              data-node={n.id}
              data-select={n.select}
              onPointerDown={(e) => onNodeDown(e, n)}
              onPointerMove={onNodeMove}
              onPointerUp={onNodeUp}
              onPointerCancel={onNodeUp}
            >
              <button
                type="button"
                className="gn-main"
                tabIndex={tab}
                aria-pressed={isSel}
                aria-label={nodeLabel(n)}
                onFocus={(e) => onNodeFocus(e, n)}
                onClick={(e) => {
                  if (noClick.current) return;
                  // A click the keyboard made (Enter, Space) goes on to the settings.
                  onSelect(n.select, { toPanel: e.detail === 0 });
                }}
              >
                {n.compact ? (
                  <span className="gn-top">
                    <span className="gn-icon">{TONE_ICON[n.tone]}</span>
                    <span className="gn-title">{n.title}</span>
                    {!!n.items && <span className="gn-badge">{n.items}</span>}
                  </span>
                ) : (
                  <>
                    <span className="gn-top">
                      <span className="gn-icon">{TONE_ICON[n.tone]}</span>
                      <span className="gn-kicker">{n.kicker}</span>
                      {!!n.items && (
                        <span className="gn-badge wfn-here" title="Work items in this stage now">
                          {n.items} here
                        </span>
                      )}
                      <span className="wfn-badges">
                        {n.badges.filter((b) => b.lead).map((b) => (
                          <span key={b.text} className={`gn-badge wfn-badge-${b.tone}`} title={b.title}>
                            {b.text}
                          </span>
                        ))}
                      </span>
                      {n.errors.length > 0 ? (
                        <span className="wfn-mark is-error" title={n.errors.join("\n")}>
                          {MARK.error}
                          {n.errors.length}
                        </span>
                      ) : n.warnings.length > 0 ? (
                        <span className="wfn-mark is-warn" title={n.warnings.join("\n")}>
                          {MARK.error}
                          {n.warnings.length}
                        </span>
                      ) : n.kind === "stage" ? (
                        <span className="wfn-mark is-ok" title="Nothing is wrong with this stage">
                          {MARK.ok}
                        </span>
                      ) : null}
                    </span>
                    <span className={`gn-title${n.titleLines && n.titleLines > 1 ? " wfn-two" : ""}`} title={n.kind === "auto" ? n.title : undefined}>
                      {n.title}
                    </span>
                    <span className="gn-sub">
                      {n.detail && (
                        <span className={`gn-detail${n.mono ? "" : " wfn-words"}${n.detailLines && n.detailLines > 1 ? " wfn-two" : ""}`} title={n.detail}>
                          {n.detail}
                        </span>
                      )}
                      {n.badges.filter((b) => !b.lead).map((b) => (
                        <span key={b.text} className={`gn-badge wfn-badge-${b.tone}`} title={b.title}>
                          {b.text}
                        </span>
                      ))}
                    </span>
                  </>
                )}
              </button>
              {n.kind === "stage" && n.stageId !== undefined && (
                <button type="button" className="wfn-remove" tabIndex={tab} disabled={disabled} aria-label={`Remove ${n.title}`} title="Remove this step" onClick={() => onRemove(n.stageId as string)}>
                  {CanvasGlyph.minus}
                </button>
              )}
            </div>
          );
        })}
        {graph.edges
          .filter((e) => e.label && e.select)
          .map((e) => (
            <button key={`l:${e.id}`} type="button" className={`wfc-edge-label wfc-edge-${e.kind}${e.select === selected ? " is-selected" : ""}${e.problem ? " is-error" : ""}`} style={{ left: e.mid.x, top: e.mid.y }} tabIndex={-1} aria-pressed={e.select === selected} aria-label={`${e.words}. Connection settings.`} onClick={() => onSelect(e.select as string)}>
              {e.label}
            </button>
          ))}
        {graph.handles.map((h) => (
          <button
            key={h.id}
            type="button"
            className={`wfc-plus${drag?.over === h.id ? " is-drop" : ""}${menu?.id === h.id ? " is-open" : ""}`}
            style={{ left: h.x, top: h.y }}
            tabIndex={h.owner === stop && h.at.from !== null ? 0 : -1}
            disabled={disabled}
            aria-haspopup="menu"
            aria-expanded={menu?.id === h.id}
            aria-label={h.label}
            title={h.label}
            data-handle={h.id}
            onClick={() => setMenu(menu?.id === h.id ? null : h)}
          >
            {CanvasGlyph.plus}
          </button>
        ))}
        {drag && dragged && (
          <div className="wfc-ghost" style={{ left: drag.x, top: drag.y }} aria-hidden="true">
            {drag.over ? `Move ${dragged.title} here` : `Drop ${dragged.title} on a +`}
          </div>
        )}
      </div>
      {menu && (
        <div className="wfc-menu" ref={menuEl} role="menu" aria-label={menu.label} style={menuAt ?? { left: 0, top: 0, visibility: "hidden" }} onKeyDown={onMenuKey}>
          <div className="wfc-menu-title">{menu.at.from === null && menu.at.to === null ? "The First Step" : "Add A Step"}</div>
          {(["agent", "gate", "question", "wait"] as const)
            .filter((k) => k !== "question" || menu.at.from !== null)
            .map((k) => (
              <button
                key={k}
                type="button"
                role="menuitem"
                className="wfc-menu-item"
                data-kind={k}
                onClick={() => {
                  const at = menu.at;
                  setMenu(null);
                  onInsert(at, k);
                }}
              >
                <span className={`gn-icon wfi-${k}`}>{TONE_ICON[k]}</span>
                <span className="wfc-menu-text">
                  <strong>{INSERT_TEXT[k].label}</strong>
                  <span>{INSERT_TEXT[k].hint}</span>
                </span>
              </button>
            ))}
          {menu.edge && (
            <button
              type="button"
              role="menuitem"
              className="wfc-menu-item wfc-menu-more"
              onClick={() => {
                const select = graph.edges.find((x) => x.id === menu.edge)?.select;
                setMenu(null);
                if (select) onSelect(select, { toPanel: true });
              }}
            >
              <span className="wfc-menu-text">
                <strong>Connection Settings</strong>
                <span>Where it leads; point it elsewhere</span>
              </span>
            </button>
          )}
        </div>
      )}
      {graph.nodes.length === 0 && <p className="wf-empty">Nothing to draw yet.</p>}
    </div>
  );
}
