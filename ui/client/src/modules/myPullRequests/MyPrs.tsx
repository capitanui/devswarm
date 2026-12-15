import { useCodeHost } from "../../appConfig";
import { useEffect, useMemo, useState } from "react";
import { ACTION_LABELS, attentionRank, isOpenAction, isOpenPr, isReadyToMerge, needsAttention, prState, type ActionKind, type PrAction, type PullRequest } from "./prTypes";
import type { PrsData } from "./usePrs";
import { PrDrawer } from "./PrDrawer";
import { DesktopAlerts } from "./DesktopAlerts";
import { ActionButtons, ActionComposer, AutoUpdateControl, ChecksPill, IssueChip, MergePill, ReviewPill, StatePill } from "./prBits";
import { timeAgo } from "../../components/timeAgo";

interface Props {
  prs: PrsData;
  featureKeys: Set<string>;
  onOpenFeature: (key: string) => void;
  onToast: (text: string, kind: "ok" | "err") => void;
  /** Open this item's drawer (cross-tab navigation from the Agents tab). */
  focusId?: string | null;
  onFocusConsumed?: () => void;
}

function matches(pr: PullRequest, q: string): boolean {
  if (!q) return true;
  const hay = [pr.id, pr.title, pr.headRef, pr.issueKey, pr.featureKey, ...(pr.labels ?? [])].filter(Boolean).join(" ").toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((t) => hay.includes(t));
}

/** Every open PR you authored, with agent actions (update / rebase / fix checks / address review / instruct). */
export function MyPrs({ prs, featureKeys, onOpenFeature, onToast, focusId, onFocusConsumed }: Props) {
  const host = useCodeHost();
  const [q, setQ] = useState("");
  const [repo, setRepo] = useState("");
  const [attnOnly, setAttnOnly] = useState(false);
  const [hideDrafts, setHideDrafts] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const [readyOnly, setReadyOnly] = useState(false);
  const [composer, setComposer] = useState<{ prId: string; kind: ActionKind } | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  useEffect(() => {
    if (focusId) {
      setOpenId(focusId);
      onFocusConsumed?.();
    }
  }, [focusId, onFocusConsumed]);
  const [syncBusy, setSyncBusy] = useState(false);

  const all = prs.snapshot.prs;
  const repos = useMemo(() => [...new Set(all.map((p) => `${p.owner}/${p.repo}`))].sort(), [all]);
  const byPr = useMemo(() => {
    const m = new Map<string, PrAction[]>();
    for (const a of prs.actions) {
      if (!m.has(a.prId)) m.set(a.prId, []);
      m.get(a.prId)!.push(a);
    }
    return m;
  }, [prs.actions]);

  const openPrs = useMemo(() => all.filter(isOpenPr), [all]);
  const closedCount = all.length - openPrs.length;
  /** A PR with a close action still in flight stays visible (with "Closing…") even once its state flips. */
  const closingIds = useMemo(
    () => new Set(prs.actions.filter((a) => a.kind === "close" && isOpenAction(a)).map((a) => a.prId)),
    [prs.actions],
  );
  const counts = useMemo(
    () => ({
      failing: openPrs.filter((p) => p.checks.state === "failure" || p.checks.failing.length > 0).length,
      conflicts: openPrs.filter((p) => p.mergeState === "conflicting").length,
      behind: openPrs.filter((p) => p.mergeState === "behind").length,
      changes: openPrs.filter((p) => p.review.decision === "changes_requested").length,
      approved: openPrs.filter((p) => p.review.decision === "approved").length,
      ready: openPrs.filter(isReadyToMerge).length,
      autoOn: prs.autoUpdate?.enabled
        ? openPrs.filter((p) => {
            const s = prs.autoUpdate!.status[p.id];
            return s && s.enabled && !s.paused && s.eligible;
          }).length
        : 0,
      autoPaused: prs.autoUpdate?.enabled
        ? openPrs.filter((p) => prs.autoUpdate!.status[p.id]?.paused && prs.autoUpdate!.status[p.id]?.enabled).length
        : 0,
    }),
    [openPrs, prs.autoUpdate],
  );

  const rows = useMemo(
    () =>
      all
        .filter((p) => showClosed || isOpenPr(p) || closingIds.has(p.id))
        .filter((p) => !readyOnly || isReadyToMerge(p))
        .filter((p) => (!repo || `${p.owner}/${p.repo}` === repo) && (!attnOnly || needsAttention(p)) && (!hideDrafts || !p.draft))
        .filter((p) => matches(p, q.trim()))
        .sort((a, b) => {
          const ao = isOpenPr(a) || closingIds.has(a.id);
          const bo = isOpenPr(b) || closingIds.has(b.id);
          if (ao !== bo) return ao ? -1 : 1;
          if (!ao) return (b.closedAt ?? b.updatedAt ?? "").localeCompare(a.closedAt ?? a.updatedAt ?? "");
          // Ready-to-merge PRs are actionable wins: they go first.
          const ar = isReadyToMerge(a);
          if (ar !== isReadyToMerge(b)) return ar ? -1 : 1;
          return attentionRank(a) - attentionRank(b) || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
        }),
    [all, repo, attnOnly, hideDrafts, q, showClosed, closingIds, readyOnly],
  );

  const setAuto = async (prId: string, body: { enabled?: boolean; resume?: true }) => {
    try {
      await prs.setAuto(prId, body);
      onToast(
        body.resume ? `Auto-update resumed → ${prId}` : `Auto-update ${body.enabled ? "on" : "off"} → ${prId}`,
        "ok",
      );
    } catch (e) {
      onToast(`Failed: ${(e as Error).message}`, "err");
    }
  };

  const run = async (prId: string, kind: ActionKind, instruction?: string) => {
    setComposer(null);
    try {
      const { created } = await prs.act(prId, kind, instruction);
      onToast(created ? `${ACTION_LABELS[kind].replace("…", "")} queued → ${prId}` : `${ACTION_LABELS[kind].replace("…", "")} already in progress on ${prId}`, "ok");
    } catch (e) {
      onToast(`Failed: ${(e as Error).message}`, "err");
    }
  };

  const doSync = async () => {
    setSyncBusy(true);
    try {
      await prs.sync();
      onToast("PR sync started (takes 1–3 min)", "ok");
    } catch (e) {
      onToast(`Sync failed: ${(e as Error).message}`, "err");
    } finally {
      setSyncBusy(false);
    }
  };

  if (prs.available === false) {
    return (
      <div className="view-scroll">
        <div className="empty-state">
          <h2>My Pull Requests Isn't Available Yet</h2>
          <p>This server doesn't expose <code>/api/prs</code> yet. Once it's deployed, all your open pull requests show up here.</p>
          <button className="btn btn-ghost" onClick={prs.refresh}>
            Check Again
          </button>
        </div>
      </div>
    );
  }

  const syncing = Boolean(prs.snapshot.syncRequestedAt);
  // Freshness = the newer of the lightweight status poll and the full sync.
  const { statusAt, syncedAt } = prs.snapshot;
  const freshAt = [statusAt, syncedAt].filter(Boolean).sort().pop();
  const stale = freshAt ? Date.now() - Date.parse(freshAt) > 15 * 60_000 : true;
  const open = all.find((p) => p.id === openId) ?? null;

  return (
    <div className="view-scroll">
      <div className="view-head">
        <div className="view-head-info">
          <strong>My pull requests</strong>
          <span
            className={`faint${stale ? " pr-stale" : ""}`}
            title={freshAt ? `Data as of ${new Date(freshAt).toLocaleString()} (newer of status poll and full sync)` : "Never synced"}
          >
            {openPrs.length} open · fresh {timeAgo(freshAt)} — {prs.snapshot.statusAt ? <>status {timeAgo(prs.snapshot.statusAt)} · </> : null}synced{" "}
            {timeAgo(prs.snapshot.syncedAt)}
          </span>
          <span className="pr-counts">
            {counts.ready > 0 && (
              <button
                className={`pill pr-ready pr-ready-chip${readyOnly ? " is-on" : ""}`}
                onClick={() => setReadyOnly((r) => !r)}
                title="Show only PRs that are ready to merge"
              >
                ✓ Ready To Merge ({counts.ready})
              </button>
            )}
            <span className="pill pr-ci-fail">✗ {counts.failing} Failing</span>
            <span className="pill pr-tone-bad">{counts.conflicts} Conflicts</span>
            <span className="pill pr-tone-warn">{counts.behind} Behind</span>
            <span className="pill pr-tone-bad">{counts.changes} Changes Requested</span>
            <span className="pill pr-tone-ok">{counts.approved} Approved</span>
            {prs.autoUpdate && !prs.autoUpdate.enabled && <span className="idle">Auto-Update Disabled on Server</span>}
            {counts.autoOn > 0 && <span className="pill au-soon">⟳ {counts.autoOn} Auto-Updating</span>}
            {counts.autoPaused > 0 && <span className="pill au-paused">⟳ {counts.autoPaused} Paused</span>}
          </span>
        </div>
        <div className="view-head-actions">
          <DesktopAlerts notifications={prs.notifications} />
          <button className="btn btn-primary" disabled={syncing || syncBusy} onClick={doSync} title="Full read-only sync from the code host">
            {syncing ? "Syncing…" : "Refresh"}
          </button>
        </div>
      </div>
      {prs.error && <div className="banner banner-error">My pull requests: {prs.error}</div>}

      <div className="pool-toolbar">
        <input className="input pool-search" placeholder="Filter by title, repo, branch, issue key…" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="pool-ctl">
          Repo
          <select className="select" value={repo} onChange={(e) => setRepo(e.target.value)}>
            <option value="">All</option>
            {repos.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <label className="pool-ctl pool-check">
          <input type="checkbox" checked={attnOnly} onChange={(e) => setAttnOnly(e.target.checked)} />
          Needs Attention Only
        </label>
        <label className="pool-ctl pool-check">
          <input type="checkbox" checked={hideDrafts} onChange={(e) => setHideDrafts(e.target.checked)} />
          Hide Drafts
        </label>
        <label className="pool-ctl pool-check">
          <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} />
          Show Closed ({closedCount})
        </label>
        <span className="pool-count">
          {rows.length} of {showClosed ? all.length : openPrs.length}
        </span>
      </div>

      {openPrs.length === 0 && !showClosed && rows.length === 0 ? (
        <div className="empty-state">
          <h2>{syncing ? "Syncing Your PRs…" : "No PRs Synced Yet"}</h2>
          <p>Press Refresh to pull every open PR you authored from the code host.</p>
        </div>
      ) : rows.length === 0 ? (
        <p className="empty pool-none">No PRs match these filters.</p>
      ) : (
        <div className="pool-group">
          <div className="pool-rows">
            {rows.map((pr) => {
              const acts = byPr.get(pr.id) ?? [];
              const live = acts.filter(isOpenAction);
              const running = live.find((a) => a.status === "running");
              const needsYou = acts.find((a) => a.status === "needs_you");
              const closing = closingIds.has(pr.id);
              const closed = !isOpenPr(pr);
              return (
                <div
                  key={pr.id}
                  className={`pr-row-wrap${needsAttention(pr) ? " is-attn" : ""}${closed && !closing ? " is-closed" : ""}`}
                >
                  <div className="pool-row pr-row" onClick={() => setOpenId(pr.id)} role="button" tabIndex={0} onKeyDown={(e) => e.key === "Enter" && setOpenId(pr.id)}>
                    <span className="pr-ref">
                      <span className="faint">{host.stripOrg(`${pr.owner}/${pr.repo}`)}</span>
                      <span className="card-key">#{pr.number}</span>
                    </span>
                    <div className="pool-main">
                      <span className="pool-title">
                        <a className="pr-title-link" href={pr.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                          {pr.title} ↗
                        </a>
                        {pr.draft && <span className="chip chip-cat pr-draft">Draft</span>}
                        <span className="pr-draft">
                          <StatePill pr={pr} />
                        </span>
                      </span>
                      <div className="pool-meta">
                        {isReadyToMerge(pr) && (
                          <span className="pill pr-ready" title="Open, not draft, mergeable & up to date, checks green, no changes requested">
                            ✓ Ready To Merge
                          </span>
                        )}
                        {!closed && <ChecksPill pr={pr} />}
                        {!closed && <MergePill pr={pr} />}
                        <ReviewPill pr={pr} />
                        {pr.issueKey && <IssueChip k={pr.issueKey} />}
                        {pr.featureKey &&
                          (featureKeys.has(pr.featureKey) ? (
                            <button
                              className="pill pill-pr pr-chip-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenFeature(pr.featureKey!);
                              }}
                              title="Open swarm feature"
                            >
                              ⬡ {pr.featureKey}
                            </button>
                          ) : (
                            <span className="pill pill-label">⬡ {pr.featureKey}</span>
                          ))}
                        {closing ? (
                          <span className="badge badge-warn badge-nocap">Closing…</span>
                        ) : running ? (
                          <span className="badge badge-active badge-nocap">● {ACTION_LABELS[running.kind].replace("…", "")}</span>
                        ) : live.length > 0 ? (
                          <span className="badge badge-muted badge-nocap">{live.length} Queued</span>
                        ) : needsYou ? (
                          <span className="badge badge-warn badge-nocap">Agent Needs You</span>
                        ) : null}
                        {!closed && prs.autoUpdate?.enabled && (
                          <AutoUpdateControl pr={pr} auto={prs.autoUpdate} onSet={(b) => setAuto(pr.id, b)} />
                        )}
                        <span className="card-updated">
                          {closed ? `${prState(pr)} ${timeAgo(pr.closedAt ?? pr.updatedAt)}` : `updated ${timeAgo(pr.updatedAt)}`}
                        </span>
                      </div>
                    </div>
                    <div className="pool-actions" onClick={(e) => e.stopPropagation()}>
                      <ActionButtons pr={pr} actions={acts} onPick={(kind) => setComposer({ prId: pr.id, kind })} />
                    </div>
                  </div>
                  {composer?.prId === pr.id && (
                    <div className="pr-row-composer">
                      <ActionComposer
                        pr={pr}
                        kind={composer.kind}
                        onCancel={() => setComposer(null)}
                        onSubmit={(instr) => run(pr.id, composer.kind, instr)}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {open && (
        <PrDrawer
          pr={open}
          actions={byPr.get(open.id) ?? []}
          hasFeature={Boolean(open.featureKey && featureKeys.has(open.featureKey))}
          onOpenFeature={(k) => {
            setOpenId(null);
            onOpenFeature(k);
          }}
          onAct={(kind, instr) => run(open.id, kind, instr)}
          autoUpdate={prs.autoUpdate}
          onSetAuto={(b) => setAuto(open.id, b)}
          onClose={() => setOpenId(null)}
        />
      )}
    </div>
  );
}
