import { useEffect, useState, type ReactNode } from "react";
import { TASK_KIND_LABELS, idleDays, isLocalTask, isTerminal, type Feature, type Intent } from "../types";
import { StageBadge } from "./StageBadge";
import { RunningChips, useRunState } from "../useRunning";
import { Markdown } from "./Markdown";
import { LogStream } from "./LogStream";
import { FeatureDiff } from "./FeatureDiff";
import { AskAgents } from "./AskAgents";
import { InstructAgents } from "./InstructAgents";
import { RunActivity } from "./RunActivity";
import { FlowDetail } from "./Flows";
import { QuestionItem } from "./QuestionItem";
import { GateItem } from "./GateItem";
import { LinkedPrsList } from "./LinkedPrs";
import { IssueLink, TrackerMeta, TrackerSyncBadge } from "./TrackerMeta";
import { RecoveryBadge, ResumeButton } from "./Recovery";
import { RunTestsButton, TestReportView } from "./TestReport";
import { requestOnDemand } from "../onDemand";
import { navigate } from "../shell/useRoute";
import { useAppConfig } from "../appConfig";
import { moveTargets, stageKnown, type Lifecycle } from "../work/workflow";

/**
 * A work item whose stage the workflow no longer has: says so, and moves it
 * to a stage that exists. Nothing is lost — its record is intact; it only
 * has no place in the lifecycle until the person gives it one.
 */
function MoveToStage({ feature: f, lifecycle, busy, onIntent }: { feature: Feature; lifecycle: Lifecycle; busy: boolean; onIntent: (intent: Intent) => void }) {
  const targets = moveTargets(lifecycle);
  const [to, setTo] = useState(lifecycle.entry || targets[0]?.id || "backlog");
  return (
    <div className="banner banner-error" data-testid="stage-not-in-workflow">
      <strong>Stage not in the current workflow</strong>
      <p>
        {f.key} is in <code>{f.stage}</code>, which the workflow no longer has, so no agent works it and no gate holds it. Its record is intact. Move it to a stage that exists:
      </p>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
        <select className="input" aria-label="Stage to move to" value={to} onChange={(e) => setTo(e.target.value)}>
          {targets.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
        <button className="btn btn-primary" disabled={busy || !to} onClick={() => onIntent({ kind: "move", key: f.key, stage: to, note: `moved from '${f.stage}', which is not in the workflow` })}>
          Move
        </button>
      </div>
    </div>
  );
}

interface Props {
  feature: Feature;
  busy: boolean;
  onClose: () => void;
  onIntent: (intent: Intent) => void;
  onRequestClose: (keys: string[]) => void;
  /** Buttons of the optional modules that are on, shown among the item's actions. */
  moduleActions?: ReactNode;
  /** Present when stepping through the attention inbox. */
  nav?: {
    index: number;
    total: number;
    /** How many in the queue no longer need attention. */
    done: number;
    /** This one no longer needs attention (answered/approved). */
    resolved: boolean;
    onPrev: () => void;
    onNext: () => void;
  };
}

/** Collapsible drawer section. Collapsed by default; pass defaultOpen to start expanded. */
export function Section({
  title,
  count,
  defaultOpen = false,
  children,
}: {
  title: string;
  count?: number;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className={`drawer-section${open ? " is-open" : ""}`}>
      <button className="section-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="section-caret">{open ? "▾" : "▸"}</span>
        <span className="section-title-text">{title}</span>
        {count !== undefined && <span className="section-count">{count}</span>}
      </button>
      {open && <div className="section-body">{children}</div>}
    </section>
  );
}

function fmt(ts?: string): string {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return ts;
  }
}

// ---- Section ordering (drag-to-rearrange, persisted in localStorage) ----
const CANON_ORDER = [
  "brief", "gates", "questions", "handoffs", "linkedPrs", "progress", "analysis", "testPlan", "work", "diff",
  "ask", "instruct", "testReport", "testRuns", "metrics", "logs", "history", "runActivity",
] as const;
const ORDER_KEY = "swarm.sectionOrder.v1";

function loadOrder(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(ORDER_KEY) ?? "null");
    if (Array.isArray(saved)) {
      const merged = saved.filter((id) => (CANON_ORDER as readonly string[]).includes(id));
      for (const id of CANON_ORDER) if (!merged.includes(id)) merged.push(id);
      return merged;
    }
  } catch {
    /* ignore */
  }
  return [...CANON_ORDER];
}

function saveOrder(order: string[]): void {
  try {
    localStorage.setItem(ORDER_KEY, JSON.stringify(order));
  } catch {
    /* ignore */
  }
}

/** Local tasks: create the tracker issue once the analysis is in (task-tracker-creator). */
function CreateIssueAction({ feature: f, busy, onIntent }: { feature: Feature; busy: boolean; onIntent: (i: Intent) => void }) {
  const [open, setOpen] = useState(false);
  const [team, setTeam] = useState("");
  const [note, setNote] = useState("");
  const lc = f.trackerCreate;
  if (lc?.status === "pending")
    return (
      <span className="badge badge-active badge-nocap" title={lc.claimedBy ? `Claimed by ${lc.claimedBy}` : "Waits for the running step to finish"}>
        {lc.claimedBy ? "Creating Tracker Issue…" : "Tracker Issue Queued"}
      </span>
    );
  const analyzed = Boolean(f.analysis?.trim());
  if (!open)
    return (
      <>
        {lc?.status === "failed" && (
          <span className="badge badge-bad badge-nocap" title={lc.error}>
            Tracker Issue Failed
          </span>
        )}
        <button
          className="btn btn-primary"
          disabled={busy || !analyzed}
          title={analyzed ? "Create this task's tracker issue from its analysis and switch the record to the issue key" : "Analyze it first — the issue is created from a confirmed analysis"}
          onClick={() => setOpen(true)}
        >
          {lc?.status === "failed" ? "Retry Tracker Issue" : "Create Tracker Issue"}
        </button>
      </>
    );
  return (
    <form
      className="note-action"
      onSubmit={(e) => {
        e.preventDefault();
        onIntent({ kind: "create-issue", key: f.key, team: team.trim() || undefined, note: note.trim() || undefined });
        setOpen(false);
      }}
    >
      <p className="note-hint">
        Creates one issue assigned to you, at the status matching this task's stage, with the brief, the analysis summary and any open PRs. {f.key} then
        becomes the new issue key.
      </p>
      <input id={`issue-team-${f.key}`} className="input" placeholder="Team on the tracker (default: your team from config)" value={team} onChange={(e) => setTeam(e.target.value)} />
      <textarea id={`issue-note-${f.key}`} className="textarea" rows={2} placeholder="Note to add to the issue (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="note-action-btns">
        <button className="btn btn-primary" type="submit" disabled={busy}>
          Create Issue
        </button>
        <button className="btn btn-ghost" type="button" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function Drawer({ feature: f, busy, onClose, onIntent, onRequestClose, nav, moduleActions }: Props) {
  // Close on Escape.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);

  const run = useRunState(f.key);
  const pendingGates = f.gates.filter((g) => g.status === "pending");
  const otherGates = f.gates.filter((g) => g.status !== "pending");
  const canRetry = f.stage === "failed" || f.stage === "blocked";
  const canStop = !["done", "canceled", "failed", "blocked", "candidate"].includes(f.stage);
  const canDelete = isTerminal(f.stage) || (f.stage === "candidate" && Boolean(f.dismissed));
  const { lifecycle, onDemandAgent, stageAgents } = useAppConfig();
  const canFinish = lifecycle.finishable.includes(f.stage);
  /** The work item is in a stage the workflow does not have (the workflow was edited since): nothing works it until it is moved. */
  const lost = !stageKnown(lifecycle, f.stage);

  const confirmDelete = () => {
    if (window.confirm(`Delete ${f.key} from the board? This removes its record permanently.`)) {
      onIntent({ kind: "delete", key: f.key });
    }
  };

  const [order, setOrder] = useState<string[]>(loadOrder);
  const [dragId, setDragId] = useState<string | null>(null);

  const reorder = (src: string, dst: string) => {
    if (!src || src === dst) return;
    setOrder((prev) => {
      const next = prev.filter((id) => id !== src);
      const at = next.indexOf(dst);
      next.splice(at < 0 ? next.length : at, 0, src);
      saveOrder(next);
      return next;
    });
  };
  const resetOrder = () => {
    setOrder([...CANON_ORDER]);
    saveOrder([...CANON_ORDER]);
  };

  return (
    <div className="drawer-overlay" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        {nav && (
          <div className="triage-strip" role="navigation" aria-label="Attention queue">
            <button className="triage-btn" onClick={nav.onPrev} title="Previous ([)" disabled={nav.total < 2}>
              ← <kbd>[</kbd>
            </button>
            <div className="triage-mid">
              <span className="triage-pos">
                {nav.index + 1} of {nav.total}
              </span>
              <span className="triage-bar" aria-hidden>
                <span style={{ width: `${(nav.done / Math.max(nav.total, 1)) * 100}%` }} />
              </span>
              <span className="triage-done">
                {nav.resolved ? "✓ handled — next" : `${nav.done} handled`}
              </span>
            </div>
            <button
              className={`triage-btn${nav.resolved ? " triage-btn-go" : ""}`}
              onClick={nav.onNext}
              title="Next (])"
              disabled={nav.total < 2}
            >
              <kbd>]</kbd> →
            </button>
          </div>
        )}
        <header className="drawer-head">
          <div>
            <div className="drawer-key-row">
              <span className="card-key">{f.key}</span>
              <StageBadge stage={f.stage} />
            </div>
            <h2 className="drawer-title">{f.title}</h2>
            <div className="drawer-sub">
              <IssueLink feature={f} />
              {f.assignee && <span>· {f.assignee}</span>}
              {f.project && <span>· {f.project}</span>}
              {!isTerminal(f.stage) && idleDays(f) > 0 && <span className={idleDays(f) >= 30 ? "idle idle-old" : "idle"}>· Idle {idleDays(f)}d</span>}
              {(f.repos ?? []).length > 0 && <span>· {f.repos.join(", ")}</span>}
              {f.gitBranchName && <code title="Branch name suggested by the tracker">{f.gitBranchName}</code>}
            </div>
            <div className="drawer-meta">
              <RunningChips featureKey={f.key} stage={f.stage} />
              <RecoveryBadge feature={f} />
              <TrackerMeta feature={f} maxLabels={8} />
            </div>
          </div>
          <button className="drawer-close" onClick={onClose} aria-label="Close">×</button>
        </header>

        <div className="drawer-toolbar">
          {f.stage !== "candidate" && (
            <button
              className="btn btn-ghost"
              disabled={busy || run.step}
              title={run.step ? "Already running" : "Run this feature's next step now"}
              onClick={() => onIntent({ kind: "trigger", key: f.key })}
            >
              Trigger Now
            </button>
          )}
          <ResumeButton feature={f} disabled={busy || run.step} />
          <button
            className="btn btn-ghost"
            title="Every agent execution this task went through, with a trace for each (Runs → Flows)"
            onClick={() => {
              onClose();
              navigate({ section: "runs", view: "flows", flow: f.key });
            }}
          >
            View Flow
          </button>
          <RunTestsButton feature={f} disabled={busy} />
          {f.work.some((w) => w.branch || w.prUrl) && (
            <button
              className="btn btn-ghost"
              title="Analyse and test this task's branch on demand, with your own instructions — the task's stage is not touched"
              onClick={() => requestOnDemand({ target: { kind: "feature", featureKey: f.key } })}
            >
              Run On Demand…
            </button>
          )}
          {canStop && (
            <button className="btn btn-ghost btn-danger" disabled={busy} onClick={() => onIntent({ kind: "stop", key: f.key })}>
              Stop
            </button>
          )}
          {canRetry && (
            <button className="btn btn-ghost btn-warn" disabled={busy} onClick={() => onIntent({ kind: "retry", key: f.key })}>
              Retry
            </button>
          )}
          {canFinish && (
            <button
              className="btn btn-ghost"
              disabled={busy}
              onClick={() => onIntent({ kind: "finish", key: f.key })}
              title="Mark Done now (moves to Done and sets the tracker issue to Done)"
            >
              Mark Done
            </button>
          )}
          {/* What the optional modules that are on add for this item (moduleApi.ts workItemActions). */}
          {moduleActions}
          {f.trackerSync && <TrackerSyncBadge sync={f.trackerSync} />}
          {!isTerminal(f.stage) && (
            <button
              className="btn btn-ghost btn-danger"
              disabled={busy}
              onClick={() => onRequestClose([f.key])}
              title="Close this task here and on the tracker (Canceled or Done)"
            >
              Close Task
            </button>
          )}
          {canDelete && (
            <button className="btn btn-ghost btn-danger" disabled={busy} onClick={confirmDelete}>
              Delete
            </button>
          )}
          {isLocalTask(f) && <CreateIssueAction feature={f} busy={busy} onIntent={onIntent} />}
        </div>

        {(() => {
          const sections: Record<string, { available: boolean; node: React.ReactNode }> = {
            brief: {
              available: Boolean(f.description) || (f.related ?? []).length > 0,
              node: (
                <Section title={`${TASK_KIND_LABELS[f.taskKind ?? "task"]} Brief`} defaultOpen>
                  <p className="faint small">
                    {isLocalTask(f)
                      ? "Created in the swarm — not on the tracker yet."
                      : f.legacyKey?.startsWith("LOCAL-")
                        ? `Created in the swarm as ${f.legacyKey}, now tracked on the tracker.`
                        : null}
                  </p>
                  {f.description && <Markdown source={f.description} />}
                  {(f.related ?? []).length > 0 && (
                    <div className="brief-related">
                      <span className="hypo-label">{f.taskKind === "regression" ? "The Fix That Regressed" : "Related"}</span>
                      {(f.related ?? []).map((r) =>
                        /^https?:\/\//.test(r) ? (
                          <a key={r} className="pill pill-pr" href={r} target="_blank" rel="noreferrer">
                            {r.replace(/^https:\/\/github\.com\/[^/]+\//, "").replace("/pull/", "#")} ↗
                          </a>
                        ) : (
                          <span key={r} className="pill mono">
                            {r}
                          </span>
                        ),
                      )}
                    </div>
                  )}
                </Section>
              ),
            },
            gates: {
              available: f.gates.length > 0,
              node: (
                <Section title="Approval Gates" count={pendingGates.length} defaultOpen={pendingGates.length > 0}>
                  {[...pendingGates, ...otherGates].map((g) => (
                    <GateItem
                      key={g.id}
                      gate={g}
                      disabled={busy}
                      onApprove={(gateId, note) => onIntent({ kind: "approve", key: f.key, gateId, note })}
                      onReject={(gateId, note) => onIntent({ kind: "reject", key: f.key, gateId, note })}
                    />
                  ))}
                </Section>
              ),
            },
            questions: {
              available: f.questions.length > 0,
              node: (
                <Section
                  title="Questions"
                  count={f.questions.filter((q) => !q.answer).length}
                  defaultOpen={f.questions.some((q) => !q.answer)}
                >
                  {f.questions.map((q) => (
                    <QuestionItem
                      key={q.id}
                      question={q}
                      disabled={busy}
                      onSend={(questionId, answer) => onIntent({ kind: "answer", key: f.key, questionId, answer })}
                    />
                  ))}
                </Section>
              ),
            },
            linkedPrs: {
              available: Boolean(f.linkedPrsCheckedAt) || (f.linkedPrs ?? []).length > 0,
              node: (
                <Section
                  title="Linked PRs"
                  count={(f.linkedPrs ?? []).length}
                  defaultOpen={f.stage === "candidate" && (f.linkedPrs ?? []).length > 0}
                >
                  <LinkedPrsList feature={f} />
                </Section>
              ),
            },
            progress: {
              available: (f.checkpoints ?? []).length > 0 || Boolean(f.recovery) || (Boolean(f.analysisDraft) && !f.analysis),
              node: (
                <Section title="Progress & Recovery" count={(f.checkpoints ?? []).length} defaultOpen={Boolean(f.recovery)}>
                  {f.recovery && (
                    <p className={f.recovery.status === "exhausted" ? "recovery-exhausted" : "faint"}>
                      {f.recovery.status === "exhausted" ? "Auto-recovery gave up" : `Recovery ${f.recovery.status}`} · attempt{" "}
                      {f.recovery.attempts}/{f.recovery.maxAttempts}
                      {f.recovery.reason ? ` · ${f.recovery.reason}` : ""}
                    </p>
                  )}
                  {(f.checkpoints ?? []).length > 0 && (
                    <ul className="checkpoints">
                      {[...(f.checkpoints ?? [])].reverse().slice(0, 30).map((c, i) => (
                        <li key={`${c.ts}-${i}`}>
                          <span className="faint">{fmt(c.ts)}</span> <code>{c.phase}</code>
                          {c.repo && <span className="pill pill-repo">{c.repo}</span>} <span className="faint">{c.agent}</span>
                          {c.note && <div>{c.note}</div>}
                        </li>
                      ))}
                    </ul>
                  )}
                  {f.analysisDraft && !f.analysis && (
                    <>
                      <h4>Analysis draft</h4>
                      <Markdown source={f.analysisDraft} />
                    </>
                  )}
                </Section>
              ),
            },
            analysis: {
              available: Boolean(f.analysis),
              node: (
                <Section title="Analysis">
                  <Markdown source={f.analysis ?? ""} />
                </Section>
              ),
            },
            testPlan: {
              available: Boolean(f.testPlan),
              node: (
                <Section title="How to Test (Manual)">
                  <Markdown source={f.testPlan ?? ""} />
                </Section>
              ),
            },
            work: {
              available: true,
              node: (
                <Section title="Work & Pull Requests" count={(f.work ?? []).length}>
                  {(f.work ?? []).length === 0 ? (
                    <p className="empty">No repos assigned yet.</p>
                  ) : (
                    <div className="work-list">
                      {f.work.map((w) => (
                        <div key={w.repo} className="pr-block">
                          <strong className="work-repo">{w.repo}</strong>
                          {w.branch && <code className="work-branch">{w.branch}</code>}
                          {w.prUrl ? (
                            <a className="link" href={w.prUrl} target="_blank" rel="noreferrer">
                              {w.prUrl}
                            </a>
                          ) : (
                            <span className="empty">No PR yet</span>
                          )}
                          {w.prStatus && (
                            <span
                              className={`badge badge-${
                                w.prStatus === "merged" || w.prStatus === "approved"
                                  ? "done"
                                  : w.prStatus === "changes_requested" || w.prStatus === "closed"
                                    ? "bad"
                                    : "active"
                              }`}
                            >
                              {w.prStatus}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </Section>
              ),
            },
            diff: { available: true, node: <FeatureDiff featureKey={f.key} /> },
            ask: {
              available: true,
              node: (
                <Section title="Ask the Agents" count={(f.inquiries ?? []).length}>
                  <AskAgents
                    inquiries={f.inquiries ?? []}
                    onAsk={(question) => onIntent({ kind: "ask", key: f.key, question })}
                  />
                </Section>
              ),
            },
            instruct: {
              available: true,
              node: (
                <Section title="Instruct the Agents" count={(f.directives ?? []).length}>
                  <InstructAgents
                    directives={f.directives ?? []}
                    onInstruct={(instruction) => onIntent({ kind: "instruct", key: f.key, instruction })}
                  />
                </Section>
              ),
            },
            testReport: {
              available: Boolean(f.testReport?.iterations.length) || (!!onDemandAgent && stageAgents[f.stage] === onDemandAgent) || run.testing,
              node: (
                <Section title="Test Report" count={f.testReport?.iterations.length ?? 0}>
                  <TestReportView featureKey={f.key} report={f.testReport} />
                </Section>
              ),
            },
            testRuns: {
              available: true,
              node: (
                <Section title="Test Runs" count={f.testRuns.length}>
                  {f.testRuns.length === 0 ? (
                    <p className="empty">No test runs yet.</p>
                  ) : (
                    <div className="testruns">
                      {[...f.testRuns].reverse().map((t) => (
                        <details key={t.id} className={`testrun testrun-${t.result}`}>
                          <summary>
                            <span className={`badge badge-${t.result === "pass" ? "done" : t.result === "fail" ? "bad" : "active"}`}>{t.result}</span>
                            <span className="testrun-summary">{t.summary ?? t.id}</span>
                            <span className="testrun-time">{fmt(t.startedAt)}</span>
                          </summary>
                          {t.details && <pre className="testrun-details">{t.details}</pre>}
                        </details>
                      ))}
                    </div>
                  )}
                </Section>
              ),
            },
            metrics: {
              available: Boolean(f.metrics),
              node: f.metrics ? (
                <Section title="Metrics">
                  <div className={`metrics ${f.metrics.healthy ? "metrics-ok" : "metrics-bad"}`}>
                    <div className="metrics-head">
                      <span className={`badge badge-${f.metrics.healthy ? "done" : "bad"}`}>
                        {f.metrics.healthy ? "Healthy" : "Unhealthy"}
                      </span>
                      {f.metrics.summary && <span>{f.metrics.summary}</span>}
                    </div>
                    {f.metrics.details && (
                      <pre className="metrics-details">{JSON.stringify(f.metrics.details, null, 2)}</pre>
                    )}
                  </div>
                </Section>
              ) : null,
            },
            logs: {
              available: true,
              node: (
                <Section title="Live Log" count={f.logs.length}>
                  <LogStream logs={f.logs} />
                </Section>
              ),
            },
            history: {
              available: true,
              node: (
                <Section title="History">
                  <ol className="history">
                    {[...f.history].reverse().map((h, i) => (
                      <li key={i}>
                        <span className="history-time">{fmt(h.ts)}</span>
                        <span className="history-move">
                          {h.from ?? "∅"} → <strong>{h.to}</strong>
                        </span>
                        <span className="history-by">{h.by}</span>
                        {h.note && <span className="history-note">“{h.note}”</span>}
                      </li>
                    ))}
                  </ol>
                </Section>
              ),
            },
            handoffs: {
              available: f.stage !== "candidate",
              node: (
                <Section title="Hand-Offs">
                  <FlowDetail flowKey={f.key} feature={f} compact />
                </Section>
              ),
            },
            runActivity: {
              available: true,
              node: (
                <RunActivity
                  featureKey={f.key}
                  stage={f.stage}
                  onTrigger={() => onIntent({ kind: "trigger", key: f.key })}
                />
              ),
            },
          };

          return (
            <div className="drawer-body">
              {f.error && (
                <div className="banner banner-error">
                  <strong>Error</strong>
                  <p>{f.error}</p>
                </div>
              )}
              {lost && <MoveToStage feature={f} lifecycle={lifecycle} busy={busy} onIntent={onIntent} />}
              {f.hold && !lost && (
                <div className="banner banner-error">
                  <strong>Waiting — {f.hold.agent} Cannot Run</strong>
                  <p>{f.hold.reason}</p>
                </div>
              )}

              <div className="drawer-hint">
                <span>Drag the ⠿ handle to rearrange sections.</span>
                <button className="link-btn" onClick={resetOrder}>Reset Order</button>
              </div>

              {order.map((id) => {
                const s = sections[id];
                if (!s || !s.available) return null;
                return (
                  <div
                    key={id}
                    className={`dnd-item${dragId === id ? " dragging" : ""}`}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (dragId) reorder(dragId, id);
                      setDragId(null);
                    }}
                  >
                    <span
                      className="dnd-grip"
                      draggable
                      onDragStart={() => setDragId(id)}
                      onDragEnd={() => setDragId(null)}
                      title="Drag to reorder"
                    >
                      ⠿
                    </span>
                    {s.node}
                  </div>
                );
              })}
            </div>
          );
        })()}
      </aside>
    </div>
  );
}
