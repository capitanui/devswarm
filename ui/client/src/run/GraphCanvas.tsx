/**
 * The run as a canvas: nodes are boxes placed by graphLayout.ts, edges are SVG
 * paths, and pan and zoom are one CSS transform on the layer that holds
 * both. Drag the background to pan; the mouse wheel (or a pinch) zooms about
 * the pointer; Shift + wheel, or a sideways swipe on a trackpad, pans.
 *
 * The keyboard: the graph is one stop in the Tab order — the node that last
 * had the focus (else the selected one, else the first). From there the
 * arrow keys walk the layout (graphLayout.ts, graphKey), Home and End go to
 * the first and the last node, Enter or Space selects the node, and Tab goes
 * on to the node's lane button, then out of the graph. Shift + arrow pans,
 * + − zoom and 0 fits. On the canvas itself (clicked, not a node) the plain
 * arrow keys pan.
 *
 * Only the nodes in sight are in the page — and, wherever the canvas is, the
 * node that holds the focus and the selected one, so panning does not drop
 * the focus. A node that takes the focus from the keyboard is brought into
 * sight by panning.
 *
 * Measuring, panning, zooming and the zoom buttons are shared with the
 * workflow canvas (graph/useCanvasView.ts, graph/CanvasTools.tsx), and so are
 * the styles of the canvas and of a box (graph/graph.css).
 *
 * The focus is never left on nothing: when the node that holds it leaves the
 * graph (its lane is closed, a live run moves it out of the window drawn),
 * the focus goes to the Tab stop — for a lane closed by its own button, the
 * sub-agent's node. `takeFocus` gives the graph the focus as it appears (the
 * person switched to it with a key while the focus was in the other view).
 */
import { useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { CanvasTools } from "../graph/CanvasTools";
import { useCanvasView } from "../graph/useCanvasView";
import { Icon, STATUS_LABEL, StatusMark, type IconName } from "./bits";
import { fmtMs, fmtTokens, fmtUsd } from "./format";
import { fitView, focusStop, graphKey, mounted, reveal, type Graph, type GraphNode } from "./graphLayout";

export interface GraphCanvasProps {
  graph: Graph;
  selected: string | null;
  onSelect(id: string): void;
  /** Open or close a sub-agent's lane. */
  onToggleSub?(id: string): void;
  /** A filter is set: the steps that match stay bright. */
  matched?: ReadonlySet<string> | null;
  /** Keep the step in progress in sight. */
  follow?: boolean;
  /** The person moved the canvas themselves. */
  onMoved?(): void;
  /** The "earlier steps" stub was pressed. */
  onShowMore?(): void;
  /** Take the keyboard focus (on the Tab stop) when first drawn. */
  takeFocus?: boolean;
}

const KIND_TEXT: Record<GraphNode["kind"], string> = {
  agent: "Agent",
  model: "Model",
  connector: "Connector",
  toolkind: "Tool",
  llm: "Model turn",
  tool: "Tool call",
  subagent: "Sub-agent",
  human: "Human request",
  more: "Earlier steps",
};

/** The line above a node's title: what the node is, and where it stands in the run. */
const detailOnTop = (n: GraphNode): boolean => !!n.detail && (n.kind === "llm" || n.kind === "agent");

export function nodeKicker(n: GraphNode): string {
  if (n.kind === "llm") return n.turn !== undefined ? `Turn ${n.turn}` : "Model turn";
  if (n.kind === "tool") return n.connector ? `Tool call · ${n.connector}` : "Tool call";
  if (n.kind === "human") return n.status === "waiting" ? "Waiting on you" : "Answered by a person";
  return KIND_TEXT[n.kind];
}

function nodeLabel(n: GraphNode): string {
  const parts = [`${KIND_TEXT[n.kind]}: ${n.title}`, STATUS_LABEL[n.status]];
  if (n.turn !== undefined) parts.push(`turn ${n.turn}`);
  if (n.calls !== undefined) parts.push(`${n.calls} ${n.calls === 1 ? "call" : "calls"}`);
  if (n.errors) parts.push(`${n.errors} failed`);
  if (n.ms !== undefined) parts.push(fmtMs(n.ms));
  return parts.join(", ");
}

export function GraphCanvas({ graph, selected, onSelect, onToggleSub, matched, follow, onMoved, onShowMore, takeFocus }: GraphCanvasProps) {
  const { box, viewport, v, setView, move, zoom, fit, handlers, viewKey } = useCanvasView(graph, { onMoved, ignore: ".gn, .gc-tools", wheelZooms: true });
  const fitted = useRef<string | null>(null);
  /** The node the keyboard is on (it may be out of sight; it stays in the page). */
  const [focused, setFocused] = useState<string | null>(null);
  /** Give the keyboard focus to the stop node once it is drawn. */
  const focusNext = useRef(!!takeFocus);
  /** The node whose button holds the browser's focus now. */
  const held = useRef<string | null>(null);

  const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes]);

  // The first view of a graph (and of the other mode): all of it when it stays readable, else its beginning at a readable size.
  useEffect(() => {
    if (!viewport || !graph.nodes.length || fitted.current === graph.mode) return;
    fitted.current = graph.mode;
    const fit = fitView(graph, viewport);
    if (fit.scale >= 0.85) return setView(fit);
    // Too large to read whole: full size, at the selected step, else at the step in progress, else at the start.
    const target = graph.nodes.find((n) => n.select === selected && n.kind !== "agent") ?? [...graph.nodes].reverse().find((n) => n.status === "streaming" && !n.attached && n.kind !== "agent");
    const start = { scale: 1, x: 24, y: 24 };
    setView(target ? reveal(start, target, viewport, 80) : start);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, viewport]);

  // The selected node, and — while following — the step in progress, are kept in sight.
  const selectedNode = selected ? (graph.nodes.find((n) => n.select === selected) ?? null) : null;
  const selKey = selectedNode ? `${selectedNode.id}:${selectedNode.x}:${selectedNode.y}` : "";
  useEffect(() => {
    if (!selectedNode || !viewport) return;
    setView((cur) => (cur ? reveal(cur, selectedNode, viewport) : cur));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selKey, viewport]);
  // The Tab stop follows the selection when it is made elsewhere (the timeline, the inspector, an address).
  useEffect(() => {
    if (selectedNode) setFocused(selectedNode.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedNode?.id]);
  const stop = focusStop(graph.nodes, focused, selected);
  // The node that held the focus is gone from the graph, and the focus with it: it goes to the Tab stop.
  useEffect(() => {
    const id = held.current;
    if (!id || byId.has(id)) return;
    held.current = null;
    const now = typeof document === "undefined" ? null : document.activeElement;
    if (now && now !== document.body && !box.current?.contains(now)) return;
    focusNext.current = true;
  });
  useEffect(() => {
    if (!focusNext.current || !stop) return;
    const el = [...(box.current?.querySelectorAll<HTMLElement>("[data-node]") ?? [])].find((x) => x.dataset.node === stop)?.querySelector<HTMLElement>(".gn-main");
    if (!el) return;
    focusNext.current = false;
    el.focus({ preventScroll: true });
  });
  const active = follow ? [...graph.nodes].reverse().find((n) => n.status === "streaming" && n.kind !== "agent" && n.kind !== "model" && n.kind !== "connector") : undefined;
  const activeKey = active ? `${active.id}:${active.x}:${active.y}` : "";
  useEffect(() => {
    if (!active || !viewport) return;
    setView((cur) => (cur ? reveal(cur, active, viewport, 80) : cur));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, viewport]);

  /** Put the keyboard on a node: it becomes the Tab stop, is drawn wherever the canvas is, and is brought into sight. */
  const walkTo = (id: string) => {
    const n = byId.get(id);
    if (!n) return;
    focusNext.current = true;
    setFocused(id);
    if (viewport) move((cur) => reveal(cur, n, viewport));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const on = (e.target as HTMLElement).closest?.<HTMLElement>("[data-node]")?.dataset.node ?? null;
    // On a node the arrow keys, Home and End walk the graph; with Shift (or on the canvas itself) the arrows pan.
    if (on && !e.shiftKey) {
      const to = graphKey(graph.nodes, on, e.key);
      if (to) {
        e.preventDefault();
        if (to !== on) walkTo(to);
        return;
      }
      if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") return e.preventDefault();
    }
    viewKey(e);
  };

  const drawn = useMemo(() => {
    // The Tab stop (it may hold the focus) and the selected node stay in the page wherever the canvas is.
    const nodes = mounted(graph.nodes, v, viewport, [stop, selectedNode?.id]);
    return { nodes, ids: new Set(nodes.map((n) => n.id)) };
  }, [graph.nodes, v, viewport, selectedNode, stop]);
  /** A node took the focus: it is the Tab stop from now on, and — when the keyboard brought the focus — it is brought into sight. */
  const onNodeFocus = (e: FocusEvent<HTMLElement>, n: GraphNode) => {
    held.current = n.id;
    setFocused(n.id);
    let byKeyboard = false;
    try {
      byKeyboard = e.target.matches(":focus-visible");
    } catch {
      /* a browser without :focus-visible: the view is left where it is */
    }
    // Not for a click: moving the node under the pointer between press and release would lose the click.
    if (byKeyboard && viewport) setView((cur) => (cur ? reveal(cur, n, viewport) : cur));
  };
  /** The focus left a node that is still there: the person moved it. (A node taken out of the page does not say so.) */
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    if ((e.target as Node).isConnected) held.current = null;
  };
  const edges = graph.edges.filter((e) => drawn.ids.has(e.from) || drawn.ids.has(e.to));
  const dim = (n: GraphNode): boolean => !!matched && !!n.select && !n.select.startsWith("agg:") && n.select !== "run" && !matched.has(n.select);

  return (
    <div className="gc" ref={box} role="group" aria-label={`Run graph, ${graph.mode}: ${graph.nodes.length} nodes. On a node, the arrow keys move to the next node, Home and End to the first and the last. Shift and an arrow key pan, plus and minus zoom, zero fits.`} tabIndex={-1} {...handlers} onKeyDown={onKeyDown} onBlur={onBlur}>
      <CanvasTools scale={v.scale} onZoom={zoom} onFit={fit} />
      <div className="gc-layer" style={{ width: graph.width, height: graph.height, transform: `translate(${v.x}px, ${v.y}px) scale(${v.scale})` }}>
        <svg className="gc-edges" width={graph.width} height={graph.height} viewBox={`0 0 ${Math.max(1, graph.width)} ${Math.max(1, graph.height)}`} aria-hidden="true" focusable="false">
          {edges.map((e) => (
            <path key={e.id} d={e.path} className={`ge ge-${e.kind}${e.active ? " is-active" : ""}`} fill="none" />
          ))}
        </svg>
        {drawn.nodes.map((n) => {
          const isSel = !!n.select && n.select === selected;
          // One node is in the Tab order; the arrow keys reach the others.
          const tab = n.id === stop ? 0 : -1;
          return (
            <div key={n.id} className={`gn gn-${n.kind} gn-s-${n.status}${isSel ? " is-selected" : ""}${dim(n) ? " is-dim" : ""}`} style={{ left: n.x, top: n.y, width: n.w, height: n.h }} data-node={n.id}>
              <button
                type="button"
                className="gn-main"
                tabIndex={tab}
                onFocus={(e) => onNodeFocus(e, n)}
                aria-pressed={n.select ? isSel : undefined}
                aria-label={nodeLabel(n)}
                onClick={() => {
                  if (n.select) onSelect(n.select);
                  else if (n.kind === "more") {
                    // The stub may be gone once the earlier steps are drawn: the focus goes to the stop node then.
                    focusNext.current = true;
                    onShowMore?.();
                  }
                }}
              >
                <span className="gn-top">
                  <span className={`gn-icon rk-${n.kind}`}>
                    <Icon name={(n.kind === "more" ? "more" : n.kind) as IconName} />
                  </span>
                  <span className="gn-kicker">{nodeKicker(n)}</span>
                  {/* A turn's model and an agent's action sit beside what the node is: the line below is for its numbers. */}
                  {detailOnTop(n) && <span className="gn-meta">{n.detail}</span>}
                  <StatusMark status={n.status} compact />
                </span>
                <span className="gn-title">{n.title}</span>
                <span className="gn-sub">
                  {n.doing ? (
                    <span className="gn-doing">{n.doing}</span>
                  ) : n.calls !== undefined ? (
                    <>
                      <span className="gn-badge">
                        {n.calls} {n.kind === "model" ? (n.calls === 1 ? "turn" : "turns") : n.calls === 1 ? "call" : "calls"}
                      </span>
                      {n.ms !== undefined && n.ms > 0 && <span className="gn-badge">{fmtMs(n.ms)}</span>}
                      {n.tokens !== undefined && <span className="gn-badge">{fmtTokens(n.tokens)} tok</span>}
                      {!!n.errors && <span className="gn-badge gn-badge-err">{n.errors} failed</span>}
                    </>
                  ) : (
                    <>
                      {n.detail && !detailOnTop(n) && <span className="gn-detail">{n.detail}</span>}
                      {n.ms !== undefined && n.kind !== "more" && <span className="gn-badge" title="Duration">{fmtMs(n.ms)}</span>}
                      {n.tokens !== undefined && (n.kind === "llm" || n.kind === "subagent" || n.kind === "agent") && (
                        <span className="gn-badge" title="Tokens">
                          {fmtTokens(n.tokens)} tok
                        </span>
                      )}
                      {n.costUsd !== undefined && (
                        <span className="gn-badge" title="Cost">
                          {fmtUsd(n.costUsd)}
                        </span>
                      )}
                      {!!n.errors && n.status !== "error" && n.status !== "denied" && <span className="gn-badge gn-badge-err">{n.errors} failed</span>}
                    </>
                  )}
                </span>
              </button>
              {n.expandable && (
                <button type="button" className={`gn-expand${n.expanded ? " is-open" : ""}`} tabIndex={tab} onFocus={() => {
                    held.current = n.id;
                    setFocused(n.id);
                  }}
                  aria-expanded={!!n.expanded}
                  aria-label={`${n.expanded ? "Close" : "Open"} the lane of sub-agent ${n.title}`}
                  onClick={(e) => {
                    // The focus is on another node (inside the lane, where the click did not move it): closing the lane must not drop it, so it goes to this node.
                    const now = document.activeElement;
                    if (n.expanded && now && now !== e.currentTarget && box.current?.contains(now)) {
                      focusNext.current = true;
                      setFocused(n.id);
                    }
                    onToggleSub?.(n.id);
                  }}
                >
                  <Icon name="chevron" />
                </button>
              )}
            </div>
          );
        })}
      </div>
      {byId.size === 0 && <p className="wf-empty">Nothing to draw yet.</p>}
    </div>
  );
}
