/**
 * The waterfall: the run's steps as a tree, each with a bar on a shared time
 * axis, its duration, tokens and cost (rolled up to parents). An ARIA
 * treegrid — one row has the focus, the arrow keys move it, Right and Left
 * open and close a parent — and the accessible equivalent of the graph.
 *
 * Only the rows in view are in the page (rows.ts, windowRows), so a
 * run of thousands of steps scrolls like a short one.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Icon, KIND_LABEL, Marked, STATUS_LABEL, StatusMark } from "./bits";
import { fmtCost, fmtMs, fmtTokens } from "./format";
import { stepDuration, type TraceTree } from "./traceModel";
import { barOf, treeKey, windowRows, zoomWindow, type Row, type TimeWindow } from "./rows";

/** After layout in the browser; a plain effect where there is no layout (a static render). */
const useLayout = typeof window === "undefined" ? useEffect : useLayoutEffect;

export const ROW_HEIGHT = 32;
/** The height assumed before the page is measured (and where nothing measures: a static render). */
const DEFAULT_VIEWPORT = 640;

export interface WaterfallProps {
  tree: TraceTree;
  rows: Row[];
  selected: string | null;
  onSelect(id: string): void;
  onToggle(id: string, collapsed: boolean): void;
  /** The steps a search matches (marked), and its words. */
  matched?: ReadonlySet<string>;
  query?: string;
  /** Keep the latest row in view as rows are added. */
  follow?: boolean;
  /** The person scrolled away from the end. */
  onLeaveEnd?(): void;
  /** Take the keyboard focus (on the selected row, else the first in view) when first drawn. */
  takeFocus?: boolean;
}

export function Waterfall({ tree, rows, selected, onSelect, onToggle, matched, query, follow, onLeaveEnd, takeFocus }: WaterfallProps) {
  const body = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(DEFAULT_VIEWPORT);
  const full: TimeWindow = useMemo(() => ({ from: tree.startMs ?? 0, to: Math.max(tree.endMs ?? 0, (tree.startMs ?? 0) + 1) }), [tree.startMs, tree.endMs]);
  /** Null = the whole run (it grows with a live run). */
  const [zoom, setZoom] = useState<TimeWindow | null>(null);
  const win = zoom ?? full;
  /** A scroll the page made itself is not the person leaving the end. */
  const auto = useRef(false);
  /** Move the keyboard focus to the selected row once it is drawn. */
  const focusNext = useRef(!!takeFocus);

  useEffect(() => {
    const el = body.current;
    if (!el) return;
    const measure = () => setHeight(el.clientHeight || DEFAULT_VIEWPORT);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const w = windowRows(rows.length, ROW_HEIGHT, scrollTop, height);
  const index = useMemo(() => new Map(rows.map((r, i) => [r.id, i])), [rows]);

  const scrollTo = useCallback((top: number) => {
    const el = body.current;
    if (!el) return;
    const before = el.scrollTop;
    el.scrollTop = top;
    // Only a scroll that moved something raises a scroll event to be told apart from the person's.
    auto.current = el.scrollTop !== before;
    setScrollTop(el.scrollTop);
  }, []);

  // Following a live run: the last row stays in view.
  useEffect(() => {
    if (follow) scrollTo(rows.length * ROW_HEIGHT);
  }, [follow, rows.length, scrollTo]);

  // The selected row is brought into view (it may have been chosen in the graph, or by an address).
  const shownFor = useRef<string | null>(null);
  useLayout(() => {
    const el = body.current;
    const i = selected ? index.get(selected) : undefined;
    // Once per selection: afterwards the person may scroll away from it, and new rows of a live run do not pull it back.
    if (!el || i === undefined || shownFor.current === selected) return;
    shownFor.current = selected;
    const top = i * ROW_HEIGHT;
    if (top < el.scrollTop) scrollTo(top);
    else if (top + ROW_HEIGHT > el.scrollTop + el.clientHeight) scrollTo(top + ROW_HEIGHT - el.clientHeight);
  }, [selected, index, scrollTo]);
  useLayout(() => {
    if (!focusNext.current) return;
    // The selected row; where it is not among the rows (an aggregate of the graph, a filter), the first row in view.
    const id = selected && index.has(selected) ? selected : rows[w.start]?.id;
    if (!id) return void (focusNext.current = false);
    const row = body.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`);
    if (row) {
      focusNext.current = false;
      row.focus({ preventScroll: true });
    }
  });

  const onScroll = () => {
    const el = body.current;
    if (!el) return;
    setScrollTop(el.scrollTop);
    if (auto.current) {
      auto.current = false;
      return;
    }
    if (follow && el.scrollHeight - el.scrollTop - el.clientHeight > ROW_HEIGHT * 2) onLeaveEnd?.();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const move = treeKey(rows, tree, selected, e.key, Math.max(1, Math.floor(height / ROW_HEIGHT) - 1));
    if (!move.select && !move.toggle) return;
    e.preventDefault();
    if (move.toggle) onToggle(move.toggle.id, move.toggle.collapsed);
    if (move.select) {
      focusNext.current = true;
      onSelect(move.select);
    }
  };

  const centre = selected ? tree.steps.get(selected) : undefined;
  const zoomBy = (factor: number) => {
    const c = centre?.startMs !== undefined ? (centre.startMs + (centre.endMs ?? centre.startMs)) / 2 : undefined;
    const next = zoomWindow(win, full, factor, c);
    setZoom(next.from === full.from && next.to === full.to ? null : next);
  };
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => ({ at: f * 100, label: fmtMs(win.from + f * (win.to - win.from) - full.from) }));
  // The row that takes Tab: the selected one when it is drawn, else the first drawn.
  const tabRow = selected && index.has(selected) && index.get(selected)! >= w.start && index.get(selected)! < w.end ? selected : rows[w.start]?.id;

  return (
    <div className="wf" role="treegrid" aria-label="Run timeline: steps, time, tokens and cost" aria-rowcount={rows.length + 1} aria-colcount={5} aria-multiselectable={false} onKeyDown={onKeyDown}>
      <div className="wf-row wf-head" role="row" aria-rowindex={1}>
        <div className="wf-cell wf-name" role="columnheader">
          Step
          {/* Beside the column's name, not over the axis: the tick labels stay readable however narrow the axis is. */}
          <span className="wf-zoom" role="group" aria-label="Time axis">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => zoomBy(2)} disabled={!zoom} aria-label="Zoom the time axis out">
              <Icon name="minus" />
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => zoomBy(0.5)} aria-label="Zoom the time axis in">
              <Icon name="plus" />
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setZoom(null)} disabled={!zoom} aria-label="Fit the whole run on the time axis">
              <Icon name="fit" />
            </button>
          </span>
        </div>
        <div className="wf-cell wf-time" role="columnheader">
          <span className="sr-only">Timeline</span>
          <span className="wf-ticks" aria-hidden="true">
            {ticks.map((t) => (
              <span key={t.at} className="wf-tick" style={{ left: `${t.at}%` }}>
                {t.label}
              </span>
            ))}
          </span>
        </div>
        <div className="wf-cell wf-num" role="columnheader">
          Duration
        </div>
        <div className="wf-cell wf-num" role="columnheader">
          Tokens
        </div>
        <div className="wf-cell wf-num" role="columnheader">
          Cost
        </div>
      </div>
      <div className="wf-body" role="rowgroup" ref={body} onScroll={onScroll}>
        {w.padTop > 0 && <div style={{ height: w.padTop }} role="presentation" />}
        {rows.slice(w.start, w.end).map((r, k) => {
          const s = tree.steps.get(r.id);
          if (!s) return null;
          const bar = barOf(s, win);
          const isSel = r.id === selected;
          const hit = matched?.has(r.id);
          return (
            <div
              key={r.id}
              className={`wf-row wf-k-${s.kind} wf-s-${s.status}${isSel ? " is-selected" : ""}${hit ? " is-hit" : ""}`}
              role="row"
              aria-level={r.level}
              aria-posinset={r.posInSet}
              aria-setsize={r.setSize}
              aria-rowindex={w.start + k + 2}
              aria-selected={isSel}
              aria-expanded={r.hasChildren ? r.expanded : undefined}
              tabIndex={r.id === tabRow ? 0 : -1}
              data-row={r.id}
              onClick={() => onSelect(r.id)}
              onFocus={() => {
                if (!isSel && !selected) onSelect(r.id);
              }}
            >
              <div className="wf-cell wf-name" role="gridcell" style={{ paddingLeft: 8 + (r.level - 1) * 16 }}>
                {r.hasChildren ? (
                  <button
                    type="button"
                    className={`wf-twist${r.expanded ? " is-open" : ""}`}
                    tabIndex={-1}
                    aria-hidden="true"
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggle(r.id, r.expanded);
                    }}
                  >
                    <Icon name="chevron" />
                  </button>
                ) : (
                  <span className="wf-twist wf-leaf" aria-hidden="true" />
                )}
                <span className={`wf-kind rk-${s.kind}`} title={KIND_LABEL[s.kind]}>
                  <Icon name={s.kind} />
                  <span className="sr-only">{KIND_LABEL[s.kind]}: </span>
                </span>
                <span className="wf-title">
                  <Marked text={s.title} query={query} />
                </span>
                {s.detail && (
                  <span className="wf-detail">
                    <Marked text={s.detail} query={query} />
                  </span>
                )}
                {s.status !== "ok" && <StatusMark status={s.status} compact={s.status !== "error" && s.status !== "denied"} />}
                {s.errors > 0 && s.status !== "error" && s.status !== "denied" && <span className="wf-errs" title="Steps under this one that failed or were refused">{s.errors} failed</span>}
              </div>
              <div className="wf-cell wf-time" role="gridcell" aria-label={`${STATUS_LABEL[s.status]}${s.startMs !== undefined ? `, starts at ${fmtMs(s.startMs - full.from)}` : ""}`}>
                {bar && <span className={`wf-bar wf-bar-${s.kind} wf-bar-${s.status}`} style={{ left: `${bar.left}%`, width: `${bar.width}%` }} />}
              </div>
              <div className="wf-cell wf-num" role="gridcell">
                {fmtMs(stepDuration(s))}
              </div>
              <div className="wf-cell wf-num" role="gridcell">
                {s.tokenTotal !== undefined ? fmtTokens(s.tokenTotal) : "—"}
              </div>
              <div className="wf-cell wf-num" role="gridcell">
                {fmtCost(s.costUsd, s.cost)}
              </div>
            </div>
          );
        })}
        {w.padBottom > 0 && <div style={{ height: w.padBottom }} role="presentation" />}
        {rows.length === 0 && <p className="wf-empty">No step matches.</p>}
      </div>
    </div>
  );
}
