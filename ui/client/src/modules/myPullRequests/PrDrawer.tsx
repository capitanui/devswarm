import { useEffect, useState } from "react";
import { fetchPrRunLog } from "./prApi";
import { ACTION_LABELS, isOpenAction, type ActionKind, type AutoUpdate, type PrAction, type PullRequest } from "./prTypes";
import type { RunEvent } from "../../types";
import { Section } from "../../components/Drawer";
import { Markdown } from "../../components/Markdown";
import { RunFeed } from "../../components/RunFeed";
import { ActionButtons, ActionComposer, AutoUpdateControl, ActionStatusPill, ChecksPill, IssueChip, MergePill, ReviewPill, StatePill } from "./prBits";
import { timeAgo } from "../../components/timeAgo";

interface Props {
  pr: PullRequest;
  actions: PrAction[];
  hasFeature: boolean;
  onOpenFeature: (key: string) => void;
  onAct: (kind: ActionKind, instruction?: string) => void;
  onClose: () => void;
  autoUpdate: PrsAuto;
  onSetAuto: (body: { enabled?: boolean; resume?: true }) => void;
}

type PrsAuto = AutoUpdate | null;

function fmt(ts?: string): string {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return ts;
  }
}

/** Live run log for one action. Polls every 1.5s while the run (or action) is active. */
function ActionActivity({ action }: { action: PrAction }) {
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [active, setActive] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const pending = isOpenAction(action);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setEvents([]);
    setLoaded(false);
    if (action.id.startsWith("tmp-")) {
      setLoaded(true);
      return;
    }
    const tick = async () => {
      try {
        const log = await fetchPrRunLog(action.id);
        if (!alive) return;
        setEvents(log.events ?? []);
        setActive(log.active);
        setLoaded(true);
        if (log.active || pending) timer = setTimeout(tick, 1500);
      } catch {
        if (alive) {
          setLoaded(true);
          if (pending) timer = setTimeout(tick, 4000);
        }
      }
    };
    tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [action.id, pending]);

  return (
    <div className="pr-activity">
      <div className="run-status">
        <span className="run-status-msg">
          <code className="agent-name-mono">PrDoctor</code> · {ACTION_LABELS[action.kind].replace("…", "")}{" "}
          {active ? <span className="run-badge run-badge-live">● Running…</span> : <ActionStatusPill status={action.status} />}
        </span>
      </div>
      <RunFeed
        events={events}
        loaded={loaded}
        emptyText={pending ? "Waiting for the agent to start…" : "No run log recorded for this action."}
      />
    </div>
  );
}

export function PrDrawer({ pr, actions, hasFeature, onOpenFeature, onAct, onClose, autoUpdate, onSetAuto }: Props) {
  const [composer, setComposer] = useState<ActionKind | null>(null);
  const defaultSel = (actions.find(isOpenAction) ?? actions[0])?.id ?? null;
  const [selId, setSelId] = useState<string | null>(defaultSel);
  // Follow the newest running action unless the user picked one.
  const [pinned, setPinned] = useState(false);
  useEffect(() => {
    if (!pinned) setSelId(defaultSel);
  }, [defaultSel, pinned]);
  const selected = actions.find((a) => a.id === selId) ?? null;

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);

  return (
    <div className="drawer-overlay" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <div>
            <div className="drawer-key-row">
              <span className="card-key">
                {pr.owner}/{pr.repo}#{pr.number}
              </span>
              {pr.draft && <span className="chip chip-cat">Draft</span>}
              <StatePill pr={pr} />
              {pr.closedAt && <span className="faint">{pr.state ?? "closed"} {timeAgo(pr.closedAt)}</span>}
              {pr.fromFork && <span className="chip chip-cat">Fork</span>}
            </div>
            <h2 className="drawer-title">
              <a className="link" href={pr.url} target="_blank" rel="noreferrer">
                {pr.title} ↗
              </a>
            </h2>
            <div className="drawer-sub">
              {pr.headRef && <code>{pr.headRef}</code>}
              {pr.baseRef && <span>→ <code>{pr.baseRef}</code></span>}
              {pr.headSha && <span className="mono faint">{pr.headSha.slice(0, 8)}</span>}
              <span>· updated {timeAgo(pr.updatedAt)}</span>
              <span>· refreshed {timeAgo(pr.refreshedAt)}</span>
            </div>
            <div className="drawer-meta">
              <ChecksPill pr={pr} />
              <MergePill pr={pr} />
              <ReviewPill pr={pr} />
              {pr.issueKey && <IssueChip k={pr.issueKey} />}
              {pr.featureKey &&
                (hasFeature ? (
                  <button className="pill pill-pr pr-chip-btn" onClick={() => onOpenFeature(pr.featureKey!)} title="Open swarm feature">
                    ⬡ {pr.featureKey}
                  </button>
                ) : (
                  <span className="pill pill-label">⬡ {pr.featureKey}</span>
                ))}
              {(pr.labels ?? []).map((l) => (
                <span key={l} className="pill pill-label">
                  {l}
                </span>
              ))}
            </div>
          </div>
          <button className="drawer-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>

        <div className="drawer-toolbar pr-drawer-toolbar">
          <ActionButtons pr={pr} actions={actions} onPick={setComposer} />
          <AutoUpdateControl pr={pr} auto={autoUpdate} onSet={onSetAuto} />
          {composer && (
            <ActionComposer
              pr={pr}
              kind={composer}
              onCancel={() => setComposer(null)}
              onSubmit={(instr) => {
                onAct(composer, instr);
                setComposer(null);
                setPinned(false);
              }}
            />
          )}
        </div>

        <div className="drawer-body">
          <Section title="Failing Checks" count={pr.checks.failing.length} defaultOpen={pr.checks.failing.length > 0}>
            {pr.checks.failing.length === 0 ? (
              <p className="empty">
                {pr.checks.total === 0 ? "No checks on this PR." : `${pr.checks.passed}/${pr.checks.total} passed, none failing.`}
              </p>
            ) : (
              <div className="pr-fails">
                {pr.checks.failing.map((c, i) => (
                  <div key={i} className="pr-fail">
                    <div className="pr-fail-head">
                      <strong>{c.name}</strong>
                      {c.conclusion && <span className="badge badge-bad badge-nocap">{c.conclusion}</span>}
                      {c.url && (
                        <a className="link" href={c.url} target="_blank" rel="noreferrer">
                          Logs ↗
                        </a>
                      )}
                    </div>
                    {c.summary && <pre className="query-code">{c.summary}</pre>}
                  </div>
                ))}
              </div>
            )}
          </Section>

          <Section title="Agent Actions" count={actions.length} defaultOpen>
            {actions.length === 0 ? (
              <p className="empty">No actions requested on this PR yet.</p>
            ) : (
              <div className="pr-history">
                {actions.map((a) => (
                  <div
                    key={a.id}
                    className={`pr-hist${a.id === selId ? " is-sel" : ""}`}
                    onClick={() => {
                      setSelId(a.id);
                      setPinned(true);
                    }}
                  >
                    <div className="pr-hist-head">
                      <strong>{ACTION_LABELS[a.kind].replace("…", "")}</strong>
                      <ActionStatusPill status={a.status} />
                      {a.trigger === "auto" && (
                        <span className="chip au-chip" title="Started automatically by auto update-branch">
                          Auto
                        </span>
                      )}
                      <span className="faint">requested {fmt(a.requestedAt)}</span>
                      {a.finishedAt && <span className="faint">· finished {fmt(a.finishedAt)}</span>}
                    </div>
                    {a.instruction && <p className="pr-hist-instr">“{a.instruction}”</p>}
                    {a.result && <Markdown source={a.result} />}
                    {(a.pushed ?? []).length > 0 && (
                      <div className="signal-entities">
                        <span className="faint">Pushed:</span>
                        {a.pushed!.map((sha) => (
                          <code key={sha}>{sha.slice(0, 10)}</code>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Section>

          {selected && (
            <Section title="Agent Activity" defaultOpen>
              <ActionActivity action={selected} />
            </Section>
          )}

          <Section title="Details">
            <dl className="pr-dl">
              <dt>Repo</dt>
              <dd>
                {pr.owner}/{pr.repo}
              </dd>
              <dt>Created</dt>
              <dd>{fmt(pr.createdAt)}</dd>
              <dt>Updated</dt>
              <dd>{fmt(pr.updatedAt)}</dd>
              <dt>Reviewers</dt>
              <dd>{(pr.review.reviewers ?? []).join(", ") || "—"}</dd>
              <dt>Local Checkout</dt>
              <dd>{pr.localPath ? <code>{pr.localPath}</code> : "—"}</dd>
              <dt>From Fork</dt>
              <dd>{pr.fromFork ? "yes (agent won't push)" : "no"}</dd>
            </dl>
          </Section>
        </div>
      </aside>
    </div>
  );
}
