
import { useState } from "react";
import { IssueChip } from "../../components/TrackerMeta";

export { IssueChip };
import {
  ACTION_DESC,
  ACTION_LABELS,
  AUTO_UPDATE_RULE,
  FIX_KINDS,
  actionAvailability,
  isOpenAction,
  isOpenPr,
  type ActionKind,
  type AutoUpdate,
  type AutoUpdatePrStatus,
  type ActionStatus,
  type PrAction,
  type PullRequest,
} from "./prTypes";

export function ChecksPill({ pr }: { pr: PullRequest }) {
  const c = pr.checks;
  if (c.state === "none" || c.total === 0) return <span className="pill pill-label" title="No checks">No Checks</span>;
  if (c.state === "failure" || c.failing.length > 0) {
    const n = c.failing.length || c.total - c.passed;
    return (
      <span className="pill pr-ci pr-ci-fail" title={c.failing.map((f) => f.name).join(", ") || "Checks failing"}>
        ✗ {n} Failing
      </span>
    );
  }
  if (c.state === "pending") {
    return (
      <span className="pill pr-ci pr-ci-pending" title={`${c.passed}/${c.total} passed so far`}>
        ⏳ {c.passed}/{c.total}
      </span>
    );
  }
  return (
    <span className="pill pr-ci pr-ci-ok" title="All checks passed">
      ✓ {c.passed}/{c.total}
    </span>
  );
}

const MERGE_LABEL: Record<PullRequest["mergeState"], string> = {
  clean: "Clean",
  behind: "Behind",
  conflicting: "Conflicting",
  blocked: "Blocked",
  unstable: "Unstable",
  unknown: "Unknown",
};

const MERGE_TONE: Record<PullRequest["mergeState"], string> = {
  clean: "ok",
  behind: "warn",
  conflicting: "bad",
  blocked: "muted",
  unstable: "warn",
  unknown: "muted",
};

export function MergePill({ pr }: { pr: PullRequest }) {
  return <span className={`pill pr-tone-${MERGE_TONE[pr.mergeState]}`} title="Merge state">{MERGE_LABEL[pr.mergeState]}</span>;
}

export function ReviewPill({ pr }: { pr: PullRequest }) {
  const d = pr.review.decision;
  const threads = pr.review.unresolvedThreads ?? 0;
  const label =
    d === "approved" ? "Approved" : d === "changes_requested" ? "Changes Requested" : d === "review_required" ? "Review Required" : "No Review";
  const tone = d === "approved" ? "ok" : d === "changes_requested" ? "bad" : "muted";
  return (
    <span className={`pill pr-tone-${tone}`} title={(pr.review.reviewers ?? []).join(", ") || "Review decision"}>
      {label}
      {threads > 0 ? ` · ${threads} Unresolved` : ""}
    </span>
  );
}

const STATUS_TONE: Record<ActionStatus, string> = {
  queued: "muted",
  running: "active",
  done: "done",
  failed: "bad",
  needs_you: "warn",
};

export function ActionStatusPill({ status }: { status: ActionStatus }) {
  return (
    <span className={`badge badge-${STATUS_TONE[status]} badge-nocap`}>
      {status === "running" ? "● Running" : status === "needs_you" ? "Needs You" : status.charAt(0).toUpperCase() + status.slice(1)}
    </span>
  );
}

/** Row/drawer action buttons with smart enabling. */
export function ActionButtons({
  pr,
  actions,
  disabled,
  onPick,
}: {
  pr: PullRequest;
  actions: PrAction[];
  disabled?: boolean;
  onPick: (kind: ActionKind) => void;
}) {
  if (!isOpenPr(pr)) return null;
  const closing = actions.some((a) => a.kind === "close" && isOpenAction(a));
  return (
    <div className="pr-actions">
      {FIX_KINDS.map((k) => {
        const avail = actionAvailability(pr, k);
        const inFlight = k !== "instruct" && actions.some((a) => a.kind === k && isOpenAction(a));
        const off = disabled || !avail.ok || inFlight;
        const title = inFlight ? "Already queued / running on this PR" : avail.ok ? ACTION_DESC[k] : avail.reason;
        return (
          <button
            key={k}
            className={`btn btn-sm ${k === "instruct" ? "btn-ghost" : avail.ok ? "btn-ghost pr-act-on" : "btn-ghost"}`}
            disabled={off}
            title={title}
            onClick={() => onPick(k)}
          >
            {ACTION_LABELS[k]}
          </button>
        );
      })}
      <span className="pr-actions-sep" aria-hidden />
      <button
        className="btn btn-sm btn-ghost btn-danger pr-close-btn"
        disabled={disabled || closing}
        title={closing ? "Already closing" : ACTION_DESC.close}
        onClick={() => onPick("close")}
      >
        {ACTION_LABELS.close}
      </button>
    </div>
  );
}

/** open / closed / merged pill; renders nothing for open PRs. */
export function StatePill({ pr }: { pr: PullRequest }) {
  const s = pr.state ?? "open";
  if (s === "open") return null;
  return <span className={`pill pr-state pr-state-${s}`}>{s.charAt(0).toUpperCase() + s.slice(1)}</span>;
}

/** Inline composer: optional extra guidance (required for instruct), rebase confirm. */
export function ActionComposer({
  pr,
  kind,
  onSubmit,
  onCancel,
}: {
  pr: PullRequest;
  kind: ActionKind;
  onSubmit: (instruction?: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const required = kind === "instruct";
  const isClose = kind === "close";
  const ref = `${pr.repo}#${pr.number}`;
  const submit = () => {
    if (required && !text.trim()) return;
    if (isClose && !window.confirm(`Close ${ref}? The branch is kept and nothing is merged.`)) return;
    if (
      kind === "rebase" &&
      !window.confirm(
        `Rebase ${pr.id} onto ${pr.baseRef ?? "its base"}? The agent force-pushes your branch with --force-with-lease.`,
      )
    ) {
      return;
    }
    onSubmit(text.trim() || undefined);
  };
  return (
    <div className="pr-composer" onClick={(e) => e.stopPropagation()}>
      <div className="pr-composer-head">
        <strong>{ACTION_LABELS[kind].replace("…", "")}</strong>
        <span className="faint">{ACTION_DESC[kind]}</span>
      </div>
      {isClose && <p className="pr-warn">Close {ref}? The branch is kept and nothing is merged.</p>}
      {kind === "rebase" && (
        <p className="pr-warn">⚠ Force-pushes <code>{pr.headRef ?? "the head branch"}</code> with --force-with-lease.</p>
      )}
      <textarea
        className="textarea"
        rows={required ? 3 : 2}
        autoFocus
        placeholder={
          required
            ? "What should the agent do on this PR?"
            : isClose
              ? "Closing comment (optional) — posted on the PR"
              : "Optional extra guidance for the agent…"
        }
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
        }}
      />
      <div className="note-action-btns">
        <button
          className={`btn btn-sm ${isClose ? "btn-danger-solid" : "btn-primary"}`}
          disabled={required && !text.trim()}
          onClick={submit}
        >
          {kind === "instruct" ? "Send Instruction" : isClose ? `Close ${ref}` : `Run ${ACTION_LABELS[kind]}`}
        </button>
        <button className="btn btn-ghost btn-sm" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * Per-PR auto update-branch control. Renders nothing when the server doesn't
 * report auto-update or for PRs it has no status for (closed PRs).
 */
export function AutoUpdateControl({
  pr,
  auto,
  onSet,
}: {
  pr: PullRequest;
  auto: AutoUpdate | null;
  onSet: (body: { enabled?: boolean; resume?: true }) => void;
}) {
  if (!auto || (pr.state ?? "open") !== "open") return null;
  if (!auto.enabled) {
    return (
      <span className="idle" title={AUTO_UPDATE_RULE}>
        Auto-Update Disabled on Server
      </span>
    );
  }
  const st: AutoUpdatePrStatus = auto.status[pr.id] ?? { eligible: false, reason: "no status yet", enabled: true };
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  const toggle = (
    <label className={`au-toggle${st.enabled ? " is-on" : ""}`} title={AUTO_UPDATE_RULE} onClick={stop}>
      <input type="checkbox" checked={st.enabled} onChange={(e) => onSet({ enabled: e.target.checked })} />
      <span className="au-switch" aria-hidden />
      Auto-Update ⟳
    </label>
  );
  let state: React.ReactNode;
  if (!st.enabled) state = <span className="idle">Auto-Update Off</span>;
  else if (st.paused)
    state = (
      <>
        <span className="pill au-paused" title={`Paused: ${st.paused}`}>
          ⟳ Paused
        </span>
        <button
          className="link-btn"
          onClick={(e) => {
            stop(e);
            onSet({ resume: true });
          }}
          title={`Paused: ${st.paused}`}
        >
          Resume
        </button>
      </>
    );
  else if (st.eligible)
    state = (
      <span className="pill au-soon" title={st.reason || "Only behind its base — the server will update it"}>
        ⟳ Updating Soon
      </span>
    );
  else
    state = (
      <span className="idle au-wait" title={st.reason}>
        Waiting: {st.reason}
      </span>
    );
  return (
    <span className="au" onClick={stop}>
      {toggle}
      {state}
    </span>
  );
}
