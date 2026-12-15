/**
 * The moving part of a graph canvas, shared by the run graph
 * (run/GraphCanvas.tsx) and the workflow canvas (settings/WorkflowCanvas.tsx):
 * the canvas is measured, and one view — `translate(x, y) scale(scale)` on
 * the layer that holds the boxes and the edges — is panned by dragging the
 * background, scrolled by the wheel, zoomed about the pointer with Ctrl/Cmd +
 * wheel (a pinch on a trackpad) — or with the plain wheel where the canvas
 * asks for it (`wheelZooms`: the run graph) — and stepped by the zoom buttons
 * and keys.
 *
 * What a canvas draws, what its first view is and what its keys do on a box
 * are its own; this holds only what is the same on both.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type KeyboardEvent, type PointerEvent, type RefObject, type SetStateAction, type UIEvent } from "react";
import { fitView, wheelAction, zoomAt, type Size, type View } from "./view";

/** A layout effect where there is a layout (a browser); a plain effect where a page is only rendered to text. */
export const useLayout = typeof document === "undefined" ? useEffect : useLayoutEffect;

/** Where a canvas stands before it has been measured. */
export const START_VIEW: View = { scale: 1, x: 24, y: 24 };

export interface CanvasViewOptions {
  /** The person moved the canvas themselves. */
  onMoved?(): void;
  /** A press on an element matching this selector does not start a pan (the boxes, the toolbar). */
  ignore: string;
  /** The plain mouse wheel zooms about the pointer; Shift + wheel and a sideways scroll pan. Else the wheel pans and Ctrl/Cmd + wheel zooms. */
  wheelZooms?: boolean;
}

export interface CanvasView {
  /** Goes on the canvas element. */
  box: RefObject<HTMLDivElement>;
  /** The canvas's size; null until it is measured. */
  viewport: Size | null;
  /** The view; null until the canvas chose its first one. */
  view: View | null;
  /** The view to draw at: `view`, or the start view. */
  v: View;
  setView: Dispatch<SetStateAction<View | null>>;
  /** Change the view as the person's own move (it is reported through `onMoved`). */
  move(next: (cur: View) => View): void;
  /** Zoom by a factor about the middle of the canvas. */
  zoom(factor: number): void;
  /** Show the whole graph. */
  fit(): void;
  /** The pointer and scroll handlers of the canvas element. */
  handlers: {
    onScroll(e: UIEvent<HTMLDivElement>): void;
    onPointerDown(e: PointerEvent<HTMLDivElement>): void;
    onPointerMove(e: PointerEvent<HTMLDivElement>): void;
    onPointerUp(e: PointerEvent<HTMLDivElement>): void;
    onPointerCancel(e: PointerEvent<HTMLDivElement>): void;
  };
  /** The keys of the view: an arrow pans, + and − zoom (unless `zoomKeys` is false), 0 fits. True when the key was one of them. */
  viewKey(e: KeyboardEvent<HTMLElement>, opts?: { zoomKeys?: boolean }): boolean;
}

export function useCanvasView(graph: Size, opts: CanvasViewOptions): CanvasView {
  const box = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<Size | null>(null);
  const [view, setView] = useState<View | null>(null);
  const drag = useRef<{ x: number; y: number; view: View; moved: boolean } | null>(null);
  const { onMoved, ignore, wheelZooms = false } = opts;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setViewport({ width: el.clientWidth, height: el.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const v = view ?? START_VIEW;

  const move = useCallback(
    (next: (cur: View) => View) => {
      setView((cur) => next(cur ?? START_VIEW));
      onMoved?.();
    },
    [onMoved],
  );

  // Wheel (view.ts, wheelAction): zoom about the pointer, or pan. Not passive, so the page does not scroll or zoom with it.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const act = wheelAction(e, wheelZooms);
      if ("zoom" in act) {
        const r = el.getBoundingClientRect();
        move((cur) => zoomAt(cur, act.zoom, e.clientX - r.left, e.clientY - r.top));
      } else move((cur) => ({ ...cur, x: cur.x - act.pan.dx, y: cur.y - act.pan.dy }));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [move, wheelZooms]);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest(ignore)) return;
    drag.current = { x: e.clientX, y: e.clientY, view: v, moved: false };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
    d.moved = true;
    move(() => ({ scale: d.view.scale, x: d.view.x + dx, y: d.view.y + dy }));
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  // The canvas moves by its transform only. A browser that scrolls the box itself to bring a focused node into sight
  // (it can, though the box hides its overflow) would shift the zoom buttons with it: the scroll is taken back.
  const onScroll = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (el.scrollLeft !== 0 || el.scrollTop !== 0) el.scrollTo(0, 0);
  };

  const zoom = (factor: number) => move((cur) => zoomAt(cur, factor, (viewport?.width ?? 800) / 2, (viewport?.height ?? 500) / 2));
  const fit = () => {
    if (viewport) move(() => fitView(graph, viewport));
  };

  const viewKey = (e: KeyboardEvent<HTMLElement>, o: { zoomKeys?: boolean } = {}): boolean => {
    const step = 60;
    const pan = (dx: number, dy: number) => move((cur) => ({ ...cur, x: cur.x + dx, y: cur.y + dy }));
    if (e.key === "ArrowLeft") pan(step, 0);
    else if (e.key === "ArrowRight") pan(-step, 0);
    else if (e.key === "ArrowUp") pan(0, step);
    else if (e.key === "ArrowDown") pan(0, -step);
    else if (o.zoomKeys !== false && (e.key === "+" || e.key === "=")) zoom(1.25);
    else if (o.zoomKeys !== false && e.key === "-") zoom(0.8);
    else if (e.key === "0") fit();
    else return false;
    e.preventDefault();
    return true;
  };

  return { box, viewport, view, v, setView, move, zoom, fit, handlers: { onScroll, onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp }, viewKey };
}
