import { useContext, useState } from "react";
import { runTests } from "../api";
import { agentNameOf, useAppConfig } from "../appConfig";
import { RunningContext, useRunState } from "../useRunning";
import {
  TEST_LAYERS,
  type CaseStatus,
  type IterationResult,
  type TestCase,
  type TestEvidence,
  type TestIteration,
  type TestReport as Report,
} from "../types";
import { Markdown } from "./Markdown";
import type { Feature } from "../types";
import { lifecycleNow, stageOf } from "../work/workflow";

/**
 * On-demand test round for a feature whose PR is open. The feature stays in
 * PR review (the PR jobs keep watching it); only a failing round moves it.
 */
export function RunTestsButton({ feature, disabled, className = "btn btn-ghost" }: { feature: Feature; disabled?: boolean; className?: string }) {
  const [busy, setBusy] = useState(false);
  const { poke } = useContext(RunningContext);
  const run = useRunState(feature.key);
  // Offered where the workflow holds the item for its open pull requests.
  if (stageOf(lifecycleNow(), feature.stage)?.until !== "pr-merged" || !feature.work.some((w) => w.branch)) return null;
  const onClick = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!window.confirm(`Run a test round on ${feature.key}'s open PR?\n\nUnit, integration, e2e (may provision a hosted test environment, when one is configured) and UI. The feature stays where it is; if a test fails it goes back with a bug report.`)) return;
    setBusy(true);
    try {
      await runTests(feature.key);
      poke();
    } catch (err) {
      window.alert((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      className={className}
      disabled={disabled || busy || run.testing}
      onClick={onClick}
      title={run.testing ? "A test round is already running" : "Test the open PR (unit, integration, e2e, UI) without leaving PR review"}
    >
      {run.testing ? "Testing…" : "Run Tests"}
    </button>
  );
}

const RESULT_TONE: Record<IterationResult | CaseStatus, string> = {
  running: "active",
  pass: "done",
  partial: "warn",
  fail: "bad",
  blocked: "warn",
  skipped: "muted",
};

function fmt(ts?: string): string {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return ts;
  }
}

function evidenceUrl(key: string, p: string): string {
  return `/api/features/${encodeURIComponent(key)}/evidence/${p.split("/").map(encodeURIComponent).join("/")}`;
}

function Evidence({ featureKey, e }: { featureKey: string; e: TestEvidence }) {
  const url = e.path ? evidenceUrl(featureKey, e.path) : undefined;
  return (
    <div className="evidence">
      <div className="evidence-head">
        <span className="evidence-kind">{e.kind.replace(/_/g, " ")}</span>
        <span>{e.title}</span>
        {url && (
          <a href={url} target="_blank" rel="noreferrer" className="evidence-open">
            Open
          </a>
        )}
      </div>
      {url && e.kind === "screenshot" && (
        <a href={url} target="_blank" rel="noreferrer">
          <img className="evidence-shot" src={url} alt={e.title} loading="lazy" />
        </a>
      )}
      {e.content && <pre className="testrun-details">{e.content}</pre>}
    </div>
  );
}

function CaseRow({ featureKey, c }: { featureKey: string; c: TestCase }) {
  return (
    <details className={`testrun testcase testrun-${c.status}`}>
      <summary>
        <span className={`badge badge-${RESULT_TONE[c.status]}`}>{c.status}</span>
        <span className="testcase-layer">{c.layer}</span>
        <span className="testrun-summary">{c.name}</span>
        <span className="testrun-time">
          {c.evidence.length} evidence{c.repo ? ` · ${c.repo}` : ""}
        </span>
      </summary>
      <dl className="testcase-facts">
        {c.criterion && (
          <>
            <dt>Criterion</dt>
            <dd>{c.criterion}</dd>
          </>
        )}
        {c.command && (
          <>
            <dt>Ran</dt>
            <dd>
              <code>{c.command}</code>
            </dd>
          </>
        )}
        {c.counts && (
          <>
            <dt>Counts</dt>
            <dd>
              {c.counts.passed ?? 0} passed · {c.counts.failed ?? 0} failed · {c.counts.skipped ?? 0} skipped
            </dd>
          </>
        )}
        {c.expected && (
          <>
            <dt>Expected</dt>
            <dd>{c.expected}</dd>
          </>
        )}
        {c.actual && (
          <>
            <dt>Actual</dt>
            <dd>{c.actual}</dd>
          </>
        )}
        {c.reason && (
          <>
            <dt>Reason</dt>
            <dd>{c.reason}</dd>
          </>
        )}
      </dl>
      {c.evidence.map((e, i) => (
        <Evidence key={i} featureKey={featureKey} e={e} />
      ))}
    </details>
  );
}

function LayerTable({ cases }: { cases: TestCase[] }) {
  return (
    <table className="layer-table">
      <thead>
        <tr>
          <th>Layer</th>
          <th>Pass</th>
          <th>Fail</th>
          <th>Blocked</th>
          <th>Skipped</th>
        </tr>
      </thead>
      <tbody>
        {TEST_LAYERS.map((l) => {
          const of = (s: CaseStatus) => cases.filter((c) => c.layer === l && c.status === s).length;
          return (
            <tr key={l}>
              <td>{l}</td>
              <td className={of("pass") ? "n-pass" : ""}>{of("pass")}</td>
              <td className={of("fail") ? "n-fail" : ""}>{of("fail")}</td>
              <td className={of("blocked") ? "n-blocked" : ""}>{of("blocked")}</td>
              <td>{of("skipped")}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Round({ featureKey, it, open }: { featureKey: string; it: TestIteration; open: boolean }) {
  // A failed round goes back to whoever works the stage it was sent to (config `workflow.stages`).
  const cfg = useAppConfig();
  const implementer = agentNameOf(cfg, it.nextStage ? cfg.stageAgents[it.nextStage] : undefined, "the agent of the stage it went back to");
  const env = it.env;
  return (
    <details className={`testrun testround testrun-${it.result}`} open={open}>
      <summary>
        <span className={`badge badge-${RESULT_TONE[it.result]}`}>{it.result}</span>
        <span className="testrun-summary">
          Round {it.n}
          {it.nextStage ? ` → ${it.nextStage.replace(/_/g, " ")}` : ""}
        </span>
        <span className="testrun-time">{fmt(it.finishedAt ?? it.startedAt)}</span>
      </summary>
      {env && (
        <p className="testround-env">
          {[env.kind, env.url, env.instance && `${env.provider ?? "instance"} ${env.instance}`, env.webTag && `image ${env.webTag}`]
            .filter(Boolean)
            .join(" · ")}
          {env.commits &&
            ` · ${Object.entries(env.commits)
              .map(([r, sha]) => `${r}@${sha.slice(0, 10)}`)
              .join(", ")}`}
        </p>
      )}
      {it.summary && <p className="testround-summary">{it.summary}</p>}
      <LayerTable cases={it.cases} />
      {it.bugReport && (
        <div className="testround-bug">
          <h4>Bug report sent to {implementer}</h4>
          <Markdown source={it.bugReport} />
        </div>
      )}
      <div className="testruns">
        {it.cases.map((c) => (
          <CaseRow key={c.id} featureKey={featureKey} c={c} />
        ))}
      </div>
    </details>
  );
}

export function TestReportView({ featureKey, report }: { featureKey: string; report?: Report }) {
  const [showAll, setShowAll] = useState(false);
  if (!report || report.iterations.length === 0) return <p className="empty">No test rounds yet.</p>;
  const rounds = [...report.iterations].reverse();
  const last = rounds[0];
  const verdict = report.verdict ?? last.result;
  const failed = report.iterations.filter((it) => it.result === "fail").length;
  const shown = showAll ? rounds : rounds.slice(0, 3);
  return (
    <div className="testreport">
      <div className="testreport-head">
        <span className={`badge badge-${RESULT_TONE[verdict]}`}>{verdict}</span>
        <span>
          {report.iterations.length} round{report.iterations.length === 1 ? "" : "s"} · {failed} failed
        </span>
        <a className="btn btn-ghost btn-sm" href={`/api/features/${encodeURIComponent(featureKey)}/test-report.md`} download>
          Download Report
        </a>
      </div>
      {report.coverage && (
        <details className="testreport-block" open>
          <summary>Coverage and Gaps</summary>
          <Markdown source={report.coverage} />
        </details>
      )}
      {report.manualChecks && (
        <details className="testreport-block">
          <summary>Still to Check by Hand</summary>
          <Markdown source={report.manualChecks} />
        </details>
      )}
      <div className="testruns">
        {shown.map((it, i) => (
          <Round key={it.n} featureKey={featureKey} it={it} open={i === 0} />
        ))}
      </div>
      {rounds.length > shown.length && (
        <button className="btn btn-ghost btn-sm" onClick={() => setShowAll(true)}>
          Show All {rounds.length} Rounds
        </button>
      )}
    </div>
  );
}
