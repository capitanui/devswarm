import { startedByWords } from "../settings/automationModel";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { resumeFeature, sendIntent } from "../api";
import { ComparePage } from "../run/Compare";
import { runControls, type ControlId } from "../run/controls";
import { useHarnessCapabilities } from "../run/useHarnessCapabilities";
import { RunningContext } from "../useRunning";
import {
  RUN_STATUS_TIP,
  RUN_STATUS_TONE,
  fetchRunLog,
  fmtDuration,
  fmtCostOf,
  fmtTokens,
  fmtUsd,
  runAgentName,
  runDuration,
  shortModel,
  usageTooltip,
  stopRun,
  type RunRecord,
  type RunStatus,
  type RunTarget,
  type RunUsage,
  type RunsPayload,
} from "../runTypes";
import { useRoute, navigate } from "../shell/useRoute";
import { RunPage } from "../run/RunPage";
import type { Feature, RunEvent } from "../types";
import { RunFeed } from "./RunFeed";
import { Flows } from "./Flows";
import { timeAgo } from "./timeAgo";

interface Props {
  runs: RunsPayload & { available: boolean | null; refresh: () => void };
  /** The work items, for what can be done to a run of one (resume, retry). */
  features: Feature[];
  onOpenTarget: (t: RunTarget) => void;
  onToast: (text: string, kind: "ok" | "err") => void;
}

/** Re-render every `ms` so elapsed times tick. */
function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function TargetChip({ target, onOpen }: { target?: RunTarget; onOpen: (t: RunTarget) => void }) {
  if (!target) return <span className="faint">—</span>;
  const label = target.key ? target.key : target.type;
  const clickable = Boolean(target.key) && target.type !== "pool" && target.type !== "global";
  const icon = target.type === "feature" ? "⬡" : target.type === "pr" ? "⇄" : target.type === "pool" || target.type === "global" ? "·" : "◎";
  if (!clickable) return <span className="pill pill-label">{icon} {label}</span>;
  return (
    <button
      className="pill pill-pr pr-chip-btn"
      onClick={(e) => {
        e.stopPropagation();
        onOpen(target);
      }}
      title={`Open ${target.type} ${label}`}
    >
      {icon} {label}
    </button>
  );
}

function StatusPill({ status }: { status: RunStatus }) {
  return (
    <span className={`badge badge-${RUN_STATUS_TONE[status]} badge-nocap`} title={RUN_STATUS_TIP[status]}>
      {status === "running" ? "● Running" : status.charAt(0).toUpperCase() + status.slice(1)}
    </span>
  );
}

function lastActivity(events: RunEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === "text" || e.kind === "tool" || e.kind === "final" || e.kind === "error") return e.text;
  }
  return null;
}

function UsageBlock({ u }: { u: RunUsage }) {
  const models = Object.entries(u.byModel ?? {});
  return (
    <div className="run-usage">
      <span className="run-usage-cost" title={u.estimated ? "Estimated by the engine from the run's log: the harness reports usage only when a turn completes, and this run was stopped inside one." : undefined}>
        {u.estimated ? "≈ " : ""}
        {fmtCostOf(u)}
      </span>
      <span>
        in <strong>{fmtTokens(u.inputTokens)}</strong>
      </span>
      <span>
        out <strong>{fmtTokens(u.outputTokens)}</strong>
      </span>
      <span>
        cache r/w <strong>{fmtTokens(u.cacheReadTokens)}</strong> / <strong>{fmtTokens(u.cacheWriteTokens)}</strong>
      </span>
      <span>
        total <strong>{fmtTokens(u.totalTokens)}</strong>
      </span>
      {u.turns !== undefined && (
        <span>
          <strong>{u.turns}</strong> turns
        </span>
      )}
      {models.length > 0 && (
        <span className="run-usage-models">
          {models.map(([m, mu]) => (
            <span
              key={m}
              className="chip chip-effort"
              title={`${m}\nin ${mu.inputTokens.toLocaleString()} · out ${mu.outputTokens.toLocaleString()} · cache read ${mu.cacheReadTokens.toLocaleString()} · cache write ${mu.cacheWriteTokens.toLocaleString()}`}
            >
              {shortModel(m)} {fmtUsd(mu.costUsd)}
            </span>
          ))}
        </span>
      )}
    </div>
  );
}

function confirmStop(r: Pick<RunRecord, "label">): boolean {
  return window.confirm(`Stop ${r.label}? The agent is killed mid-run; any half-done work stays as is.`);
}

function RunningCard({
  run,
  now,
  onOpenTarget,
  onView,
  onStop,
}: {
  run: RunRecord;
  now: number;
  onOpenTarget: (t: RunTarget) => void;
  onView: () => void;
  onStop: () => void;
}) {
  const [last, setLast] = useState<string | null>(null);
  // Peek at the log every 3s for the latest activity line.
  useEffect(() => {
    let alive = true;
    let t: ReturnType<typeof setTimeout> | undefined;
    const tick = () =>
      fetchRunLog(run.id)
        .then((l) => alive && setLast(lastActivity(l.events)))
        .catch(() => {})
        .finally(() => {
          if (alive) t = setTimeout(tick, 3000);
        });
    tick();
    return () => {
      alive = false;
      if (t) clearTimeout(t);
    };
  }, [run.id]);

  return (
    <article className="card agent-card is-running">
      <div className="card-top">
        <span className="agent-name">
          <span className="agent-dot" />
          {runAgentName(run)}
        </span>
        <span className="agent-elapsed">{fmtDuration(runDuration(run, now))}</span>
      </div>
      <p className="agent-label">{run.label}</p>
      <div className="card-meta">
        <TargetChip target={run.target} onOpen={onOpenTarget} />
        <span className="pill pill-label">{run.kind}</span>
        {run.model && <span className="pill pill-team">{run.model}</span>}
        {run.startedBy && run.startedBy.kind !== "person" && (
          <span className="pill pill-label" title="What started this run">
            {startedByWords(run.startedBy)}
          </span>
        )}
        {run.harness && (
          <span className="pill pill-label" title={run.fallbackOf ? `Harness. Took over from run ${run.fallbackOf} on another harness.` : "Harness (agent CLI) this run is executed with"}>
            {run.harness}
            {run.fallbackOf ? " (fallback)" : ""}
          </span>
        )}
      </div>
      <p className="card-log agent-last" title={last ?? undefined}>
        {last ?? "Starting…"}
      </p>
      <div className="card-actions">
        <button className="btn btn-ghost btn-sm" onClick={onView}>
          Open Run
        </button>
        <button className="btn btn-ghost btn-danger btn-sm" onClick={onStop}>
          Stop
        </button>
      </div>
    </article>
  );
}

/** The run's log as the harness wrote it (the run page's "Log" view): where the file is, what the run used, and the event feed. */
function RunLogPanel({ runId }: { runId: string }) {
  const [run, setRun] = useState<RunRecord | undefined>();
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let alive = true;
    let t: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const l = await fetchRunLog(runId);
        if (!alive) return;
        setRun(l.run);
        setEvents(l.events);
        setErr(null);
        setLoaded(true);
        if (l.active) t = setTimeout(tick, 1500);
      } catch (e) {
        if (!alive) return;
        setErr((e as Error).message);
        setLoaded(true);
        t = setTimeout(tick, 4000);
      }
    };
    tick();
    return () => {
      alive = false;
      if (t) clearTimeout(t);
    };
  }, [runId]);
  const copy = async () => {
    if (!run) return;
    try {
      await navigator.clipboard.writeText(run.logFile);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* clipboard blocked */
    }
  };
  return (
    <>
      {run && (
        <div className="drawer-toolbar">
          <code className="run-path" title={run.logFile}>
            {run.logFile}
          </code>
          <button className="btn btn-ghost btn-sm" onClick={copy}>
            {copied ? "Copied" : "Copy Raw Path"}
          </button>
          {run.pid && <span className="mono faint">pid {run.pid}</span>}
          {run.exitCode !== undefined && run.exitCode !== null && <span className="mono faint">exit {run.exitCode}</span>}
        </div>
      )}
      {run?.usage ? <UsageBlock u={run.usage} /> : run && run.status !== "running" ? <div className="run-usage faint">No usage reported for this run.</div> : null}
      {err && <div className="banner banner-error">Log: {err}</div>}
      <RunFeed events={events} loaded={loaded} emptyText="No events in this log yet." />
    </>
  );
}

/**
 * Every agent run the server launched: running now, recent, and their logs —
 * or, as "flows", the runs each work item went through. Which of the two is
 * shown, the flow that is selected and the run that is open are the address
 * (/runs, /runs/<runId>, /runs/flows/<key>, /runs/compare?a=&b=), so each can
 * be linked to. A run opens as its page; what can be done to it there — stop,
 * resume, retry — goes through the endpoints the server has for them.
 */
export function Agents({ runs, features, onOpenTarget, onToast }: Props) {
  const now = useNow(1000);
  const route = useRoute();
  const view: "runs" | "flows" = route.section === "runs" && route.view === "flows" ? "flows" : "runs";
  const flowKey = view === "flows" ? route.flow ?? null : null;
  const routeRun = route.section === "runs" && view === "runs" ? route.runId ?? null : null;
  const compare = route.section === "runs" && route.view === "compare" ? route.compare : undefined;
  const setOpenRun = (id: string) => navigate({ section: "runs", view: "runs", runId: id });
  const capabilities = useHarnessCapabilities();
  const running = useContext(RunningContext);
  const [status, setStatus] = useState<string>("");
  const [who, setWho] = useState<string>("");
  const [q, setQ] = useState("");
  const selectFlow = useCallback((key: string | null) => {
    navigate({ section: "runs", view: "flows", ...(key ? { flow: key } : {}) }, { replace: true });
  }, []);

  const finished = useMemo(() => runs.recent.filter((r) => r.status !== "running"), [runs.recent]);
  const whoOpts = useMemo(() => {
    const s = new Set<string>();
    finished.forEach((r) => {
      s.add(runAgentName(r));
    });
    return [...s].sort();
  }, [finished]);
  const rows = useMemo(
    () =>
      finished.filter(
        (r) =>
          (!status || r.status === status) &&
          (!who || runAgentName(r) === who) &&
          (!q || `${r.label} ${r.name} ${r.target?.key ?? ""} ${r.target?.type ?? ""}`.toLowerCase().includes(q.toLowerCase())),
      ),
    [finished, status, who, q],
  );

  /** Stop a run: one of the lists, or — a live run that is in neither yet — one known by its id alone. */
  const stop = async (r: Pick<RunRecord, "id" | "label">) => {
    if (!confirmStop(r)) return;
    try {
      await stopRun(r.id);
      onToast(`Stopped ${r.label}`, "ok");
    } catch (e) {
      onToast(`Stop failed: ${(e as Error).message}`, "err");
    } finally {
      runs.refresh();
    }
  };

  if (runs.available === false) {
    return (
      <div className="view-scroll">
        <div className="empty-state">
          <h2>Agent Runs Aren't Available Yet</h2>
          <p>This server doesn't expose <code>/api/runs</code> yet.</p>
        </div>
      </div>
    );
  }

  const all = [...runs.running, ...runs.recent.filter((r) => !runs.running.some((x) => x.id === r.id))];

  // /runs/compare?a=&b=: two runs side by side.
  if (compare) return <ComparePage a={compare.a} b={compare.b} records={all} />;

  // /runs/<runId>: the run page — graph, timeline, inspector — in place of the list.
  if (routeRun) {
    const record = all.find((r) => r.id === routeRun);
    const key = record?.target?.type === "feature" ? record.target.key : undefined;
    const feature = key ? features.find((f) => f.key === key) : undefined;
    // The run whose session this one resumed: the latest earlier run of that session.
    const resumedFromRun = record?.resumedFrom
      ? all
          .filter((r) => r.id !== record.id && r.sessionId === record.resumedFrom && r.startedAt <= record.startedAt)
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]?.id
      : undefined;
    const act = async (id: ControlId) => {
      // A live run that is in neither list (it started a moment ago, or the list is cut off) is still stopped by its id.
      if (id === "stop") return stop(record ?? { id: routeRun, label: `run ${routeRun}` });
      if (!record || !key) return;
      try {
        if (id === "resume") {
          await resumeFeature(key);
          onToast(`Resuming the interrupted step of ${key}`, "ok");
        } else {
          await sendIntent({ kind: "retry", key });
          onToast(`Retrying ${key}`, "ok");
        }
        running.poke();
      } catch (e) {
        onToast(`${id === "resume" ? "Resume" : "Retry"} failed: ${(e as Error).message}`, "err");
      } finally {
        runs.refresh();
      }
    };
    return (
      <RunPage
        runId={routeRun}
        node={route.node}
        record={record}
        onOpenTarget={(t) => onOpenTarget(t as RunTarget)}
        controlsFor={(live) => runControls({ run: record, live, feature: feature ? { key: feature.key, stage: feature.stage } : null, capabilities: record ? capabilities[record.harness ?? ""] ?? capabilities[""] : undefined, busy: key ? running.stateFor(key).step : false })}
        onControl={(id) => void act(id)}
        resumedFromRun={resumedFromRun}
        renderLog={() => <RunLogPanel runId={routeRun} />}
      />
    );
  }

  return (
    <div className="view-scroll">
      {view === "flows" ? (
        <Flows selectedKey={flowKey} onSelect={selectFlow} onOpenTarget={onOpenTarget} />
      ) : (
      <>
      <section className="agents-section">
        <header className="view-group-head agents-head">
          <span className="column-title">Running Now</span>
          <span className="column-count">{runs.running.length}</span>
        </header>
        {runs.running.length === 0 ? (
          <div className="empty-state agents-empty">
            <h2>No Agents Running</h2>
            <p>
              Agents start when you press <strong>Trigger</strong> on a board card, ask or instruct the agents in a
              feature, start a run on demand, or use an action on the screen of an optional module — and on the
              scheduled tick.
            </p>
          </div>
        ) : (
          <div className="card-grid">
            {runs.running.map((r) => (
              <RunningCard
                key={r.id}
                run={r}
                now={now}
                onOpenTarget={onOpenTarget}
                onView={() => setOpenRun(r.id)}
                onStop={() => stop(r)}
              />
            ))}
          </div>
        )}
      </section>

      <section className="agents-section">
        <header className="view-group-head agents-head">
          <span className="column-title">Recent</span>
          <span className="column-count">{finished.length}</span>
        </header>
        <div className="pool-toolbar">
          <input className="input pool-search" placeholder="Search action, target, job name…" value={q} onChange={(e) => setQ(e.target.value)} />
          <label className="pool-ctl">
            Status
            <select className="select" value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">All</option>
              {(["done", "failed", "stopped", "interrupted", "orphaned"] as RunStatus[]).map((s) => (
                <option key={s} value={s}>
                  {s.charAt(0).toUpperCase() + s.slice(1)} ({finished.filter((r) => r.status === s).length})
                </option>
              ))}
            </select>
          </label>
          <label className="pool-ctl">
            Agent
            <select className="select" value={who} onChange={(e) => setWho(e.target.value)}>
              <option value="">All</option>
              {whoOpts.map((w) => (
                <option key={w} value={w}>
                  {w} ({finished.filter((r) => runAgentName(r) === w).length})
                </option>
              ))}
            </select>
          </label>
          <span className="pool-count">
            {rows.length} of {finished.length}
          </span>
        </div>
        {rows.length === 0 ? (
          <p className="empty pool-none">{finished.length === 0 ? "No finished runs yet." : "No runs match these filters."}</p>
        ) : (
          <div className="table-wrap">
            <table className="rtable">
              <thead>
                <tr>
                  <th>Agent / Action</th>
                  <th>Target</th>
                  <th>Status</th>
                  <th>Duration</th>
                  <th className="num">Cost</th>
                  <th>Ended</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="rtable-row" onClick={() => setOpenRun(r.id)}>
                    <td className="rtable-title">
                      <span className="agent-name-mono">{runAgentName(r)}</span>
                      <div className="faint">
                        {r.label}
                        {r.model ? ` · ${shortModel(r.model)}` : ""}
                        {r.harness ? ` · ${r.harness}` : ""}
                        {r.fallbackOf ? " (fallback)" : ""}
                      </div>
                      {r.startedBy && (
                        <div className="au-by" title="What started this run">
                          {startedByWords(r.startedBy)}
                        </div>
                      )}
                    </td>
                    <td>
                      <TargetChip target={r.target} onOpen={onOpenTarget} />
                    </td>
                    <td title={r.endReason}>
                      <StatusPill status={r.status} />
                      {r.recoveryOf && <span className="faint small"> {r.resumed ? "resumed" : "recovery"}</span>}
                      {r.exitCode !== undefined && r.exitCode !== null && r.status === "failed" && (
                        <span className="faint mono"> exit {r.exitCode}</span>
                      )}
                    </td>
                    <td className="small nowrap">{fmtDuration(runDuration(r, now))}</td>
                    <td className="num small" title={r.usage ? usageTooltip(r.usage) : "No usage reported"}>
                      {r.usage ? fmtCostOf(r.usage) : <span className="faint">—</span>}
                    </td>
                    <td className="faint nowrap">{r.endedAt ? timeAgo(r.endedAt) : "—"}</td>
                    <td>
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenRun(r.id);
                        }}
                      >
                        Open Run
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      </>
      )}

    </div>
  );
}
