/**
 * The activity strip: what is running now, one lane per run on a shared time
 * axis that ends at "now". A lane is a link to its run. Runs that ended a
 * few minutes ago stay for a moment, so a short run is not missed.
 */
import { Link } from "../shell/Link";
import { buildPath } from "../shell/router";
import { fmtDuration } from "../runTypes";
import type { Activity, Lane } from "./activity";
import { useLastStep } from "./lastStep";
import { RunStatusMark } from "./marks";

function LaneRow({ lane, now }: { lane: Lane; now: number }) {
  const line = useLastStep(lane.live ? lane.runId : null);
  const took = fmtDuration((lane.live ? now : lane.endMs) - lane.startMs);
  return (
    <li className={`act-lane${lane.live ? " is-live" : ""}`}>
      <Link to={buildPath({ section: "runs", view: "runs", runId: lane.runId })} className="act-link" aria-label={`${lane.agent}${lane.target ? ` on ${lane.target}` : ""}, ${lane.status}, ${took}. Open the run.`}>
        <span className="act-who">
          <RunStatusMark status={lane.status} compact />
          <span className="act-agent">{lane.agent}</span>
          {lane.target && <span className="act-target">{lane.target}</span>}
        </span>
        <span className="act-track" aria-hidden="true">
          <span className={`act-bar act-bar-${lane.status}${lane.clipped ? " is-clipped" : ""}`} style={{ left: `${lane.left}%`, width: `${lane.width}%` }} />
        </span>
        <span className="act-now" title={line}>
          {lane.live ? (line ?? lane.label ?? "Starting…") : lane.label}
        </span>
        <span className="act-took">{took}</span>
      </Link>
    </li>
  );
}

export function ActivityStrip({ activity, now }: { activity: Activity; now: number }) {
  const { lanes, ticks, running } = activity;
  return (
    <section className="act" aria-label="Activity: runs in progress">
      <header className="act-head">
        <h2 className="act-title">Activity</h2>
        <span className="act-count" role="status">
          {running === 0 ? "Nothing is running" : `${running} running`}
          {lanes.length > running ? ` · ${lanes.length - running} just ended` : ""}
        </span>
        <Link to={buildPath({ section: "runs", view: "runs" })} className="act-all">
          All runs
        </Link>
      </header>
      {lanes.length > 0 && (
        <>
          <ol className="act-lanes">
            {lanes.map((l) => (
              <LaneRow key={l.runId} lane={l} now={now} />
            ))}
          </ol>
          <div className="act-axis" aria-hidden="true">
            <span className="act-axis-pad" />
            <span className="act-axis-track">
              {ticks.map((t) => (
                <span key={t.at} className="act-tick" style={{ left: `${t.left}%` }}>
                  {t.label}
                </span>
              ))}
            </span>
          </div>
        </>
      )}
    </section>
  );
}
