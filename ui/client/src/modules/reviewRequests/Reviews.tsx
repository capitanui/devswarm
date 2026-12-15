import { codeHostName, codeHostNow, useAppConfig } from "../../appConfig";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { requestOnDemand } from "../../onDemand";
import {
  EVENT_LABEL,
  SEVERITIES,
  SEVERITY_LABEL,
  VERDICT_LABEL,
  VERDICT_TONE,
  findingRef,
  isPersonal,
  reviewState,
  type ReviewDraft,
  type ReviewEvent,
  type ReviewFinding,
  type ReviewRequest,
  type ReviewState,
} from "./reviewTypes";
import type { ReviewsData } from "./useReviews";
import { STALE_DAYS } from "../../types";
import { AskAgents } from "../../components/AskAgents";
import { Markdown } from "../../components/Markdown";
import { IssueChip } from "../../components/TrackerMeta";
import { timeAgo } from "../../components/timeAgo";
// With the component, so a pack that builds its own review section from it gets the styles too.
import "../shared.css";
import "./reviews.css";

/** What differs between review sections (review requests, and any review tab a module adds). */
export interface ReviewsUi {
  title: string;
  /** Reviewer agent's display name, e.g. "PrReviewer". */
  reviewer: string;
  emptyTitle: string;
  emptyText: string;
  /**
   * The summary is a private briefing: never posted, no Overall Comment box,
   * and posting sends only the selected findings, inline on their lines.
   */
  privateSummary?: boolean;
  /** Show the "Watching" requested-from option (PRs with no request in a watched repo). */
  watch?: boolean;
  /** Extra block in the drawer above the findings (e.g. the migration analysis). */
  renderAnalysis?: (draft: ReviewDraft, pr: ReviewRequest) => ReactNode;
  /**
   * Items the human can tick to compose a comment to the author (private-summary
   * sections): e.g. the reviewer's questions (on by default) and recommendations.
   */
  commentItems?: (draft: ReviewDraft) => Array<{ id: string; text: string; group: string; on: boolean }>;
  /** Extra block above the list (e.g. cross-PR recommendations). */
  renderExtra?: () => ReactNode;
  /** Extra pills on a row (e.g. analysis verdict chips). */
  renderRowExtra?: (pr: ReviewRequest, draft?: ReviewDraft) => ReactNode;
  filtersKey: string;
}

export const PR_REVIEWS_UI: ReviewsUi = {
  title: "Reviews",
  reviewer: "PrReviewer",
  emptyTitle: "No Reviews Requested",
  emptyText: "Nothing is waiting for your review or your team's. Press Refresh to check the code host again.",
  filtersKey: "swarm.reviewFilters.v1",
};

interface Props {
  ui?: ReviewsUi;
  reviews: ReviewsData;
  onToast: (text: string, kind: "ok" | "err") => void;
  /** Open the running PrReviewer run for this PR in the Agents tab. */
  onOpenRun: (prId: string) => void;
}

type From = "me" | "team" | "reviewed" | "watch" | "all";
interface Filters {
  from: From;
  hideBots: boolean;
  hideDrafts: boolean;
  repo: string;
  q: string;
  olderThan: number;
}
const DEFAULTS: Filters = { from: "all", hideBots: true, hideDrafts: false, repo: "", q: "", olderThan: 0 };

function loadFilters(key: string): Filters {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null");
    if (v && typeof v === "object") return { ...DEFAULTS, ...v };
  } catch {
    /* ignore */
  }
  return DEFAULTS;
}

function ageDays(ts?: string): number {
  const t = ts ? Date.parse(ts) : NaN;
  return Number.isNaN(t) ? 0 : Math.floor((Date.now() - t) / 86_400_000);
}

function shortRepo(pr: ReviewRequest): string {
  return codeHostNow().stripOrg(`${pr.owner}/${pr.repo}`);
}

function SeverityPill({ s }: { s: ReviewFinding["severity"] }) {
  return <span className={`pill sev sev-${s}`}>{SEVERITY_LABEL[s]}</span>;
}

function SeverityCounts({ findings }: { findings: ReviewFinding[] }) {
  return (
    <>
      {SEVERITIES.map((s) => {
        const n = findings.filter((f) => f.severity === s).length;
        return n > 0 ? (
          <span key={s} className={`pill sev sev-${s}`} title={`${n} ${SEVERITY_LABEL[s].toLowerCase()} finding${n === 1 ? "" : "s"}`}>
            {n} {SEVERITY_LABEL[s]}
          </span>
        ) : null;
      })}
    </>
  );
}

function StateCell({
  pr,
  draft,
  state,
  onRun,
  onOpenRun,
  rn,
}: {
  rn: string;
  pr: ReviewRequest;
  draft?: ReviewDraft;
  state: ReviewState;
  onRun: () => void;
  onOpenRun: () => void;
}) {
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  switch (state) {
    case "none":
      return (
        <button
          className="btn btn-primary btn-sm"
          onClick={(e) => {
            stop(e);
            onRun();
          }}
          title={`Run ${rn} on this PR (draft only — nothing is posted)`}
        >
          Run Review
        </button>
      );
    case "reviewing":
      return (
        <button
          className="pill run-chip run-chip-step pr-chip-btn"
          onClick={(e) => {
            stop(e);
            onOpenRun();
          }}
          title={`Open the ${rn} run in Agents`}
        >
          <span className="spinner" /> Reviewing… ↗
        </button>
      );
    case "posting":
      return (
        <span className="pill run-chip">
          <span className="spinner" /> Posting…
        </span>
      );
    case "posted":
      return (
        <span className="rv-state">
          {draft?.posted?.url ? (
            <a className="pill rv-posted" href={draft.posted.url} target="_blank" rel="noreferrer" onClick={stop}>
              Posted ({EVENT_LABEL[(draft.posted.event as ReviewEvent) ?? "COMMENT"] ?? draft.posted.event}) ↗
            </a>
          ) : (
            <span className="pill rv-posted">Posted ({draft?.posted?.event ?? "—"})</span>
          )}
          <button
            className="btn btn-ghost btn-sm"
            onClick={(e) => {
              stop(e);
              onRun();
            }}
            title={`Run ${rn} again${pr.headSha && draft?.headSha && pr.headSha !== draft.headSha ? " — the PR has new commits since your review" : ""} (draft only — nothing is posted)`}
          >
            Review Again
          </button>
        </span>
      );
    case "stale":
      return (
        <button
          className="btn btn-ghost btn-sm rv-stale"
          onClick={(e) => {
            stop(e);
            onRun();
          }}
          title={`The PR has new commits since the review${pr.headSha ? ` (head ${pr.headSha.slice(0, 7)})` : ""}`}
        >
          New Commits — Re-Run Review
        </button>
      );
    case "failed":
      return (
        <span className="rv-state">
          <span className="badge badge-bad badge-nocap" title={draft?.error}>
            Review Failed
          </span>
          <button
            className="btn btn-ghost btn-sm"
            onClick={(e) => {
              stop(e);
              onRun();
            }}
          >
            Re-Run
          </button>
        </span>
      );
    case "ready":
      return draft ? (
        <span className="rv-state">
          <span className={`badge badge-${VERDICT_TONE[draft.verdict]} badge-nocap`}>{VERDICT_LABEL[draft.verdict]}</span>
          <SeverityCounts findings={draft.findings} />
          {draft.findings.length === 0 && <span className="faint">No findings</span>}
        </span>
      ) : null;
  }
}

/** Confirmation that previews exactly what will be posted. */
function PostConfirm({
  inlineOnly,
  pr,
  event,
  body,
  findings,
  onConfirm,
  onCancel,
}: {
  inlineOnly?: boolean;
  pr: ReviewRequest;
  event: ReviewEvent;
  body: string;
  findings: ReviewFinding[];
  onConfirm: () => void;
  onCancel: () => void;
}) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onCancel]);
  const ref = `${pr.repo}#${pr.number}`;
  const n = findings.length;
  const question =
    event === "APPROVE"
      ? n > 0
        ? `Approve ${ref} with ${n} comment${n === 1 ? "" : "s"}?`
        : `Approve ${ref}?`
      : n === 0
        ? `Post a ${EVENT_LABEL[event]} review on ${ref}?`
        : `Post ${n} comment${n === 1 ? "" : "s"} as ${EVENT_LABEL[event]} on ${ref}?`;
  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div className="modal rv-confirm" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <h3 className="modal-title">{question}</h3>
        <p className="rv-public">
          ⚠ This posts publicly on the code host under <strong>your</strong> account. Exactly this will be posted:
        </p>
        <div className="rv-preview">
          <div className="rv-preview-head">
            <span className={`badge badge-${event === "APPROVE" ? "done" : event === "REQUEST_CHANGES" ? "bad" : "warn"} badge-nocap`}>
              {EVENT_LABEL[event]}
            </span>
            <span className="faint">{inlineOnly ? "Comment to the author · your briefing stays private" : "Overall comment"}</span>
          </div>
          {body.trim() ? <Markdown source={body} /> : <p className="faint">{inlineOnly ? "(no comment — inline findings only)" : "(no overall comment)"}</p>}
          {n > 0 && (
            <ol className="rv-preview-list">
              {findings.map((f) => (
                <li key={f.id}>
                  <SeverityPill s={f.severity} /> <code>{findingRef(f)}</code>
                  {!f.line && <span className="faint"> (file comment)</span>} — <strong>{f.title}</strong>
                  <div className="rv-preview-body">{f.body}</div>
                </li>
              ))}
            </ol>
          )}
        </div>
        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button
            className={`btn ${event === "REQUEST_CHANGES" ? "btn-danger-solid" : "btn-primary"}`}
            onClick={onConfirm}
            autoFocus
          >
            {event === "APPROVE" ? "Approve on the code host" : `Post ${EVENT_LABEL[event]} on the code host`}
          </button>
        </div>
      </div>
    </div>
  );
}

function FindingItem({
  f,
  disabled,
  onPatch,
}: {
  f: ReviewFinding;
  disabled: boolean;
  onPatch: (p: Partial<Pick<ReviewFinding, "selected" | "body" | "title">>) => void;
}) {
  const [body, setBody] = useState(f.body);
  useEffect(() => setBody(f.body), [f.body]);
  return (
    <div className={`rv-finding${f.selected ? " is-selected" : ""}`}>
      <div className="rv-finding-head">
        <input
          type="checkbox"
          checked={f.selected}
          disabled={disabled}
          onChange={(e) => onPatch({ selected: e.target.checked })}
          aria-label={`Post finding ${f.id}`}
        />
        <SeverityPill s={f.severity} />
        <code className="rv-ref">{findingRef(f)}</code>
        <strong className="rv-title">{f.title}</strong>
      </div>
      <textarea
        className="textarea mono-area"
        rows={Math.min(10, Math.max(3, body.split("\n").length + 1))}
        value={body}
        disabled={disabled}
        onChange={(e) => setBody(e.target.value)}
        onBlur={() => body !== f.body && onPatch({ body })}
      />
    </div>
  );
}

function ReviewDrawer({
  ui,
  pr,
  draft,
  state,
  reviews,
  onToast,
  onOpenRun,
  onClose,
}: {
  ui: ReviewsUi;
  pr: ReviewRequest;
  draft?: ReviewDraft;
  state: ReviewState;
  reviews: ReviewsData;
  onToast: Props["onToast"];
  onOpenRun: () => void;
  onClose: () => void;
}) {
  const [overall, setOverall] = useState(draft?.summary ?? "");
  const [overallTouched, setOverallTouched] = useState(false);
  useEffect(() => {
    if (!overallTouched) setOverall(draft?.summary ?? "");
  }, [draft?.summary, overallTouched]);
  const [confirm, setConfirm] = useState<ReviewEvent | null>(null);
  const [busy, setBusy] = useState(false);
  // Comment to the author (private-summary sections): compose from ticked items, then edit freely.
  const items = useMemo(() => (draft && ui.commentItems ? ui.commentItems(draft) : []), [draft, ui]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [authorText, setAuthorText] = useState("");
  const [authorTouched, setAuthorTouched] = useState(false);
  const compose = useCallback(
    (ids: Set<string>) => {
      const chosen = items.filter((i) => ids.has(i.id));
      if (!chosen.length) return "";
      const groups = [...new Set(chosen.map((i) => i.group))];
      return groups
        .map((g) => {
          const list = chosen.filter((i) => i.group === g);
          return `${g}\n${list.map((i, k) => (list.length > 1 ? `${k + 1}. ${i.text}` : i.text)).join("\n")}`;
        })
        .join("\n\n");
    },
    [items],
  );
  useEffect(() => {
    const ids = new Set(items.filter((i) => i.on).map((i) => i.id));
    setPicked(ids);
    setAuthorText(compose(ids));
    setAuthorTouched(false);
  }, [draft?.reviewedAt, items, compose]);
  const togglePick = (id: string) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
    if (!authorTouched || window.confirm("Recompose the comment from the ticked items? Your edits will be replaced.")) {
      setAuthorText(compose(next));
      setAuthorTouched(false);
    }
  };
  const hasAuthorText = !!ui.privateSummary && authorText.trim().length > 0;

  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && !confirm && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose, confirm]);

  const findings = draft?.findings ?? [];
  const selected = findings.filter((f) => f.selected);
  const selBlocking = selected.filter((f) => f.severity === "blocker" || f.severity === "major");
  const selMinor = selected.length - selBlocking.length;
  const locked = state === "posted" || state === "posting" || state === "reviewing";
  const canPost = state === "ready";

  const patch = (fid: string, p: Partial<Pick<ReviewFinding, "selected" | "body" | "title">>) =>
    reviews.patch(pr.id, fid, p).catch((e) => onToast(`Save failed: ${(e as Error).message}`, "err"));

  const doPost = async (event: ReviewEvent) => {
    setConfirm(null);
    setBusy(true);
    try {
      await reviews.post(pr.id, { event, body: ui.privateSummary ? authorText.trim() || undefined : overall.trim() || undefined });
      onToast(`${EVENT_LABEL[event]} sent to the poster for ${pr.repo}#${pr.number} — it shows Posted ↗ once ${codeHostName()} confirms`, "ok");
    } catch (e) {
      const msg = (e as Error).message;
      onToast(
        e instanceof TypeError
          ? `Could not reach the server — nothing was posted to ${pr.repo}#${pr.number}. Check the connection and try again.`
          : `Post refused: ${msg || "the server rejected it"}`,
        "err",
      );
    } finally {
      setBusy(false);
    }
  };

  const askBlock = (
    <section className="rv-ask">
      <h4 className="plan-subhead">Ask About This PR</h4>
      <AskAgents
        inquiries={reviews.questions?.[pr.id] ?? []}
        onAsk={(q) => reviews.ask(pr.id, q).catch((e) => onToast(`Ask failed: ${(e as Error).message}`, "err"))}
        onRetry={(qid) => reviews.retryQuestion(pr.id, qid).catch((e) => onToast(`Retry failed: ${(e as Error).message}`, "err"))}
        placeholder="How does this feature work? Why is this change here? What calls this method? (⌘↵ to ask)"
        emptyText="Ask anything about this PR — answers are researched from its code and cite file:line. Nothing is posted."
      />
    </section>
  );

  const rerun = () =>
    reviews
      .review(pr.id)
      .then(() => onToast(`${ui.reviewer} started on ${pr.repo}#${pr.number}`, "ok"))
      .catch((e) => onToast(`Failed: ${(e as Error).message}`, "err"));

  return (
    <div className="drawer-overlay" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <div>
            <div className="drawer-key-row">
              <span className="card-key">
                {shortRepo(pr)}#{pr.number}
              </span>
              <FromPills pr={pr} />
              {draft && state === "ready" && (
                <span className={`badge badge-${VERDICT_TONE[draft.verdict]} badge-nocap`}>Recommends {VERDICT_LABEL[draft.verdict]}</span>
              )}
            </div>
            <h2 className="drawer-title">
              <a className="link" href={pr.url} target="_blank" rel="noreferrer">
                {pr.title} ↗
              </a>
            </h2>
            <button
              className="btn btn-ghost btn-sm"
              title="Analyse this PR and run the testing workflow on its head — nothing is posted"
              onClick={() => requestOnDemand({ target: { kind: "pr", pr: pr.url } })}
            >
              Test This PR…
            </button>
            <div className="drawer-sub">
              <span>by {pr.author}</span>
              {pr.headRef && (
                <span>
                  · <code>{pr.headRef}</code> → <code>{pr.baseRef ?? "base"}</code>
                </span>
              )}
              <span>
                · <span className="rv-add">+{pr.additions ?? 0}</span> <span className="rv-del">−{pr.deletions ?? 0}</span> · {pr.changedFiles ?? "?"} files
              </span>
              <span>· updated {timeAgo(pr.updatedAt)}</span>
            </div>
            <div className="drawer-meta">
              {pr.issueKey && <IssueChip k={pr.issueKey} />}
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

        <div className="drawer-body">
          {state === "none" && (
            <div className="rv-empty">
              <p>Not reviewed yet. {ui.reviewer} writes a draft review here — nothing is posted until you choose to.</p>
              <button className="btn btn-primary" onClick={rerun}>
                Run Review
              </button>
            </div>
          )}
          {state === "reviewing" && (
            <div className="plan-pending">
              <span className="spinner" /> {ui.reviewer} is reviewing this PR…{" "}
              <button className="link-btn" onClick={onOpenRun}>
                View Run ↗
              </button>
            </div>
          )}
          {state === "stale" && (
            <div className="banner rv-stale-banner">
              <strong>New Commits</strong>
              <p>The PR moved since this review — re-run before posting.</p>
              <button className="btn btn-ghost btn-sm" onClick={rerun}>
                Re-Run Review
              </button>
            </div>
          )}
          {state === "failed" && (
            <div className="banner banner-error">
              <strong>Review Failed</strong>
              <p>{draft?.error ?? "Unknown error"}</p>
            </div>
          )}
          {draft?.posted && (
            <div className="banner rv-posted-banner">
              <strong>Posted ({EVENT_LABEL[draft.posted.event as ReviewEvent] ?? draft.posted.event})</strong>
              <p>
                {draft.posted.commentCount} comment{draft.posted.commentCount === 1 ? "" : "s"} · {timeAgo(draft.posted.at)}{" "}
                {draft.posted.url && (
                  <a className="link" href={draft.posted.url} target="_blank" rel="noreferrer">
                    View on the code host ↗
                  </a>
                )}
              </p>
              {draft.status === "posted" && (
                <button className="btn btn-ghost btn-sm" onClick={rerun}>
                  Review Again
                </button>
              )}
            </div>
          )}

          {(!draft || draft.status === "reviewing") && askBlock}
          {draft && draft.status !== "reviewing" && (
            <>
              <div className="hypo-box">
                <span className="hypo-label">{ui.privateSummary ? "Briefing — Private, Never Posted" : "Summary"}</span>
                <Markdown source={draft.summary || "_No summary._"} />
                <p className="faint rv-meta">
                  {draft.by} · reviewed {timeAgo(draft.reviewedAt)} at <code>{draft.headSha.slice(0, 7)}</code>
                </p>
              </div>
              {askBlock}
              {(draft.lenses ?? []).length > 0 && (
                <div className="drawer-meta rv-lenses">
                  <span className="faint">Lenses:</span>
                  {draft.lenses!.map((l) => (
                    <span key={l} className="chip chip-cat">
                      {l}
                    </span>
                  ))}
                </div>
              )}

              {ui.renderAnalysis?.(draft, pr)}

              <h4 className="plan-subhead">
                Findings ({selected.length} of {findings.length} Selected)
              </h4>
              {findings.length === 0 ? (
                <p className="empty">No findings — {ui.reviewer} found nothing to comment on.</p>
              ) : (
                <div className="rv-findings">
                  {[...findings]
                    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity))
                    .map((f) => (
                      <FindingItem key={f.id} f={f} disabled={locked} onPatch={(p) => patch(f.id, p)} />
                    ))}
                </div>
              )}

              {!draft.posted && (
                <div className="rv-footer">
                  {ui.privateSummary && (
                    <div className="rv-author">
                      <label className="rv-overall-label" htmlFor="rv-author">
                        Comment to the Author
                      </label>
                      {items.length > 0 && (
                        <ul className="rv-author-items">
                          {items.map((i) => (
                            <li key={i.id}>
                              <label>
                                <input type="checkbox" checked={picked.has(i.id)} disabled={locked} onChange={() => togglePick(i.id)} />
                                <span className="faint">{i.group.replace(/:$/, "")}</span> {i.text}
                              </label>
                            </li>
                          ))}
                        </ul>
                      )}
                      <textarea
                        id="rv-author"
                        className="textarea"
                        rows={Math.min(12, Math.max(3, authorText.split("\n").length + 1))}
                        value={authorText}
                        disabled={locked}
                        placeholder="Optional — posted as the review comment. Tick items above or write your own."
                        onChange={(e) => {
                          setAuthorText(e.target.value);
                          setAuthorTouched(true);
                        }}
                      />
                    </div>
                  )}
                  {!ui.privateSummary && (
                    <>
                      <label className="rv-overall-label" htmlFor="rv-overall">
                        Overall Comment
                      </label>
                      <textarea
                        id="rv-overall"
                        className="textarea"
                        rows={3}
                        value={overall}
                        disabled={locked}
                        onChange={(e) => {
                          setOverall(e.target.value);
                          setOverallTouched(true);
                        }}
                      />
                    </>
                  )}
                  <p className="rv-public">
                    ⚠ These buttons post publicly on the code host under <strong>your</strong> account
                    {ui.privateSummary ? " — the comment above and the selected findings (each inline on its line); the briefing is never posted" : ""}. You'll see a
                    preview first.
                  </p>
                  <div className="rv-actions">
                    <button
                      className="btn btn-ghost"
                      disabled={!canPost || busy || (selected.length === 0 && !hasAuthorText)}
                      onClick={() => setConfirm("COMMENT")}
                      title={selected.length === 0 && !hasAuthorText ? (ui.privateSummary ? "Select a finding or write a comment" : "Select at least one finding") : undefined}
                    >
                      {ui.privateSummary && selected.length === 0 ? "Post Comment" : "Post Comments"}
                    </button>
                    <button
                      className="btn btn-ghost btn-danger"
                      disabled={!canPost || busy || (selected.length === 0 && !hasAuthorText)}
                      onClick={() => setConfirm("REQUEST_CHANGES")}
                      title={selected.length === 0 && !hasAuthorText ? (ui.privateSummary ? "Select a finding or write a comment" : "Select at least one finding") : undefined}
                    >
                      Request Changes
                    </button>
                    <button
                      className="btn btn-primary"
                      disabled={!canPost || busy || selBlocking.length > 0}
                      onClick={() => setConfirm("APPROVE")}
                      title={selBlocking.length > 0 ? "Unselect blocker/major findings to approve" : undefined}
                    >
                      {selMinor > 0 && selBlocking.length === 0 ? `Approve With ${selMinor} Comment${selMinor === 1 ? "" : "s"}` : "Approve"}
                    </button>
                    <span className="rv-actions-spacer" />
                    <button className="btn btn-ghost" disabled={state === "reviewing" || state === "posting"} onClick={rerun}>
                      Re-Run Review
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </aside>
      {confirm && (
        <PostConfirm
          inlineOnly={ui.privateSummary}
          pr={pr}
          event={confirm}
          body={ui.privateSummary ? authorText : overall}
          findings={selected}
          onConfirm={() => doPost(confirm)}
          onCancel={() => setConfirm(null)}
        />
      )}
    </div>
  );
}

/** Who the review is from: Me / the team / "Reviewed" (no open request, you reviewed it before). */
function FromPills({ pr }: { pr: ReviewRequest }) {
  return (
    <>
      {isPersonal(pr) && <span className="pill rv-me">Me</span>}
      {pr.requestedFrom.includes("team") && <span className="pill pill-team">{teamLabel(pr)}</span>}
      {pr.requestedFrom.length === 1 && pr.requestedFrom[0] === "watch" && (
        <span className="pill pill-label" title="No review requested from you or your team — watched repo">
          Watching
        </span>
      )}
      {pr.requestedFrom.length === 1 && pr.requestedFrom[0] === "reviewed" && (
        <span className="pill pill-label" title="No open review request — you reviewed this PR before">
          Reviewed Before
        </span>
      )}
    </>
  );
}

function teamLabel(pr: ReviewRequest): string {
  if (!pr.team) return "Team";
  return codeHostNow().teamLabel(pr.team);
}

/** PRs where my (or my team's) review is requested, with PrReviewer drafts I can post. */
export function Reviews({ ui = PR_REVIEWS_UI, reviews, onToast, onOpenRun }: Props) {
  const myTeam = useAppConfig().tracker.team;
  const [f, setFState] = useState<Filters>(() => loadFilters(ui.filtersKey));
  const setF = (p: Partial<Filters>) =>
    setFState((prev) => {
      const next = { ...prev, ...p };
      try {
        localStorage.setItem(ui.filtersKey, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  const [openId, setOpenId] = useState<string | null>(null);

  const all = reviews.snapshot.prs;
  const draftOf = useMemo(() => new Map(reviews.drafts.map((d) => [d.prId, d])), [reviews.drafts]);
  const repos = useMemo(() => [...new Set(all.map(shortRepo))].sort(), [all]);
  const nonBot = all.filter((p) => !f.hideBots || !p.authorIsBot);
  const counts = {
    me: nonBot.filter(isPersonal).length,
    team: nonBot.filter((p) => p.requestedFrom.includes("team")).length,
    watch: nonBot.filter((p) => p.requestedFrom.includes("watch")).length,
    reviewed: nonBot.filter((p) => ["ready", "stale"].includes(reviewState(p, draftOf.get(p.id)))).length,
    posted: nonBot.filter((p) => reviewState(p, draftOf.get(p.id)) === "posted").length,
  };

  const rows = useMemo(
    () =>
      all
        .filter((p) => !f.hideBots || !p.authorIsBot)
        .filter((p) => !f.hideDrafts || !p.draft)
        .filter((p) => f.from === "all" || p.requestedFrom.includes(f.from))
        .filter((p) => !f.repo || shortRepo(p) === f.repo)
        .filter((p) => !f.olderThan || ageDays(p.updatedAt) >= f.olderThan)
        .filter(
          (p) =>
            !f.q ||
            `${p.id} ${p.title} ${p.author} ${p.issueKey ?? ""} ${p.headRef ?? ""}`.toLowerCase().includes(f.q.toLowerCase()),
        )
        .sort(
          (a, b) =>
            Number(isPersonal(b)) - Number(isPersonal(a)) || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
        ),
    [all, f],
  );

  const run = (prId: string) =>
    reviews
      .review(prId)
      .then(() => onToast(`${ui.reviewer} started on ${prId}`, "ok"))
      .catch((e) => onToast(`Failed: ${(e as Error).message}`, "err"));

  if (reviews.available === false) {
    return (
      <div className="view-scroll">
        <div className="empty-state">
          <h2>Reviews Aren't Available Yet</h2>
          <p>
            This server doesn't expose <code>/api/reviews</code> yet. Once it does, PRs waiting for your review show
            up here.
          </p>
          <button className="btn btn-ghost" onClick={reviews.refresh}>
            Check Again
          </button>
        </div>
      </div>
    );
  }

  const syncing = Boolean(reviews.snapshot.syncRequestedAt);
  const open = all.find((p) => p.id === openId) ?? null;
  const filtersActive = f.from !== "all" || !f.hideBots || f.hideDrafts || f.repo || f.q || f.olderThan;

  return (
    <div className="view-scroll">
      <div className="view-head">
        <div className="view-head-info">
          <strong>{ui.title}</strong>
          <span className="faint">
            {all.length} requested · synced {timeAgo(reviews.snapshot.syncedAt)}
          </span>
          <span className="pr-counts">
            <span className="pill rv-me">{counts.me} Requested From Me</span>
            <span className="pill pill-team">{counts.team} From {ui.watch ? "Team" : myTeam || "Team"}</span>
            {ui.watch && <span className="pill pill-label">{counts.watch} Watching</span>}
            <span className="pill pr-tone-warn">{counts.reviewed} Reviewed</span>
            <span className="pill pr-tone-ok">{counts.posted} Posted</span>
          </span>
        </div>
        <div className="view-head-actions">
          <button
            className="btn btn-primary"
            disabled={syncing}
            onClick={() =>
              reviews
                .sync()
                .then(() => onToast("Review requests refresh started", "ok"))
                .catch((e) => onToast(`Refresh failed: ${(e as Error).message}`, "err"))
            }
          >
            {syncing ? (
              <>
                <span className="spinner" /> Syncing…
              </>
            ) : (
              "Refresh"
            )}
          </button>
        </div>
      </div>
      {reviews.error && <div className="banner banner-error">{ui.title}: {reviews.error}</div>}
      {ui.renderExtra?.()}

      <div className="pool-toolbar">
        <input
          className="input pool-search"
          placeholder="Filter by title, repo, author, issue key…"
          value={f.q}
          onChange={(e) => setF({ q: e.target.value })}
        />
        <label className="pool-ctl">
          Requested From
          <select className="select" value={f.from} onChange={(e) => setF({ from: e.target.value as From })}>
            <option value="all">All</option>
            <option value="me">Me</option>
            <option value="team">Team</option>
            <option value="reviewed">Reviewed Before</option>
            {ui.watch && <option value="watch">Watching</option>}
          </select>
        </label>
        <label className="pool-ctl">
          Repo
          <select className="select" value={f.repo} onChange={(e) => setF({ repo: e.target.value })}>
            <option value="">All</option>
            {repos.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <label className="pool-ctl">
          Older Than
          <select className="select" value={f.olderThan} onChange={(e) => setF({ olderThan: Number(e.target.value) })}>
            <option value={0}>Any Age</option>
            {[1, 3, 7, ...STALE_DAYS].map((d) => (
              <option key={d} value={d}>
                {d} {d === 1 ? "Day" : "Days"}
              </option>
            ))}
          </select>
        </label>
        <label className="pool-ctl pool-check" title="Hide PRs that are still drafts on the code host">
          <input type="checkbox" checked={f.hideDrafts} onChange={(e) => setF({ hideDrafts: e.target.checked })} />
          Hide Drafts
        </label>
        <label className="pool-ctl pool-check" title="Hide renovate, dependabot and svc-* PRs">
          <input type="checkbox" checked={f.hideBots} onChange={(e) => setF({ hideBots: e.target.checked })} />
          Hide Bots
        </label>
        {filtersActive && (
          <button className="link-btn" onClick={() => setF(DEFAULTS)}>
            Clear Filters
          </button>
        )}
        <span className="pool-count">
          {rows.length} of {all.length}
        </span>
      </div>

      {all.length === 0 ? (
        <div className="empty-state">
          <h2>{syncing ? "Syncing…" : ui.emptyTitle}</h2>
          <p>{ui.emptyText}</p>
        </div>
      ) : rows.length === 0 ? (
        <p className="empty pool-none">No PRs match these filters.</p>
      ) : (
        <div className="pool-group">
          <div className="pool-rows">
            {rows.map((pr) => {
              const d = draftOf.get(pr.id);
              const st = reviewState(pr, d);
              return (
                <div
                  key={pr.id}
                  className={`pool-row rv-row${isPersonal(pr) ? " is-me" : ""}`}
                  onClick={() => setOpenId(pr.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => e.key === "Enter" && setOpenId(pr.id)}
                >
                  <span className="pr-ref">
                    <span className="faint">{shortRepo(pr)}</span>
                    <span className="card-key">#{pr.number}</span>
                  </span>
                  <div className="pool-main">
                    <span className="pool-title">
                      <a className="pr-title-link" href={pr.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                        {pr.title} ↗
                      </a>
                    </span>
                    <div className="pool-meta">
                      {pr.draft && (
                        <span className="pill pill-label" title="Draft on the code host — the author hasn't marked it ready for review">
                          Draft
                        </span>
                      )}
                      <FromPills pr={pr} />
                      <span className="pill pill-label" title="Author">
                        @{pr.author}
                      </span>
                      <span className="pill pill-label rv-size" title={`${pr.changedFiles ?? "?"} files changed`}>
                        <span className="rv-add">+{pr.additions ?? 0}</span> <span className="rv-del">−{pr.deletions ?? 0}</span> ·{" "}
                        {pr.changedFiles ?? "?"} Files
                      </span>
                      {pr.issueKey && <IssueChip k={pr.issueKey} />}
                      {ui.renderRowExtra?.(pr, d)}
                      <span className="card-updated">updated {timeAgo(pr.updatedAt)}</span>
                    </div>
                  </div>
                  <div className="pool-actions rv-state-col">
                    <StateCell rn={ui.reviewer} pr={pr} draft={d} state={st} onRun={() => run(pr.id)} onOpenRun={() => onOpenRun(pr.id)} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {open && (
        <ReviewDrawer
          ui={ui}
          pr={open}
          draft={draftOf.get(open.id)}
          state={reviewState(open, draftOf.get(open.id))}
          reviews={reviews}
          onToast={onToast}
          onOpenRun={() => onOpenRun(open.id)}
          onClose={() => setOpenId(null)}
        />
      )}
    </div>
  );
}
