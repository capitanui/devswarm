/**
 * Work → Board: the work items in the columns of the lifecycle ("Needs You"
 * first), or as a dense list that can be sorted. A card shows who is working
 * on the item now and what that run is doing, what is waiting on the person
 * (a link to the inbox item), and what the item has cost so far.
 */
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { trackerName } from "../appConfig";
import { RecoveryBadge, ResumeButton } from "../components/Recovery";
import { StageBadge } from "../components/StageBadge";
import { RunTestsButton } from "../components/TestReport";
import { TrackerMeta, TrackerSyncBadge } from "../components/TrackerMeta";
import { KIND_META, inboxPath, type InboxItem } from "../inbox/inboxModel";
import { fmtDuration, fmtUsd, runAgentName, type RunRecord } from "../runTypes";
import { Link } from "../shell/Link";
import { buildPath } from "../shell/router";
import { STALE_DAYS, TASK_KIND_LABELS, idleDays, isTerminal, type Feature, type Intent } from "../types";
import { useRunState } from "../useRunning";
import { NO_BOARD_FILTER, filterFeatures, groupColumns, liveRuns, nextSort, sortFeatures, spendByKey, type BoardFilter, type Sort, type SortKey, type Spend } from "./boardModel";
import { useLastStep } from "./lastStep";
import { lifecycleNow, type BoardColumn } from "./workflow";
import { StateMark } from "./marks";

/** Column widths a person set by dragging a column's edge, kept in this browser. A column without one shares the room equally. */
const WIDTHS_KEY = "swarm.board.columnWidths";
const MIN_COL = 160;
const MAX_COL = 720;
const clampCol = (w: number) => Math.round(Math.min(MAX_COL, Math.max(MIN_COL, w)));
function loadWidths(): Record<string, number> {
  try {
    const v = JSON.parse(localStorage.getItem(WIDTHS_KEY) ?? "{}") as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, w]) => typeof w === "number" && Number.isFinite(w)).map(([k, w]) => [k, clampCol(w as number)]));
  } catch {
    return {};
  }
}
function useColumnWidths() {
  const [widths, setWidths] = useState<Record<string, number>>(loadWidths);
  const update = useCallback((next: (w: Record<string, number>) => Record<string, number>) => {
    setWidths((w) => {
      const out = next(w);
      try {
        localStorage.setItem(WIDTHS_KEY, JSON.stringify(out));
      } catch {
        /* a private window: the widths last until the page is left */
      }
      return out;
    });
  }, []);
  const set = useCallback((id: string, width: number) => update((w) => ({ ...w, [id]: clampCol(width) })), [update]);
  const reset = useCallback((id: string) => update((w) => Object.fromEntries(Object.entries(w).filter(([k]) => k !== id))), [update]);
  return { widths, set, reset };
}

/** The edge of a column: drag it (or use the arrow keys) to make the column wider or narrower; double-click (or Home) for the shared width again. */
export function ColumnResizer({ title, width, onResize, onReset }: { title: string; width: number | undefined; onResize: (w: number) => void; onReset: () => void }) {
  const start = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const col = e.currentTarget.parentElement;
    if (!col) return;
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = col.getBoundingClientRect().width;
    const move = (ev: PointerEvent) => onResize(w0 + ev.clientX - x0);
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      document.body.classList.remove("wk-resizing");
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    document.body.classList.add("wk-resizing");
  };
  const key = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const now = width ?? e.currentTarget.parentElement?.getBoundingClientRect().width ?? 272;
    if (e.key === "ArrowLeft") onResize(now - 24);
    else if (e.key === "ArrowRight") onResize(now + 24);
    else if (e.key === "Home") onReset();
    else return;
    e.preventDefault();
  };
  return (
    <div
      className="wk-col-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label={`Width of the ${title} column`}
      aria-valuemin={MIN_COL}
      aria-valuemax={MAX_COL}
      aria-valuenow={width === undefined ? undefined : width}
      tabIndex={0}
      title="Drag to resize; double-click for the shared width"
      onPointerDown={start}
      onDoubleClick={onReset}
      onKeyDown={key}
    />
  );
}

export type BoardView = "board" | "list";
const VIEW_KEY = "swarm.work.view.v1";

interface Props {
  features: Feature[];
  /** The runs going on now, and the recent ones (for what each work item has cost). */
  running: RunRecord[];
  recent: RunRecord[];
  /** What waits on the person, by work item. */
  inbox: Map<string, InboxItem[]>;
  now: number;
  onOpen: (key: string) => void;
  onIntent: (intent: Intent) => void;
  onRequestClose: (keys: string[]) => void;
  /** Bumped by the parent after a bulk close to clear the selection. */
  selectionReset: number;
  initialView?: BoardView;
  /** The board's columns, from the workflow the server describes; the one in use when not given. */
  columns?: readonly BoardColumn[];
  /** The stages in lifecycle order, for sorting the list by stage. */
  stageOrder?: readonly string[];
}

function loadView(): BoardView {
  try {
    return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "board";
  } catch {
    return "board";
  }
}

const spendText = (s: Spend | undefined, live: boolean): { text: string; title: string } | null => {
  if (!s || (s.measured === 0 && !live)) return null;
  const more = live || s.unmeasured > 0;
  return {
    text: s.measured === 0 ? "cost so far unknown" : `${fmtUsd(s.costUsd)}${more ? "+" : ""}`,
    title: `Reported by ${s.measured} finished run${s.measured === 1 ? "" : "s"} in the recent list.${more ? " A run that is still going, or reported no cost, is not in the figure." : ""}`,
  };
};

function NeedsBadge({ items }: { items: InboxItem[] }) {
  const first = items[0];
  const meta = KIND_META[first.kind];
  return (
    <Link to={inboxPath(first.id)} className={`wk-needs wk-needs-${meta.tone}`} onClick={(e) => e.stopPropagation()} title="Open in the inbox">
      <StateMark icon={first.kind === "question" ? "question" : first.kind === "signoff" ? "signoff" : first.kind === "gate" ? "gate" : "warn"} tone={meta.tone === "info" ? "info" : meta.tone} label={items.length > 1 ? `${meta.label} +${items.length - 1}` : meta.label} />
    </Link>
  );
}

function LiveLine({ run, now }: { run: RunRecord; now: number }) {
  const line = useLastStep(run.id);
  return (
    <Link to={buildPath({ section: "runs", view: "runs", runId: run.id })} className="wk-live" onClick={(e) => e.stopPropagation()} title="Open the run">
      <span className="wk-live-head">
        <StateMark icon="running" tone="running" label={runAgentName(run)} />
        <span className="wk-live-time">{fmtDuration(now - Date.parse(run.startedAt))}</span>
      </span>
      <span className="wk-live-step">{line ?? run.label ?? "Starting…"}</span>
    </Link>
  );
}

interface CardProps {
  feature: Feature;
  run?: RunRecord;
  needs?: InboxItem[];
  spend?: Spend;
  now: number;
  onOpen: (key: string) => void;
  onIntent: (intent: Intent) => void;
  onRequestClose: (keys: string[]) => void;
  selectable?: boolean;
  selected?: boolean;
  onToggleSelect?: (key: string) => void;
}

export function WorkCard({ feature: f, run, needs, spend, now, onOpen, onIntent, onRequestClose, selectable, selected, onToggleSelect }: CardProps) {
  const terminal = isTerminal(f.stage);
  const state = useRunState(f.key);
  const idle = terminal ? 0 : idleDays(f, now);
  const last = f.logs[f.logs.length - 1]?.msg;
  const canRetry = f.stage === "failed" || f.stage === "blocked";
  const canStop = !["done", "canceled", "failed", "blocked", "backlog"].includes(f.stage);
  const canPark = !["backlog", "done", "canceled"].includes(f.stage);
  const canFinish = lifecycleNow().finishable.includes(f.stage);
  const cost = spendText(spend, !!run);
  const activate = () => (selectable && onToggleSelect ? onToggleSelect(f.key) : onOpen(f.key));
  const confirmDelete = () => {
    if (window.confirm(`Delete ${f.key} from the board? This removes its record permanently.`)) onIntent({ kind: "delete", key: f.key });
  };
  return (
    <li className={`wk-card${run || state.step ? " is-running" : ""}${f.stage === "canceled" ? " is-canceled" : ""}${selected ? " is-selected" : ""}`}>
      <div className="wk-card-top">
        <span className="wk-key">
          {selectable && <input type="checkbox" className="wk-check" checked={Boolean(selected)} onChange={() => onToggleSelect?.(f.key)} aria-label={`Select ${f.key}`} />}
          {f.key}
        </span>
        <StageBadge stage={f.stage} />
      </div>
      <h3 className="wk-title">
        <button type="button" className="wk-open" onClick={activate} title={[f.key, f.trackerStatus && `${trackerName()}: ${f.trackerStatus}`, f.team].filter(Boolean).join(" · ")}>
          {f.title}
        </button>
      </h3>
      {run ? <LiveLine run={run} now={now} /> : state.step ? <p className="wk-live wk-live-step">Starting…</p> : null}
      {needs && needs.length > 0 && <NeedsBadge items={needs} />}
      <div className="wk-meta">
        {f.source === "local" && !f.issueUrl && (
          <span className="pill pill-local" title="Created here; not on the tracker yet">
            Local · {TASK_KIND_LABELS[f.taskKind ?? "task"]}
          </span>
        )}
        {f.legacyKey?.startsWith("LOCAL-") && f.issueUrl && (
          <span className="pill pill-local-linked" title={`Created here as ${f.legacyKey}`}>
            from {f.legacyKey}
          </span>
        )}
        {state.asking && <span className="pill run-chip">Answering…</span>}
        {state.acting && <span className="pill run-chip">Acting…</span>}
        {state.syncing && <span className="pill run-chip run-chip-sync">Syncing {trackerName()}…</span>}
        {state.testing && !run && <span className="pill run-chip run-chip-step">Testing…</span>}
        <RecoveryBadge feature={f} />
        <TrackerMeta feature={f} maxLabels={2} />
        {f.trackerSync && f.trackerSync.status !== "done" && <TrackerSyncBadge sync={f.trackerSync} />}
        {(f.work ?? [])
          .filter((w) => w.prUrl)
          .map((w) => (
            <a key={w.repo} className="pill pill-pr" href={w.prUrl} target="_blank" rel="noreferrer" title={`${w.repo} PR${w.prStatus ? ` · ${w.prStatus}` : ""}`}>
              {w.repo} PR{w.prStatus ? ` · ${w.prStatus}` : ""}
            </a>
          ))}
        {(f.repos ?? [])
          .filter((r) => !(f.work ?? []).some((w) => w.repo === r && w.prUrl))
          .map((r) => (
            <span key={r} className="pill pill-repo" title="Repository this work item touches">
              {r}
            </span>
          ))}
        {f.assignee && <span className="pill">{f.assignee}</span>}
        {idle > 0 && (
          <span className={idle >= 30 ? "idle idle-old" : "idle"} title="Days since the tracker issue last changed">
            Idle {idle}d
          </span>
        )}
        {cost && (
          <span className="wk-cost" title={cost.title}>
            {cost.text}
          </span>
        )}
      </div>
      {!run && last && (
        <p className="wk-log" title={last}>
          {last}
        </p>
      )}
      <div className="wk-actions">
        <button type="button" className="btn btn-ghost btn-sm" disabled={state.step} onClick={() => onIntent({ kind: "trigger", key: f.key })} title={state.step ? "Already running" : "Run this work item's next step now"}>
          Trigger
        </button>
        <ResumeButton feature={f} disabled={state.step} className="btn btn-ghost btn-warn btn-sm" />
        <RunTestsButton feature={f} className="btn btn-ghost btn-sm" />
        {canStop && (
          <button type="button" className="btn btn-ghost btn-danger btn-sm" onClick={() => onIntent({ kind: "stop", key: f.key })} title="Pause or abort this work item">
            Stop
          </button>
        )}
        {canRetry && (
          <button type="button" className="btn btn-ghost btn-warn btn-sm" onClick={() => onIntent({ kind: "retry", key: f.key })} title="Go back to the step it was on before it failed or was stopped, and run it again">
            Retry
          </button>
        )}
        {canPark && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => onIntent({ kind: "park", key: f.key })} title="Park it in the backlog: it is not worked on until resumed">
            Backlog
          </button>
        )}
        {f.stage === "backlog" && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => onIntent({ kind: "resume", key: f.key })} title="Resume from the backlog, where it was parked">
            Resume
          </button>
        )}
        {canFinish && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => onIntent({ kind: "finish", key: f.key })} title="Mark done now, here and on the tracker">
            Mark Done
          </button>
        )}
        {!terminal && (
          <button type="button" className="btn btn-ghost btn-danger btn-sm" onClick={() => onRequestClose([f.key])} title="Close this work item here and on the tracker">
            Close
          </button>
        )}
        {terminal && (
          <button type="button" className="btn btn-ghost btn-danger btn-sm" onClick={confirmDelete} title="Delete this finished work item from the board">
            Delete
          </button>
        )}
      </div>
    </li>
  );
}

const LIST_COLS: { key: SortKey; label: string; num?: boolean }[] = [
  { key: "key", label: "Key" },
  { key: "title", label: "Title" },
  { key: "stage", label: "Stage" },
  { key: "updated", label: "Updated" },
  { key: "idle", label: "Idle", num: true },
  { key: "cost", label: "Cost so far", num: true },
];

function WorkList({ rows, live, inbox, spend, now, sort, onSort, onOpen }: { rows: Feature[]; live: Map<string, RunRecord>; inbox: Map<string, InboxItem[]>; spend: Map<string, Spend>; now: number; sort: Sort; onSort: (k: SortKey) => void; onOpen: (key: string) => void }) {
  return (
    <div className="wk-list-wrap">
      <table className="wk-list">
        <caption className="sr-only">Work items; a column header sorts by it</caption>
        <thead>
          <tr>
            {LIST_COLS.map((c) => (
              <th key={c.key} scope="col" className={c.num ? "num" : undefined} aria-sort={sort.key === c.key ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
                <button type="button" className="wk-sort" onClick={() => onSort(c.key)}>
                  {c.label}
                  <span aria-hidden="true">{sort.key === c.key ? (sort.dir === "asc" ? " ▲" : " ▼") : ""}</span>
                </button>
              </th>
            ))}
            <th scope="col">Now</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((f) => {
            const run = live.get(f.key);
            const needs = inbox.get(f.key);
            const cost = spendText(spend.get(f.key), !!run);
            const idle = isTerminal(f.stage) ? 0 : idleDays(f, now);
            return (
              <tr key={f.key}>
                <td className="wk-key">{f.key}</td>
                <td>
                  <button type="button" className="wk-open" onClick={() => onOpen(f.key)}>
                    {f.title}
                  </button>
                </td>
                <td>
                  <StageBadge stage={f.stage} />
                </td>
                <td className="wk-when">{f.updatedAt.slice(0, 16).replace("T", " ")}</td>
                <td className="num">{idle > 0 ? `${idle}d` : ""}</td>
                <td className="num" title={cost?.title}>
                  {cost?.text ?? ""}
                </td>
                <td>
                  {run && (
                    <Link to={buildPath({ section: "runs", view: "runs", runId: run.id })} className="wk-list-run">
                      <StateMark icon="running" tone="running" label={`${runAgentName(run)} · ${fmtDuration(now - Date.parse(run.startedAt))}`} />
                    </Link>
                  )}
                  {needs && needs.length > 0 && <NeedsBadge items={needs} />}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function Board({ features, running, recent, inbox, now, onOpen, onIntent, onRequestClose, selectionReset, initialView, columns = lifecycleNow().board, stageOrder }: Props) {
  const stages = useMemo(() => stageOrder ?? columns.flatMap((c) => c.stages), [stageOrder, columns]);
  const [view, setView] = useState<BoardView>(() => initialView ?? loadView());
  const [filter, setFilter] = useState<BoardFilter>(NO_BOARD_FILTER);
  const [sort, setSort] = useState<Sort>({ key: "updated", dir: "desc" });
  const colWidths = useColumnWidths();
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  useEffect(() => {
    setSelected(new Set());
    setSelecting(false);
  }, [selectionReset]);

  const chooseView = (v: BoardView) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* a preference only */
    }
  };

  const live = useMemo(() => liveRuns(running) as Map<string, RunRecord>, [running]);
  const spend = useMemo(() => spendByKey([...running, ...recent]), [running, recent]);
  const shown = useMemo(() => filterFeatures(features, filter, (k) => (inbox.get(k)?.length ?? 0) > 0, now, columns), [features, filter, inbox, now, columns]);
  const byColumn = useMemo(() => groupColumns(shown, columns), [shown, columns]);
  const rows = useMemo(() => (view === "list" ? sortFeatures(shown, sort, spend, stages, now) : []), [view, shown, sort, spend, now, stages]);
  const canceledCount = features.filter((f) => f.stage === "canceled").length;
  const needCount = features.filter((f) => (inbox.get(f.key)?.length ?? 0) > 0).length;

  const toggle = (key: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });
  const closable = shown.filter((f) => !isTerminal(f.stage));
  const selectedKeys = [...selected].filter((k) => closable.some((f) => f.key === k));

  return (
    <div className="wk">
      <div className="wk-bar" role="toolbar" aria-label="Board view and filters">
        <div className="wk-seg" role="group" aria-label="View">
          {(["board", "list"] as BoardView[]).map((v) => (
            <button key={v} type="button" className={`wk-seg-btn${view === v ? " is-on" : ""}`} aria-pressed={view === v} onClick={() => chooseView(v)}>
              {v === "board" ? "Board" : "List"}
            </button>
          ))}
        </div>
        <label className="wk-search">
          <span className="sr-only">Filter work items</span>
          <input type="search" className="input" placeholder="Filter by key or title" value={filter.query} onChange={(e) => setFilter((f) => ({ ...f, query: e.target.value }))} />
        </label>
        <button type="button" className={`btn btn-ghost btn-sm${filter.needsOnly ? " is-pressed" : ""}`} aria-pressed={filter.needsOnly} onClick={() => setFilter((f) => ({ ...f, needsOnly: !f.needsOnly }))} title="Only the work items with something waiting on you">
          Needs you ({needCount})
        </button>
        <label className="wk-ctl">
          Stale
          <select className="select" value={filter.stale} onChange={(e) => setFilter((f) => ({ ...f, stale: Number(e.target.value) }))}>
            <option value={0}>Off</option>
            {STALE_DAYS.map((d) => (
              <option key={d} value={d}>
                Idle ≥ {d} days
              </option>
            ))}
          </select>
        </label>
        {canceledCount > 0 && (
          <label className="wk-ctl">
            <input type="checkbox" checked={filter.showCanceled} onChange={(e) => setFilter((f) => ({ ...f, showCanceled: e.target.checked }))} /> Canceled ({canceledCount})
          </label>
        )}
        {view === "board" && (
          <button
            type="button"
            className={`btn btn-ghost btn-sm${selecting ? " is-pressed" : ""}`}
            aria-pressed={selecting}
            onClick={() => {
              setSelecting((s) => !s);
              setSelected(new Set());
            }}
          >
            {selecting ? "Done selecting" : "Select"}
          </button>
        )}
        {selecting && view === "board" && (
          <>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelected(new Set(closable.map((f) => f.key)))}>
              Select all shown ({closable.length})
            </button>
            <button type="button" className="btn btn-ghost btn-danger btn-sm" disabled={selectedKeys.length === 0} onClick={() => onRequestClose(selectedKeys)}>
              Close selected ({selectedKeys.length})
            </button>
          </>
        )}
        <span className="wk-count" role="status">
          {shown.length} of {features.length}
        </span>
      </div>
      {view === "list" ? (
        rows.length === 0 ? (
          <p className="wk-empty">No work item matches.</p>
        ) : (
          <WorkList rows={rows} live={live} inbox={inbox} spend={spend} now={now} sort={sort} onSort={(k) => setSort((s) => nextSort(s, k))} onOpen={onOpen} />
        )
      ) : (
        <div className="wk-board">
          {columns.length === 0 && <p className="wk-empty">The workflow has not been read from the server yet.</p>}
          {columns.map((col) => {
            const items = byColumn.get(col.id) ?? [];
            // Shown only when there is something in them: work in a stage no agent works, and work in a stage the workflow no longer has.
            if (items.length === 0 && col.rest) return null;
            return (
              <section className={`wk-col wk-col-${col.id}${items.length === 0 ? " is-empty" : ""}`} key={col.id} aria-label={`${col.title}: ${items.length}`} style={colWidths.widths[col.id] ? { flex: `0 0 ${colWidths.widths[col.id]}px` } : undefined}>
                <ColumnResizer title={col.title} width={colWidths.widths[col.id]} onResize={(w) => colWidths.set(col.id, w)} onReset={() => colWidths.reset(col.id)} />
                <header className="wk-col-head">
                  <h2 className="wk-col-title">{col.title}</h2>
                  <span className="wk-col-count">{items.length}</span>
                </header>
                {items.length === 0 ? (
                  <p className="wk-col-empty">Nothing here</p>
                ) : (
                  <ul className="wk-col-body">
                    {items.map((f) => (
                      <WorkCard key={f.key} feature={f} run={live.get(f.key)} needs={inbox.get(f.key)} spend={spend.get(f.key)} now={now} onOpen={onOpen} onIntent={onIntent} onRequestClose={onRequestClose} selectable={selecting && !isTerminal(f.stage)} selected={selected.has(f.key)} onToggleSelect={toggle} />
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
