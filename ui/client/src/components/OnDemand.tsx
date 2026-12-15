import { agentNameOf, useAppConfig, useCodeHost } from "../appConfig";
import { useEffect, useMemo, useState } from "react";
import { fetchRepos, type RepoInfo } from "../api";
import {
  ACTIVE,
  cancelRun,
  fetchRun,
  reportUrl,
  startRun,
  type NewRun,
  type OnDemandPrefill,
  type OnDemandRun,
  type OnDemandRunLite,
  type RunStatus,
  type TestLayer,
} from "../onDemand";
import type { Feature } from "../types";
import { Section } from "./Drawer";
import { LogStream } from "./LogStream";
import { Markdown } from "./Markdown";
import { TestReportView } from "./TestReport";
import { timeAgo } from "./timeAgo";

interface Props {
  data: { runs: OnDemandRunLite[]; error: string | null; refresh: () => void };
  features: Feature[];
  onToast: (text: string, kind: "ok" | "err") => void;
  /** A prefill sent from another tab opens the form with it. */
  prefill: OnDemandPrefill | null;
  onPrefillConsumed: () => void;
  onOpenFeature: (key: string) => void;
}

const STATUS_LABEL: Record<RunStatus, string> = {
  queued: "Queued",
  analyzing: "Analyzing",
  testing: "Testing",
  done: "Done",
  failed: "Failed",
  canceled: "Canceled",
};

function StatusBadge({ status, verdict }: { status: RunStatus; verdict?: OnDemandRun["verdict"] }) {
  if (ACTIVE.includes(status)) return <span className="badge badge-active badge-nocap">{STATUS_LABEL[status]}…</span>;
  if (status === "done" && verdict) {
    const tone = verdict === "pass" ? "done" : verdict === "partial" ? "warn" : "bad";
    return <span className={`badge badge-${tone} badge-nocap`}>{verdict === "pass" ? "Passed" : verdict === "partial" ? "Partial" : verdict === "fail" ? "Failed Tests" : "Blocked"}</span>;
  }
  if (status === "done") return <span className="badge badge-done badge-nocap">Analyzed</span>;
  return <span className={`badge badge-${status === "failed" ? "bad" : "muted"} badge-nocap`}>{STATUS_LABEL[status]}</span>;
}

function TargetLink({ r }: { r: Pick<OnDemandRun, "target" | "title"> }) {
  const t = r.target;
  if (t.prUrl)
    return (
      <a className="link mono" href={t.prUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
        {r.title} ↗
      </a>
    );
  return <span className="mono">{r.title}</span>;
}

/** What the agent that runs on-demand rounds is called (config, from the server); "the test agent" until that is known. */
function useOnDemandAgentName(): string {
  const cfg = useAppConfig();
  return agentNameOf(cfg, cfg.onDemandAgent, "the test agent");
}
const sentenceStart = (s: string): string => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** On demand: run the test agent (analyse + test) on any PR, branch or swarm task. */
export function OnDemand({ data, features, onToast, prefill, onPrefillConsumed, onOpenFeature }: Props) {
  const agentName = useOnDemandAgentName();
  const [formOpen, setFormOpen] = useState<OnDemandPrefill | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  useEffect(() => {
    if (prefill) {
      setFormOpen(prefill);
      onPrefillConsumed();
    }
  }, [prefill, onPrefillConsumed]);

  return (
    <div className="view-scroll">
      <div className="toolbar-head">
        <span className="faint">
          Run {agentName} on any change — someone else's PR, a branch in any repo, or one of your tasks. It analyses the change,
          then runs the same unit / integration / e2e / UI round with evidence. Nothing is posted or moved.
        </span>
        <button className="btn btn-primary" onClick={() => setFormOpen({})}>
          New Run
        </button>
      </div>
      {data.error && <div className="banner banner-error">On-demand runs: {data.error}</div>}
      {data.runs.length === 0 ? (
        <div className="empty-state">
          <h2>No On-Demand Runs Yet</h2>
          <p>Start one with New Run, or use Run On Demand from a task.</p>
        </div>
      ) : (
        <div className="card-grid">
          {data.runs.map((r) => (
            <article key={r.id} className="card" role="button" tabIndex={0} onClick={() => setOpenId(r.id)} onKeyDown={(e) => e.key === "Enter" && setOpenId(r.id)}>
              <div className="card-top">
                <span className="card-chips">
                  <span className="card-key">{r.id}</span>
                  <span className="chip chip-kind">{r.agent === "testing" ? "Analyze + Test" : "Analysis Only"}</span>
                </span>
                <StatusBadge status={r.status} verdict={r.verdict} />
              </div>
              <h3 className="card-title">
                <TargetLink r={r} />
              </h3>
              {r.instructions && <p className="card-summary faint">{r.instructions}</p>}
              <div className="card-meta">
                {r.target.branch && <code className="work-branch">{r.target.branch}</code>}
                {r.rounds > 0 && <span className="pill">{r.rounds} Round{r.rounds === 1 ? "" : "s"}</span>}
                {r.error && <span className="pill pill-attn" title={r.error}>Error</span>}
                <span className="card-updated">{timeAgo(r.finishedAt ?? r.updatedAt)}</span>
              </div>
            </article>
          ))}
        </div>
      )}

      {openId && (
        <RunDrawer
          id={openId}
          live={data.runs.find((r) => r.id === openId)}
          onClose={() => setOpenId(null)}
          onOpenFeature={onOpenFeature}
          onRunAgain={(p) => {
            setOpenId(null);
            setFormOpen(p);
          }}
          onCancel={async () => {
            try {
              await cancelRun(openId);
              onToast(`${openId} canceled`, "ok");
              data.refresh();
            } catch (e) {
              onToast(`Cancel failed: ${(e as Error).message}`, "err");
            }
          }}
        />
      )}

      {formOpen && (
        <NewRunDialog
          prefill={formOpen}
          features={features}
          onCancel={() => setFormOpen(null)}
          onStarted={(id) => {
            setFormOpen(null);
            onToast(`${id} started — ${agentName} is analysing the change`, "ok");
            data.refresh();
            setOpenId(id);
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function RunDrawer({
  id,
  live,
  onClose,
  onCancel,
  onRunAgain,
  onOpenFeature,
}: {
  id: string;
  live?: OnDemandRunLite;
  onClose: () => void;
  onCancel: () => void;
  onRunAgain: (p: OnDemandPrefill) => void;
  onOpenFeature: (key: string) => void;
}) {
  const agentName = useOnDemandAgentName();
  const [r, setR] = useState<OnDemandRun | null>(null);
  useEffect(() => {
    let off = false;
    fetchRun(id).then((x) => !off && setR(x)).catch(() => {});
    return () => {
      off = true;
    };
  }, [id, live?.updatedAt]);
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);
  if (!r) return null;
  const active = ACTIVE.includes(r.status);
  const t = r.target;
  const again: OnDemandPrefill = {
    agent: r.agent,
    instructions: r.instructions,
    options: r.options,
    target:
      t.kind === "pr" && t.prUrl
        ? { kind: "pr", pr: t.prUrl }
        : t.kind === "feature" && t.featureKey
          ? { kind: "feature", featureKey: t.featureKey }
          : { kind: "branch", repo: t.repo ?? "", branch: t.branch ?? "", baseBranch: t.baseBranch },
  };

  return (
    <div className="drawer-overlay" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <div>
            <div className="drawer-key-row">
              <span className="card-key">{r.id}</span>
              <StatusBadge status={r.status} verdict={r.verdict} />
            </div>
            <h2 className="drawer-title">
              <TargetLink r={r} />
            </h2>
            <div className="drawer-sub">
              <span>{r.agent === "testing" ? "Analyze + Test" : "Analysis only"}</span>
              {t.repo && <span>· {t.repo}</span>}
              {t.branch && (
                <span>
                  · <code>{t.branch}</code>
                  {t.baseBranch ? (
                    <>
                      {" "}
                      → <code>{t.baseBranch}</code>
                    </>
                  ) : null}
                </span>
              )}
              {t.headShas && Object.values(t.headShas).length > 0 && <span>· at {Object.values(t.headShas).map((s) => s.slice(0, 8)).join(", ")}</span>}
              {t.featureKey && (
                <button className="link-btn" onClick={() => onOpenFeature(t.featureKey!)}>
                  · {t.featureKey} ↗
                </button>
              )}
              <span>· started {timeAgo(r.createdAt)}</span>
            </div>
          </div>
          <button className="drawer-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>

        <div className="drawer-toolbar">
          {active && (
            <button className="btn btn-ghost btn-danger" onClick={onCancel}>
              Cancel Run
            </button>
          )}
          {!active && (
            <button className="btn btn-ghost" onClick={() => onRunAgain(again)}>
              Run Again
            </button>
          )}
          {(r.analysis || r.testReport) && (
            <a className="btn btn-ghost" href={reportUrl(r.id)}>
              Download Report
            </a>
          )}
        </div>

        <div className="drawer-body">
          {r.error && (
            <div className="banner banner-error">
              <strong>The run stopped</strong>
              <p>{r.error}</p>
            </div>
          )}
          {r.instructions && (
            <div className="hypo-box">
              <span className="hypo-label">Your Instructions</span>
              <p>{r.instructions}</p>
            </div>
          )}
          {r.findings && (
            <Section title="Findings for the Author" defaultOpen>
              <Markdown source={r.findings} />
              <p className="faint small">Nothing was posted. Share this with the author if you want to.</p>
            </Section>
          )}
          {r.analysis ? (
            <Section title="Change Analysis" defaultOpen>
              {r.analysis.diffStats && (
                <p className="faint small">
                  {r.analysis.diffStats.files} files · <span className="diff-n-add">+{r.analysis.diffStats.additions}</span>{" "}
                  <span className="diff-n-del">−{r.analysis.diffStats.deletions}</span>
                </p>
              )}
              <Markdown source={r.analysis.summary} />
              {r.analysis.riskAreas.length > 0 && (
                <>
                  <span className="hypo-label">Risk Areas</span>
                  <ul className="bullets">
                    {r.analysis.riskAreas.map((x, i) => (
                      <li key={i}>{x}</li>
                    ))}
                  </ul>
                </>
              )}
              <span className="hypo-label">Test Plan</span>
              <Markdown source={r.analysis.testPlan} />
              {r.analysis.openQuestions?.length ? (
                <>
                  <span className="hypo-label">Open Questions</span>
                  <ul className="bullets">
                    {r.analysis.openQuestions.map((x, i) => (
                      <li key={i}>{x}</li>
                    ))}
                  </ul>
                </>
              ) : null}
            </Section>
          ) : (
            active && <p className="empty">{sentenceStart(agentName)} is reading the diff and writing the analysis…</p>
          )}
          {r.agent === "testing" && (
            <Section title="Test Report" count={r.testReport?.iterations.length ?? 0} defaultOpen>
              {r.testReport?.iterations.length ? (
                <TestReportView featureKey={r.id} report={r.testReport} />
              ) : (
                <p className="empty">{active ? "Testing starts once the analysis is written." : "No test round recorded."}</p>
              )}
            </Section>
          )}
          <Section title="Logs" count={r.logs.length}>
            <LogStream logs={r.logs} />
          </Section>
        </div>
      </aside>
    </div>
  );
}

// ---------------------------------------------------------------------------

const LAYERS: { id: TestLayer; label: string }[] = [
  { id: "unit", label: "Unit" },
  { id: "integration", label: "Integration" },
  { id: "e2e", label: "End-to-End" },
  { id: "ui", label: "UI" },
];

function NewRunDialog({
  prefill,
  features,
  onCancel,
  onStarted,
}: {
  prefill: OnDemandPrefill;
  features: Feature[];
  onCancel: () => void;
  onStarted: (id: string) => void;
}) {
  const p = prefill.target;
  const [kind, setKind] = useState<NewRun["target"]["kind"]>(p?.kind ?? "pr");
  const [pr, setPr] = useState(p?.kind === "pr" ? p.pr : "");
  const [repo, setRepo] = useState(p?.kind === "branch" ? p.repo : "");
  const [branch, setBranch] = useState(p?.kind === "branch" ? p.branch : "");
  const [base, setBase] = useState(p?.kind === "branch" ? p.baseBranch ?? "" : "");
  const [featureKey, setFeatureKey] = useState(p?.kind === "feature" ? p.featureKey : "");
  const [agent, setAgent] = useState<NewRun["agent"]>(prefill.agent ?? "testing");
  const [instructions, setInstructions] = useState(prefill.instructions ?? "");
  const [layers, setLayers] = useState<TestLayer[]>(prefill.options?.layers ?? ["unit", "integration", "e2e", "ui"]);
  // The ephemeral test-environment provider, when one is configured (config testing.ephemeralEnv).
  const cfg = useAppConfig();
  const agentName = agentNameOf(cfg, cfg.onDemandAgent, "the test agent");
  const envProvider = cfg.ephemeralEnv?.enabled ? cfg.ephemeralEnv.provider : undefined;
  const host = useCodeHost();
  const [envMode, setEnvMode] = useState<"auto" | "existing" | "none">(prefill.options?.environment ?? "auto");
  const [instance, setInstance] = useState(prefill.options?.environmentInstance ?? "");
  const [repos, setRepos] = useState<RepoInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fetchRepos().then(setRepos).catch(() => setRepos([]));
  }, []);
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onCancel]);

  const testable = useMemo(
    () => features.filter((f) => f.work.some((w) => w.branch || w.prUrl) && f.stage !== "canceled").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [features],
  );
  const targetOk =
    kind === "pr" ? /github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|^[\w.-]+(\/[\w.-]+)?#\d+$/.test(pr.trim()) : kind === "branch" ? Boolean(repo.trim() && branch.trim()) : Boolean(featureKey);
  const valid = targetOk && (agent === "analysis" || layers.length > 0) && (!envProvider || envMode !== "existing" || instance.trim());

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    const target: NewRun["target"] =
      kind === "pr" ? { kind, pr: pr.trim() } : kind === "branch" ? { kind, repo: repo.trim(), branch: branch.trim(), baseBranch: base.trim() || undefined } : { kind, featureKey };
    try {
      const r = await startRun({
        agent,
        target,
        instructions: instructions.trim() || undefined,
        options: agent === "testing" ? { layers, ...(envProvider ? { environment: envMode, environmentInstance: envMode === "existing" ? instance.trim() : undefined } : {}) } : undefined,
      });
      onStarted(r.id);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onCancel}>
      <form className="modal newtask" role="dialog" aria-modal="true" aria-labelledby="newrun-title" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h3 className="modal-title" id="newrun-title">
          New On-Demand Run
        </h3>
        <p className="modal-sub">{sentenceStart(agentName)} analyses the change, then tests it. It never posts on the PR, pushes, or moves a task on the board.</p>

        <div className="seg" role="tablist" aria-label="What to run on">
          {(
            [
              ["pr", "Pull Request"],
              ["branch", "Branch"],
              ["feature", "My Task"],
            ] as const
          ).map(([k, label]) => (
            <button key={k} type="button" className={`seg-btn${kind === k ? " is-on" : ""}`} onClick={() => setKind(k)}>
              {label}
            </button>
          ))}
        </div>

        {kind === "pr" && (
          <label className="newtask-field" htmlFor="newrun-pr">
            <span>Pull Request</span>
            <input id="newrun-pr" className="input" autoFocus value={pr} placeholder={`${host.prUrl(`${host.org ?? "owner"}/repo`, 123)}  or  ${host.org ? "repo" : "owner/repo"}#123`} onChange={(e) => setPr(e.target.value)} />
          </label>
        )}
        {kind === "branch" && (
          <div className="newrun-row">
            <label className="newtask-field" htmlFor="newrun-repo">
              <span>Repo</span>
              <input id="newrun-repo" className="input" list="newrun-repos" value={repo} placeholder="A registered repo name, or owner/repo" onChange={(e) => setRepo(e.target.value)} />
              <datalist id="newrun-repos">
                {repos.map((r) => (
                  <option key={r.name} value={r.name}>
                    {r.githubRepo}
                  </option>
                ))}
              </datalist>
            </label>
            <label className="newtask-field" htmlFor="newrun-branch">
              <span>Branch</span>
              <input id="newrun-branch" className="input" value={branch} placeholder="Branch name" onChange={(e) => setBranch(e.target.value)} />
            </label>
            <label className="newtask-field" htmlFor="newrun-base">
              <span>Compare With</span>
              <input id="newrun-base" className="input" value={base} placeholder="default branch" onChange={(e) => setBase(e.target.value)} />
            </label>
          </div>
        )}
        {kind === "feature" && (
          <label className="newtask-field" htmlFor="newrun-feature">
            <span>Task</span>
            <select id="newrun-feature" className="input" value={featureKey} onChange={(e) => setFeatureKey(e.target.value)}>
              <option value="">Choose a task with a branch or PR…</option>
              {testable.map((f) => (
                <option key={f.key} value={f.key}>
                  {f.key} · {f.title.slice(0, 70)}
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="close-options newtask-kinds" role="radiogroup" aria-label="Agent">
          <label className={`close-opt${agent === "testing" ? " is-on" : ""}`}>
            <input type="radio" name="agent" id="newrun-agent-testing" checked={agent === "testing"} onChange={() => setAgent("testing")} />
            <span>
              <strong>Analyze + Test</strong>
              <span className="faint"> — analysis, then the full testing round with evidence</span>
            </span>
          </label>
          <label className={`close-opt${agent === "analysis" ? " is-on" : ""}`}>
            <input type="radio" name="agent" id="newrun-agent-analysis" checked={agent === "analysis"} onChange={() => setAgent("analysis")} />
            <span>
              <strong>Analysis Only</strong>
              <span className="faint"> — what it changes, risks and a test plan</span>
            </span>
          </label>
        </div>

        <label className="newtask-field" htmlFor="newrun-instructions">
          <span>Instructions for the Agent</span>
          <textarea
            id="newrun-instructions"
            className="textarea"
            rows={4}
            value={instructions}
            maxLength={8000}
            placeholder="What to focus on, how to reproduce, which test account to use, what you're worried about."
            onChange={(e) => setInstructions(e.target.value)}
          />
        </label>

        {agent === "testing" && (
          <>
            <fieldset className="newtask-field newtask-repos">
              <legend>Layers</legend>
              {LAYERS.map((l) => (
                <label key={l.id} className="newtask-repo">
                  <input
                    type="checkbox"
                    id={`newrun-layer-${l.id}`}
                    checked={layers.includes(l.id)}
                    onChange={() => setLayers((cur) => (cur.includes(l.id) ? cur.filter((x) => x !== l.id) : [...cur, l.id]))}
                  />
                  <span>{l.label}</span>
                </label>
              ))}
            </fieldset>
            {envProvider && (
            <fieldset className="newtask-field newtask-repos">
              <legend>Test environment: {envProvider} (e2e / UI on a hosted environment)</legend>
              {(
                [
                  ["auto", "Create one from the branch if needed"],
                  ["existing", "Use an existing instance"],
                  ["none", "No hosted environment"],
                ] as const
              ).map(([k, label]) => (
                <label key={k} className="newtask-repo">
                  <input type="radio" name="environment" id={`newrun-env-${k}`} checked={envMode === k} onChange={() => setEnvMode(k)} />
                  <span>{label}</span>
                </label>
              ))}
              {envMode === "existing" && (
                <input id="newrun-instance" className="input" value={instance} placeholder="Name or id of the existing environment" onChange={(e) => setInstance(e.target.value)} />
              )}
            </fieldset>
            )}
          </>
        )}

        {error && <p className="close-warn">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={!valid || busy}>
            {busy ? "Starting…" : agent === "testing" ? "Analyze and Test" : "Analyze"}
          </button>
        </div>
      </form>
    </div>
  );
}
