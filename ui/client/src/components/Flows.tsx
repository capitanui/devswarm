import { trackerName, useAppConfig } from "../appConfig";
import { useEffect, useMemo, useState } from "react";
import { fetchFlows, fmtDuration, fmtTokens, fmtUsd, type FlowSummary, type RunTarget } from "../runTypes";
import { agentDisplayName, type Feature } from "../types";
import { HandoffTimeline, StageRail, type HandoffLabels } from "../work/HandoffTimeline";
import { buildHandoff, waitingOf } from "../work/handoff";
import { useFlow } from "../work/useFlow";
import { stageText, type Lifecycle } from "../work/workflow";
import { StageBadge } from "./StageBadge";
import { timeAgo } from "./timeAgo";

interface Props {
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
  onOpenTarget: (t: RunTarget) => void;
}

/** Jobs that touch every work item in passing; hidden from the timeline unless asked for. */
const NOISE_AGENTS: ReadonlySet<string> = new Set(["tracker-sync"]);

/** What stages and agents are called: the workflow's own names for its stages. */
const labelsFor = (l: Lifecycle): HandoffLabels => ({ stage: (s) => stageText(l, s), agent: agentDisplayName });

/**
 * One work item's hand-offs: the stage rail and the timeline of runs, gates
 * and moves (work/HandoffTimeline.tsx). `feature` adds what is waiting on
 * the person now as the last nodes.
 */
export function FlowDetail({ flowKey, feature, onOpenTarget, compact }: { flowKey: string; feature?: Feature | null; onOpenTarget?: Props["onOpenTarget"]; compact?: boolean }) {
  const { flow, error } = useFlow(flowKey);
  const [newestFirst, setNewestFirst] = useState(!compact);
  const [showNoise, setShowNoise] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const live = !!flow?.items.some((i) => i.type !== "event" && i.status === "running");
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);
  // The workflow the server describes: a workflow edit shows here when the config is read again.
  const lifecycle = useAppConfig().lifecycle;
  const LABELS = useMemo(() => labelsFor(lifecycle), [lifecycle]);
  const handoff = useMemo(() => (flow ? buildHandoff(flow, feature ? waitingOf(feature, lifecycle) : [], { hide: showNoise ? undefined : NOISE_AGENTS, lifecycle }) : null), [flow, feature, showNoise, lifecycle]);
  const noise = flow?.items.filter((i) => i.type !== "event" && NOISE_AGENTS.has(i.agent)).length ?? 0;

  if (error && !flow) return <div className="banner banner-error">Hand-offs: {error}</div>;
  if (!flow || !handoff) return <p className="empty">Loading…</p>;

  return (
    <div className="flow-detail">
      {!compact && (
        <header className="flow-head">
          <div className="drawer-key-row">
            {onOpenTarget ? (
              <button type="button" className="card-key flow-key-btn" onClick={() => onOpenTarget({ type: "feature", key: flow.key })} title="Open the work item">
                {flow.key}
              </button>
            ) : (
              <span className="card-key">{flow.key}</span>
            )}
            <StageBadge stage={flow.stage} />
          </div>
          <h2 className="drawer-title">{flow.title}</h2>
        </header>
      )}
      <p className="flow-metrics faint small">
        <span>{flow.totals.steps} agent steps</span>
        <span>{fmtDuration(flow.totals.durationMs)} agent time</span>
        <span>{fmtTokens(flow.totals.tokens)} tokens</span>
        <span title="Runs of their own only; a sub-agent inside another run is paid for by that run">{fmtUsd(flow.totals.costUsd)} in direct runs</span>
        {!compact && flow.issueUrl && (
          <a href={flow.issueUrl} target="_blank" rel="noreferrer">
            {trackerName()} ↗
          </a>
        )}
      </p>

      <StageRail handoff={handoff} labels={LABELS} />

      <div className="pool-toolbar flow-toolbar">
        <div className="seg" role="group" aria-label="Order">
          <button type="button" className={`seg-btn${newestFirst ? " is-on" : ""}`} aria-pressed={newestFirst} onClick={() => setNewestFirst(true)}>
            Newest First
          </button>
          <button type="button" className={`seg-btn${!newestFirst ? " is-on" : ""}`} aria-pressed={!newestFirst} onClick={() => setNewestFirst(false)}>
            Oldest First
          </button>
        </div>
        {noise > 0 && (
          <label className="pool-ctl">
            <input type="checkbox" checked={showNoise} onChange={(e) => setShowNoise(e.target.checked)} /> Show {trackerName()} syncs ({noise})
          </label>
        )}
      </div>

      <HandoffTimeline handoff={handoff} labels={LABELS} now={now} newestFirst={newestFirst} />
    </div>
  );
}

/** Runs → Flows: pick a work item, see every agent run it went through and what each handed on; each run opens as its page. */
export function Flows({ selectedKey, onSelect, onOpenTarget }: Props) {
  const [list, setList] = useState<FlowSummary[] | null>(null);
  const [q, setQ] = useState("");

  useEffect(() => {
    let alive = true;
    let t: ReturnType<typeof setTimeout> | undefined;
    const tick = () =>
      fetchFlows()
        .then((l) => alive && setList(l))
        .catch(() => alive && setList((x) => x ?? []))
        .finally(() => {
          if (alive) t = setTimeout(tick, 30000);
        });
    tick();
    return () => {
      alive = false;
      if (t) clearTimeout(t);
    };
  }, []);

  // Default to the most recently active task.
  useEffect(() => {
    if (!selectedKey && list && list.length > 0) onSelect(list[0].key);
  }, [selectedKey, list, onSelect]);

  const rows = useMemo(
    () => (list ?? []).filter((f) => !q || `${f.key} ${f.title}`.toLowerCase().includes(q.toLowerCase())),
    [list, q],
  );

  return (
    <div className="flows">
      <aside className="flows-list">
        <input className="input pool-search" placeholder="Search tasks…" value={q} onChange={(e) => setQ(e.target.value)} />
        {list === null ? (
          <p className="empty">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="empty">{list.length === 0 ? "No task has agent runs yet." : "No tasks match."}</p>
        ) : (
          <ul className="flows-tasks">
            {rows.map((f) => (
              <li key={f.key}>
                <button className={`flows-task${f.key === selectedKey ? " is-on" : ""}`} onClick={() => onSelect(f.key)}>
                  <span className="flows-task-top">
                    <span className="card-key">{f.key}</span>
                    {f.running && <span className="agent-dot" title="An agent is working on it now" />}
                    <StageBadge stage={f.stage} />
                  </span>
                  <span className="flows-task-title">{f.title}</span>
                  <span className="faint small">
                    {f.steps} {f.steps === 1 ? "step" : "steps"}{f.lastAt ? ` · ${timeAgo(f.lastAt)}` : ""}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </aside>
      <section className="flows-main">
        {selectedKey ? (
          <FlowDetail flowKey={selectedKey} onOpenTarget={onOpenTarget} />
        ) : (
          <p className="empty">Pick a task to see its flow.</p>
        )}
      </section>
    </div>
  );
}
