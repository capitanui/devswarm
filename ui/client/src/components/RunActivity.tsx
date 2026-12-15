import { useEffect, useState } from "react";
import { RunFeed } from "./RunFeed";
import { useRunState } from "../useRunning";
import { fetchRunLog } from "../api";
import { agentNameOf, agentSummaryOf, useAppConfig, useStageAgent } from "../appConfig";
import type { RunEvent, Stage } from "../types";
import { stageKnown, stageOf, stageText, type Lifecycle } from "../work/workflow";

/** Friendly waiting message for non-actionable stages (no next agent). */
function waitingMsg(stage: Stage, l: Lifecycle): string {
  if (!stageKnown(l, stage)) return "This stage is not in the current workflow — move the work item to a stage that is.";
  const def = stageOf(l, stage);
  if (def?.waits === "question") return "Waiting on you — answer the open question(s) above.";
  if (def?.waits === "gate") return "Waiting on you — approve/reject the gate above.";
  if (def?.waits === "signoff") return "Waiting on you — validate and sign off the gate above.";
  if (def?.kind === "wait") return def.until === "pr-merged" ? "Waiting for the pull requests to be merged." : "Waiting.";
  if (def?.kind === "agent") return "No agent works this stage (Settings → Workflow).";
  switch (stage) {
    case "blocked": return "Blocked — Retry once what it needs is there.";
    case "backlog": return "Parked in backlog — Resume to reactivate.";
    case "done": return "Done.";
    case "canceled": return "Canceled — closed without finishing.";
    case "failed": return "Failed — Retry to re-run.";
    default: return "Idle.";
  }
}

/**
 * Live feed of what the headless agent is doing for this feature. Polls the
 * run-log endpoint every ~1.5s while the run is active (and once on open).
 */
export function RunActivity({
  featureKey,
  stage,
  onTrigger,
}: {
  featureKey: string;
  stage: Stage;
  onTrigger: () => void;
}) {
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [active, setActive] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false); // collapsed by default
  const runningNow = useRunState(featureKey).step;

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      try {
        const log = await fetchRunLog(featureKey);
        if (!alive) return;
        setEvents(log.events);
        setActive(log.active);
        setLoaded(true);
        // Keep polling continuously: fast while a run is live, slower when
        // idle (so a newly-started run still appears without a manual refresh).
        timer = setTimeout(tick, log.active ? 1500 : 3000);
      } catch {
        if (alive) {
          setLoaded(true);
          timer = setTimeout(tick, 4000); // keep retrying through transient errors
        }
      }
    };
    tick();

    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [featureKey]);

  const nextAgent = useStageAgent(stage);
  // What the agent is called and does comes from its definition on the server.
  const appConfig = useAppConfig();
  const lifecycle = appConfig.lifecycle;
  const nextDesc = agentSummaryOf(appConfig, nextAgent);
  const nextName = agentNameOf(appConfig, nextAgent);

  return (
    <section className={`section run-activity${open ? " is-open" : ""}`}>
      <button className="section-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="section-caret">{open ? "▾" : "▸"}</span>
        <span className="section-title-text">Agent Activity</span>
        {active ? (
          <span className="run-badge run-badge-live">● Running…</span>
        ) : (
          loaded && events.length > 0 && <span className="run-badge">Last Run (Finished)</span>
        )}
      </button>

      {open && (
      <div className="section-body">
      {/* Clear status banner so a finished run never looks like a hung one. */}
      {loaded && !active && (
        nextAgent ? (
          <div className="run-status">
            <div className="run-next">
              <div className="run-next-title">
                Next: <code className="agent-name-mono">{nextName}</code>
              </div>
              {nextDesc && <div className="run-next-desc">{nextDesc}</div>}
            </div>
            <button
              className="btn btn-primary btn-sm"
              onClick={onTrigger}
              disabled={runningNow}
              title={runningNow ? "Already running" : undefined}
            >
              Trigger {nextName}
            </button>
          </div>
        ) : (
          <div className="run-status">
            <span className="run-status-msg">{waitingMsg(stage, lifecycle)}</span>
          </div>
        )
      )}
      {active && (
        <div className="run-status run-status-live">
          <span className="run-status-msg">
            Running <code className="agent-name-mono">{nextName || stageText(lifecycle, stage)}</code>
            {nextDesc ? ` — ${nextDesc}` : ` (stage “${stageText(lifecycle, stage)}”)`} — live below.
          </span>
        </div>
      )}

      <RunFeed events={events} loaded={loaded} emptyText="No agent run yet — press Trigger to start one." />
      </div>
      )}
    </section>
  );
}
