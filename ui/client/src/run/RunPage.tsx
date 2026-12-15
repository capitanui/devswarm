/**
 * The run page: one run, with every exchange between the agent, its model
 * and its tools.
 *
 *   header      agent, harness, model, status, duration, tokens, cost, work item,
 *               the runs it follows from and the session it resumed
 *   bar         Graph | Timeline | Log, search and filters, follow, details
 *   main        the graph canvas or the waterfall — two views of the same tree
 *   inspector   the selected step
 *
 * A live run is followed through the trace stream (useTrace.ts): new steps
 * appear as they happen and the view keeps the latest in sight until the
 * person scrolls or selects something; "Follow" takes it up again.
 *
 * Keys: G graph, T timeline, D details, / search, Enter and Shift+Enter in
 * the search box step through the matches.
 *
 * The header carries what can be done to the run — stop, resume, retry
 * (controls.ts decides which are offered) — a link to compare it with
 * another run of the same agent, and the export of its trace as JSON.
 *
 * RunView draws a snapshot it is given (so it can be rendered without a
 * server); RunPage connects it to the server and the address.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "../shell/Link";
import { buildPath } from "../shell/router";
import { navigate } from "../shell/useRoute";
import { CopyButton, Icon, StatusMark } from "./bits";
import { traceExportUrl } from "./compareModel";
import type { Control, ControlId } from "./controls";
import { fmtCost, fmtMs, fmtTokens, tokenParts } from "./format";
import { GraphCanvas } from "./GraphCanvas";
import { AGGREGATE_ABOVE, EXPANDED_CAP, aggregate, buildGraph, defaultMode, isAggregateId, type GraphMode } from "./graphLayout";
import { Inspector, type BlobFetcher } from "./Inspector";
import type { FollowerSnapshot } from "./runStream";
import { summarise, type RunRecordLike, type RunSummary } from "./summary";
import { BUILT_IN, ROOT_ID, buildTree, pathTo } from "./traceModel";
import { NO_FILTER, SearchIndex, facets, matchSteps, stepMatch, type TraceFilter } from "./traceSearch";
import type { TraceTarget } from "./traceTypes";
import { useTrace } from "./useTrace";
import { Waterfall } from "./Waterfall";
import { visibleRows } from "./rows";

export type RunViewName = "graph" | "timeline" | "log";

export interface RunViewProps {
  runId: string;
  snapshot: FollowerSnapshot;
  /** The run's record, where the server's list has it. */
  record?: RunRecordLike;
  /** The selected step (or aggregate); null = the run. */
  selected: string | null;
  onSelect(id: string | null): void;
  /** The time, for the elapsed time of a live run. */
  now?: number;
  /** Open a target that is not a work item (a pull request, an item of a module). */
  onOpenTarget?(t: TraceTarget): void;
  onStop?(): void;
  /** What can be done to the run (controls.ts); without it a live run with `onStop` has Stop. */
  controls?: Control[];
  onControl?(id: ControlId): void;
  /** The address where this run is compared with another. */
  comparePath?: string;
  /** Offer the trace as a JSON download. */
  exportable?: boolean;
  /** The earlier run of the session this run resumed, where one is known: the header links to it. */
  resumedFromRun?: string;
  /** The run's log as the harness wrote it. */
  renderLog?(): ReactNode;
  initialView?: RunViewName;
  initialMode?: GraphMode;
  loadBlob?: BlobFetcher;
}

function Header({ runId, s, connection, error, onOpenTarget, controls, onControl, comparePath, exportable, resumedFromRun }: { runId: string; s: RunSummary; connection: FollowerSnapshot["connection"]; error?: string; onOpenTarget?(t: TraceTarget): void; controls: Control[]; onControl(id: ControlId): void; comparePath?: string; exportable?: boolean; resumedFromRun?: string }) {
  const t = s.target;
  return (
    <header className="run-head">
      <div className="run-head-top">
        <Link to={buildPath({ section: "runs", view: "runs" })} className="run-back" aria-label="Back to the runs">
          <Icon name="back" />
          Runs
        </Link>
        <h1 className="run-title">
          <span className="run-agent">{s.agent}</span>
          {s.label && <span className="run-label">{s.label}</span>}
        </h1>
        <StatusMark status={s.tone} label={s.status} />
        {connection === "live" && s.live && (
          <span className="run-live is-live" title="New steps appear as they happen">
            <span className="run-live-dot" aria-hidden="true" />
            Live
          </span>
        )}
        {connection === "reconnecting" && (
          <span className="run-live is-off" title={error}>
            Reconnecting…
          </span>
        )}
        {connection === "loading" && <span className="run-live is-off">Loading…</span>}
        <span className="run-head-actions">
          <CopyButton text={() => (typeof window === "undefined" ? "" : window.location.href)} label="Copy link" title="The address of this run, with the selected step" />
          {comparePath && (
            <Link to={comparePath} className="btn btn-ghost btn-sm" title="Put this run beside another run of the same agent">
              Compare
            </Link>
          )}
          {exportable && (
            <a className="btn btn-ghost btn-sm" href={traceExportUrl(runId)} download={`run-${runId}-trace.json`} title="The whole trace as one JSON file. Secrets were removed when the trace was stored; they are not in the file.">
              Export JSON
            </a>
          )}
          {controls.map((c) => (
            <button key={c.id} type="button" className={`btn btn-ghost btn-sm${c.danger ? " btn-danger" : ""}`} disabled={!c.enabled} title={c.title} onClick={() => onControl(c.id)}>
              {c.label}
            </button>
          ))}
        </span>
      </div>
      {s.reason && <p className="run-reason">{s.reason}</p>}
      <dl className="run-facts">
        {s.harness && (
          <div>
            <dt>Harness</dt>
            <dd>{s.harness}</dd>
          </div>
        )}
        <div>
          <dt>Model</dt>
          <dd>{s.model ?? "not named"}</dd>
        </div>
        {s.stage && (
          <div>
            <dt>Stage</dt>
            <dd>{s.stage}</dd>
          </div>
        )}
        {t && (
          <div>
            <dt>Work item</dt>
            <dd>
              {t.type === "feature" && t.key ? (
                <Link to={buildPath({ section: "work", view: "board", item: t.key })}>{t.key}</Link>
              ) : t.key && onOpenTarget ? (
                <button type="button" className="insp-link" onClick={() => onOpenTarget(t)}>
                  {t.type} {t.key}
                </button>
              ) : (
                (t.key ?? t.type)
              )}
            </dd>
          </div>
        )}
        <div>
          <dt>{s.live ? "Elapsed" : "Duration"}</dt>
          <dd>{fmtMs(s.durationMs)}</dd>
        </div>
        <div>
          <dt>Tokens{s.live ? " so far" : ""}</dt>
          <dd title={tokenParts(s.tokens).map((p) => `${p.label} ${p.value.toLocaleString("en-US")}`).join("\n") || undefined}>
            {s.tokenTotal !== undefined ? fmtTokens(s.tokenTotal) : "not reported"}
            {s.tokens && (
              <span className="run-split">
                {tokenParts(s.tokens).map((p) => (
                  <span key={p.label}>
                    {p.label.toLowerCase()} {fmtTokens(p.value)}
                  </span>
                ))}
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt>Cost{s.live ? " so far" : ""}</dt>
          <dd title={s.costSource === "reported" ? "Reported by the harness" : s.costSource === "computed" ? "Computed from the tokens and the model's price" : undefined}>{fmtCost(s.costUsd, s.cost === "none" ? "unknown" : s.cost)}</dd>
        </div>
        <div>
          <dt>Turns</dt>
          <dd>{s.turns}</dd>
        </div>
        <div>
          <dt>Tool calls</dt>
          <dd>
            {s.toolCalls}
            {s.toolErrors > 0 && <span className="run-errs"> {s.toolErrors} failed</span>}
          </dd>
        </div>
        {s.startedBy && (
          <div>
            <dt>Started by</dt>
            <dd data-testid="run-started-by">{s.startedBy}</dd>
          </div>
        )}
        {s.links.map((l) => (
          <div key={l.runId}>
            <dt>{l.label}</dt>
            <dd>
              <Link to={buildPath({ section: "runs", view: "runs", runId: l.runId })}>run {l.runId}</Link>
            </dd>
          </div>
        ))}
        {s.resumedFrom && (
          <div>
            <dt>Resumed from</dt>
            <dd title="The harness session this run carried on">
              {resumedFromRun && resumedFromRun !== runId && (
                <>
                  <Link to={buildPath({ section: "runs", view: "runs", runId: resumedFromRun })}>run {resumedFromRun}</Link>{" "}
                </>
              )}
              <span className="run-id">session {s.resumedFrom}</span>
            </dd>
          </div>
        )}
        <div>
          <dt>Run</dt>
          <dd className="run-id">{runId}</dd>
        </div>
      </dl>
    </header>
  );
}

const isNarrow = (): boolean => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 900px)").matches;

export function RunView({ runId, snapshot, record, selected, onSelect, now, onOpenTarget, onStop, controls, onControl, comparePath, exportable, resumedFromRun, renderLog, initialView, initialMode, loadBlob }: RunViewProps) {
  const { state, connection, error } = snapshot;
  const tree = useMemo(() => buildTree(state), [state]);
  const aggregates = useMemo(() => aggregate(tree), [tree]);
  const summary = summarise(state, tree, record, now, connection === "missing");
  const shownControls: Control[] = controls ?? (summary.live && onStop ? [{ id: "stop", label: "Stop", enabled: true, title: "Stop the run now", danger: true }] : []);
  const control = onControl ?? ((id: ControlId) => (id === "stop" ? onStop?.() : undefined));
  const loaded = connection !== "loading" || state.count > 0;

  // How the run opens is decided once, when its trace is first there: a long run (or a narrow screen) in the timeline and aggregated.
  const auto = useRef<{ view: RunViewName; mode: GraphMode } | null>(null);
  if (!auto.current && connection !== "loading") auto.current = { view: tree.count > AGGREGATE_ABOVE || isNarrow() ? "timeline" : "graph", mode: defaultMode(tree) };
  const [userView, setUserView] = useState<RunViewName | null>(initialView ?? null);
  const [userMode, setUserMode] = useState<GraphMode | null>(initialMode ?? null);
  const view: RunViewName = userView ?? auto.current?.view ?? "timeline";
  const mode: GraphMode = userMode ?? auto.current?.mode ?? "expanded";

  const [details, setDetails] = useState(true);
  // A run opened at a step (an address with ?node=) stays on that step; otherwise a live run is followed.
  const [follow, setFollow] = useState(() => selected === null);
  const [filter, setFilter] = useState<TraceFilter>(NO_FILTER);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [openSubs, setOpenSubs] = useState<ReadonlySet<string>>(() => new Set());
  const [cap, setCap] = useState(EXPANDED_CAP);
  const searchBox = useRef<HTMLInputElement>(null);
  const index = useRef(new SearchIndex());

  const matches = useMemo(() => matchSteps(tree, state, filter, index.current), [tree, state, filter]);
  const rows = useMemo(() => visibleRows(tree, collapsed, matches.active ? matches.visible : undefined), [tree, collapsed, matches]);
  // A selected step inside a sub-agent has that sub-agent's lane open, so the graph can show it.
  const openLanes = useMemo(() => {
    if (!selected || isAggregateId(selected) || !tree.steps.has(selected)) return openSubs;
    const above = pathTo(tree, selected).slice(0, -1).filter((a) => tree.steps.get(a)!.kind === "subagent" && !openSubs.has(a));
    return above.length ? new Set([...openSubs, ...above]) : openSubs;
  }, [openSubs, selected, tree]);
  const graph = useMemo(() => (view === "graph" ? buildGraph(tree, { mode, open: openLanes, cap }) : null), [view, tree, mode, openLanes, cap]);
  const facet = useMemo(() => facets(tree), [tree]);
  const following = summary.live && follow;

  /** The person chose a step: the view stops following, and the step's parents are opened in the timeline. */
  const select = useCallback(
    (id: string | null) => {
      setFollow(false);
      if (id && !isAggregateId(id)) {
        const above = pathTo(tree, id).slice(0, -1);
        setCollapsed((cur) => (above.some((a) => cur.has(a)) ? new Set([...cur].filter((c) => !above.includes(c))) : cur));
      }
      onSelect(id === ROOT_ID ? null : id);
    },
    [tree, onSelect],
  );
  const toggleRow = useCallback((id: string, close: boolean) => {
    setCollapsed((cur) => {
      const next = new Set(cur);
      if (close) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const toggleSub = useCallback(
    (id: string) => {
      const closing = openLanes.has(id);
      setOpenSubs((cur) => {
        const next = new Set(cur);
        if (closing) next.delete(id);
        else next.add(id);
        return next;
      });
      // Closing the lane that holds the selected step selects the sub-agent itself (its lane would open again otherwise).
      if (closing && selected && selected !== id && pathTo(tree, selected).includes(id)) onSelect(id);
    },
    [openLanes, selected, tree, onSelect],
  );
  const pause = useCallback(() => setFollow(false), []);
  const jump = (delta: 1 | -1) => {
    const to = stepMatch(matches, tree, selected, delta);
    if (to) select(to);
  };
  const narrowTo = (f: { tool?: string; connector?: string }) => setFilter((cur) => ({ ...cur, tools: f.tool ? [f.tool] : cur.tools, connectors: f.connector ? [f.connector] : cur.connectors }));

  // G graph, T timeline, D details, / search — unless the person is typing.
  // A view left by a key while it held the focus hands the focus to the view that takes its place: it is not dropped.
  const shown = useRef(view);
  shown.current = view;
  const handFocus = useRef(false);
  useEffect(() => {
    handFocus.current = false;
  });
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      const to = (next: RunViewName) => {
        if (shown.current !== next && !!el?.closest?.(".wf, .gc")) handFocus.current = true;
        setUserView(next);
      };
      if (k === "g") to("graph");
      else if (k === "t") to("timeline");
      else if (k === "d") setDetails((d) => !d);
      else if (e.key === "/") {
        e.preventDefault();
        searchBox.current?.focus();
        searchBox.current?.select();
      } else return;
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  const at = selected ? matches.ids.indexOf(selected) : -1;
  const announce = connection === "missing" ? "This run has no trace" : connection === "reconnecting" ? "Live updates interrupted. Reconnecting." : summary.live ? "Run in progress. Live." : loaded ? `Run ${summary.status.toLowerCase()}` : "Loading the run";
  const views: { id: RunViewName; label: string; key?: string }[] = [
    { id: "graph", label: "Graph", key: "G" },
    { id: "timeline", label: "Timeline", key: "T" },
    ...(renderLog ? [{ id: "log" as const, label: "Log" }] : []),
  ];

  return (
    <div className="run-page" data-view={view}>
      <p className="sr-only" role="status" aria-live="polite">
        {announce}
      </p>
      <Header runId={runId} s={summary} connection={connection} error={error} onOpenTarget={onOpenTarget} controls={shownControls} onControl={control} comparePath={comparePath} exportable={exportable && connection !== "missing"} resumedFromRun={resumedFromRun} />
      {connection === "missing" ? (
        <div className="run-missing">
          <div className="banner" role="alert">
            <strong>This run has no trace.</strong> The server does not know a run with this id, or its log is gone.
          </div>
          {renderLog?.()}
        </div>
      ) : (
        <>
          <div className="run-bar" role="toolbar" aria-label="Views, search and filters">
            <div className="run-seg" role="group" aria-label="View">
              {views.map((v) => (
                <button key={v.id} type="button" className={`run-seg-btn${view === v.id ? " is-on" : ""}`} aria-pressed={view === v.id} onClick={() => setUserView(v.id)} title={v.key ? `${v.label} (${v.key})` : v.label}>
                  {v.label}
                </button>
              ))}
            </div>
            {view === "graph" && (
              <div className="run-seg" role="group" aria-label="Graph detail">
                {(["aggregated", "expanded"] as GraphMode[]).map((m) => (
                  <button key={m} type="button" className={`run-seg-btn${mode === m ? " is-on" : ""}`} aria-pressed={mode === m} onClick={() => setUserMode(m)} title={m === "aggregated" ? "One node per model, connector and tool, with counts" : "Every turn and every call, as it ran"}>
                    {m === "aggregated" ? "Aggregated" : "Expanded"}
                  </button>
                ))}
              </div>
            )}
            {view !== "log" && (
              <>
                <label className="run-search">
                  <Icon name="search" />
                  <span className="sr-only">Search this run</span>
                  <input
                    ref={searchBox}
                    type="search"
                    className="input"
                    placeholder="Search this run  ( / )"
                    value={filter.text}
                    onChange={(e) => setFilter((f) => ({ ...f, text: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        jump(e.shiftKey ? -1 : 1);
                      } else if (e.key === "Escape" && filter.text) {
                        e.preventDefault();
                        setFilter((f) => ({ ...f, text: "" }));
                      }
                    }}
                  />
                </label>
                <label className="run-ctl">
                  <span>Tool</span>
                  <select className="select" value={filter.tools[0] ?? ""} onChange={(e) => setFilter((f) => ({ ...f, tools: e.target.value ? [e.target.value] : [] }))}>
                    <option value="">Any</option>
                    {facet.tools.map((t) => (
                      <option key={t.name} value={t.name}>
                        {t.name} ({t.calls}
                        {t.errors ? `, ${t.errors} failed` : ""})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="run-ctl">
                  <span>Connector</span>
                  <select className="select" value={filter.connectors[0] ?? ""} onChange={(e) => setFilter((f) => ({ ...f, connectors: e.target.value ? [e.target.value] : [] }))}>
                    <option value="">Any</option>
                    {facet.connectors.map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name === BUILT_IN ? "Built-in" : c.name} ({c.calls}
                        {c.errors ? `, ${c.errors} failed` : ""})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="run-check">
                  <input type="checkbox" checked={filter.errorsOnly} onChange={(e) => setFilter((f) => ({ ...f, errorsOnly: e.target.checked }))} />
                  Errors only
                </label>
                {matches.active && (
                  <span className="run-matches">
                    <span role="status">
                      {matches.ids.length === 0 ? "No step matches" : at >= 0 ? `${at + 1} of ${matches.ids.length}` : `${matches.ids.length} ${matches.ids.length === 1 ? "match" : "matches"}`}
                    </span>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => jump(-1)} disabled={!matches.ids.length} aria-label="Previous match">
                      Prev
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => jump(1)} disabled={!matches.ids.length} aria-label="Next match">
                      Next
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setFilter(NO_FILTER)}>
                      Clear
                    </button>
                  </span>
                )}
              </>
            )}
            <span className="run-bar-end">
              {summary.live && view !== "log" && (
                <button type="button" className={`btn btn-ghost btn-sm${following ? " is-pressed" : ""}`} aria-pressed={following} onClick={() => setFollow((f) => !f)} title={following ? "The view keeps the latest step in sight. Scrolling or selecting a step pauses it." : "Paused. Press to follow the latest step again."}>
                  <Icon name="follow" />
                  {following ? "Following" : "Follow"}
                </button>
              )}
              {view !== "log" && (
                <button type="button" className={`btn btn-ghost btn-sm${details ? " is-pressed" : ""}`} aria-pressed={details} onClick={() => setDetails((d) => !d)} title="Show or hide the details of the selected step (D)">
                  Details
                </button>
              )}
            </span>
          </div>
          {view === "graph" && graph && graph.mode === "expanded" && graph.shown < graph.total && (
            <p className="run-note" role="status">
              Showing the latest {graph.shown} of {graph.total} steps.{" "}
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setCap((c) => c + EXPANDED_CAP)}>
                Show {Math.min(EXPANDED_CAP, graph.total - graph.shown)} more
              </button>{" "}
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setCap(Number.MAX_SAFE_INTEGER)}>
                Show all
              </button>{" "}
              The timeline and Aggregated show every step.
            </p>
          )}
          {view === "graph" && graph && graph.omitted > 0 && (
            <p className="run-note" role="status">
              {graph.omitted} {graph.omitted === 1 ? "step is" : "steps are"} not drawn in this graph — notes, and calls or results that belong to no model turn in the log.{" "}
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setUserView("timeline")}>
                See the timeline
              </button>
            </p>
          )}
          {view === "log" ? (
            <div className="run-log">{renderLog?.()}</div>
          ) : !loaded ? (
            <p className="run-loading">Loading the trace…</p>
          ) : (
            <div className={`run-body${details ? "" : " no-details"}`}>
              <div className="run-main">
                {view === "graph" && graph ? (
                  <GraphCanvas graph={graph} selected={selected ?? ROOT_ID} onSelect={select} onToggleSub={toggleSub} matched={matches.active ? matches.matched : null} follow={following} onMoved={pause} onShowMore={() => setCap((c) => c + EXPANDED_CAP)} takeFocus={handFocus.current} />
                ) : (
                  <Waterfall tree={tree} rows={rows} selected={selected ?? ROOT_ID} onSelect={select} onToggle={toggleRow} matched={matches.active ? matches.matched : undefined} query={filter.text} follow={following} onLeaveEnd={pause} takeFocus={handFocus.current} />
                )}
              </div>
              {details && (
                <aside className="run-side" aria-label="Details of the selected step">
                  <Inspector runId={runId} state={state} tree={tree} selected={selected} aggregates={aggregates} query={filter.text} onSelect={select} onFilter={narrowTo} loadBlob={loadBlob} />
                </aside>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export interface RunPageProps {
  runId: string;
  /** The step the address names. */
  node?: string;
  record?: RunRecordLike;
  onOpenTarget?(t: TraceTarget): void;
  onStop?(): void;
  /** What can be done to the run, given whether it is going (controls.ts). */
  controlsFor?(live: boolean): Control[];
  onControl?(id: ControlId): void;
  /** The earlier run of the session this run resumed, where one is known. */
  resumedFromRun?: string;
  renderLog?(): ReactNode;
}

/** The run page on the server's trace, with the selected step in the address (/runs/<runId>?node=<id>). */
export function RunPage({ runId, node, record, onOpenTarget, onStop, controlsFor, onControl, resumedFromRun, renderLog }: RunPageProps) {
  const snapshot = useTrace(runId);
  const live = !snapshot.state.ended && snapshot.connection !== "ended" && snapshot.connection !== "missing";
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);
  const onSelect = useCallback((id: string | null) => navigate({ section: "runs", view: "runs", runId, ...(id ? { node: id } : {}) }, { replace: true }), [runId]);
  return (
    <RunView
      key={runId}
      runId={runId}
      snapshot={snapshot}
      record={record}
      selected={node ?? null}
      onSelect={onSelect}
      now={now}
      onOpenTarget={onOpenTarget}
      onStop={onStop}
      controls={controlsFor?.(live && (record?.status === undefined || record.status === "running"))}
      onControl={onControl}
      comparePath={buildPath({ section: "runs", view: "compare", compare: { a: runId } })}
      exportable
      resumedFromRun={resumedFromRun}
      renderLog={renderLog}
    />
  );
}
