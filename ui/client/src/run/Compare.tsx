/**
 * Two runs side by side (/runs/compare?a=<id>&b=<id>): duration, tokens by
 * type, cost, turns and tool calls, the difference of the second against the
 * first, and the tools each used. CompareView draws two traces it is given;
 * ComparePage reads them from the server and lets the second run be chosen
 * among the other runs of the same agent.
 */
import { Link } from "../shell/Link";
import { buildPath } from "../shell/router";
import { navigate } from "../shell/useRoute";
import { Icon } from "./bits";
import { comparable, compareRuns, figuresOf, type RunFigures } from "./compareModel";
import type { FollowerSnapshot } from "./runStream";
import type { RunRecordLike } from "./summary";
import { useTrace } from "./useTrace";

type Rec = RunRecordLike & { name?: string };

function RunHead({ slot, f }: { slot: "A" | "B"; f: RunFigures }) {
  return (
    <>
      <span className="cmp-slot">{slot}</span>{" "}
      <Link to={buildPath({ section: "runs", view: "runs", runId: f.runId })}>
        {f.summary.agent}
        {f.summary.label ? ` · ${f.summary.label}` : ""}
      </Link>
      <span className="cmp-id">{f.runId}</span>
    </>
  );
}

export function CompareView({ a, b, now }: { a: { snapshot: FollowerSnapshot; record?: RunRecordLike }; b: { snapshot: FollowerSnapshot; record?: RunRecordLike }; now?: number }) {
  const fa = figuresOf(a.snapshot.state, a.record, now);
  const fb = figuresOf(b.snapshot.state, b.record, now);
  const missing = [a, b].filter((x) => x.snapshot.connection === "missing").length;
  const loading = [a, b].some((x) => x.snapshot.connection === "loading" && x.snapshot.state.count === 0);
  if (missing)
    return (
      <div className="banner" role="alert">
        <strong>{missing === 2 ? "Neither run has a trace." : "One of the runs has no trace."}</strong> The server does not know it, or its log is gone.
      </div>
    );
  if (loading) return <p className="run-loading">Loading the two traces…</p>;
  const c = compareRuns(fa, fb);
  return (
    <div className="cmp">
      {c.notes.length > 0 && (
        <ul className="cmp-notes" role="status">
          {c.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
      <table className="cmp-table">
        <caption className="sr-only">The two runs, figure by figure; the last column is run B against run A</caption>
        <thead>
          <tr>
            <th scope="col">Figure</th>
            <th scope="col">
              <RunHead slot="A" f={fa} />
            </th>
            <th scope="col">
              <RunHead slot="B" f={fb} />
            </th>
            <th scope="col">B against A</th>
          </tr>
        </thead>
        <tbody>
          {c.rows.map((r) => (
            <tr key={r.id}>
              <th scope="row">{r.label}</th>
              <td>{r.a}</td>
              <td>{r.b}</td>
              <td className={`cmp-delta cmp-${r.trend}`}>
                {r.trend === "up" ? "more: " : r.trend === "down" ? "less: " : ""}
                {r.delta}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <h2 className="cmp-h">Tool mix</h2>
      {c.tools.length === 0 ? (
        <p className="run-loading">Neither run called a tool.</p>
      ) : (
        <table className="cmp-table cmp-tools">
          <caption className="sr-only">Calls per tool in each run, with the share of the run's calls</caption>
          <thead>
            <tr>
              <th scope="col">Tool</th>
              <th scope="col">A</th>
              <th scope="col">B</th>
            </tr>
          </thead>
          <tbody>
            {c.tools.map((t) => (
              <tr key={t.name}>
                <th scope="row">{t.name}</th>
                {(["a", "b"] as const).map((k) => {
                  const calls = t[k];
                  const errors = k === "a" ? t.aErrors : t.bErrors;
                  const share = k === "a" ? t.aShare : t.bShare;
                  return (
                    <td key={k}>
                      <span className="cmp-bar" aria-hidden="true">
                        <span className={`cmp-bar-fill cmp-bar-${k}`} style={{ width: `${share}%` }} />
                      </span>
                      <span className="cmp-calls">
                        {calls} {calls === 1 ? "call" : "calls"} · {share}%{errors ? ` · ${errors} failed` : ""}
                      </span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Loaded({ a, b, records }: { a: string; b: string; records: Rec[] }) {
  const sa = useTrace(a);
  const sb = useTrace(b);
  return <CompareView a={{ snapshot: sa, record: records.find((r) => r.id === a) }} b={{ snapshot: sb, record: records.find((r) => r.id === b) }} now={Date.now()} />;
}

export function ComparePage({ a, b, records }: { a: string; b?: string; records: Rec[] }) {
  const base = records.find((r) => r.id === a);
  const others = comparable(base, records);
  const pick = (id: string) => navigate({ section: "runs", view: "compare", compare: { a, ...(id ? { b: id } : {}) } }, { replace: true });
  return (
    <div className="run-page cmp-page">
      <header className="run-head">
        <div className="run-head-top">
          <Link to={buildPath({ section: "runs", view: "runs", runId: a })} className="run-back" aria-label="Back to the run">
            <Icon name="back" />
            Run
          </Link>
          <h1 className="run-title">
            <span className="run-agent">Compare runs</span>
          </h1>
          <label className="run-ctl">
            <span>Compare with</span>
            <select className="select" value={b ?? ""} onChange={(e) => pick(e.target.value)}>
              <option value="">Choose a run of the same agent…</option>
              {b && !others.some((r) => r.id === b) && <option value={b}>run {b}</option>}
              {others.map((r) => (
                <option key={r.id} value={r.id}>
                  {(r.startedAt ?? "").slice(0, 16).replace("T", " ")} · {r.status ?? "unknown"} · {r.label ?? r.id}
                </option>
              ))}
            </select>
          </label>
          {b && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate({ section: "runs", view: "compare", compare: { a: b, b: a } }, { replace: true })}>
              Swap A and B
            </button>
          )}
        </div>
      </header>
      {b ? <Loaded key={`${a}:${b}`} a={a} b={b} records={records} /> : <p className="run-loading">{others.length ? "Choose the run to compare with." : "There is no other run of this agent in the recent list to compare with."}</p>}
    </div>
  );
}
