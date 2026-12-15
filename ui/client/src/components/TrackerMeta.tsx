import { issueUrlFor, trackerName, useAppConfig } from "../appConfig";
import { PRIORITY_LABELS, isLegacy, trackerSyncLabel, type Feature, type TrackerSync } from "../types";

/** Compact tracker metadata: status, team, priority, labels, legacy marker. */
export function TrackerMeta({ feature: f, maxLabels = 3 }: { feature: Feature; maxLabels?: number }) {
  const labels = f.labels ?? [];
  const shown = labels.slice(0, maxLabels);
  return (
    <>
      {isLegacy(f) && (
        <span className="pill pill-legacy" title={`Record of an earlier tracker (${f.legacyKey}) — not linked to a tracker issue`}>
          Legacy
        </span>
      )}
      {f.trackerStatus && (
        <span
          className={`pill pill-status status-${f.trackerStatusCategory ?? "unknown"}`}
          title={`Tracker status${f.trackerStatusCategory ? ` (${f.trackerStatusCategory})` : ""}`}
        >
          {f.trackerStatus}
        </span>
      )}
      {f.team && <span className="pill pill-team" title="Tracker team">{f.team}</span>}
      {f.priority ? <PriorityPill priority={f.priority} /> : null}
      {shown.map((l) => (
        <span key={l} className="pill pill-label" title="Tracker label">
          {l}
        </span>
      ))}
      {labels.length > shown.length && (
        <span className="pill pill-label" title={labels.slice(maxLabels).join(", ")}>
          +{labels.length - shown.length}
        </span>
      )}
    </>
  );
}

export function PriorityPill({ priority }: { priority?: number }) {
  if (!priority) return <span className="pill pill-prio prio-0">—</span>;
  return (
    <span className={`pill pill-prio prio-${priority}`} title="Tracker priority">
      {PRIORITY_LABELS[priority] ?? `P${priority}`}
    </span>
  );
}

export function TrackerSyncBadge({ sync }: { sync: TrackerSync }) {
  const tone = sync.status === "done" ? "done" : sync.status === "failed" ? "bad" : sync.status === "skipped" ? "idle" : "active";
  const tip =
    sync.note ??
    [sync.target ?? sync.transition ? `${trackerName()} → ${sync.target ?? sync.transition}` : null, sync.assignToMe ? "assign to me" : null, sync.syncedAt ? `synced ${new Date(sync.syncedAt).toLocaleString()}` : null]
      .filter(Boolean)
      .join(" · ");
  return (
    <span className={`badge badge-${tone} badge-nocap`} title={tip}>
      {trackerSyncLabel(sync)}
    </span>
  );
}

/** Link to the tracker issue, or the legacy-tracker one when no tracker issue exists. */
export function IssueLink({ feature: f, className = "link" }: { feature: Feature; className?: string }) {
  if (f.issueUrl) {
    return (
      <a href={f.issueUrl} target="_blank" rel="noreferrer" className={className} onClick={(e) => e.stopPropagation()}>
        {trackerName()} ↗
      </a>
    );
  }
  if (f.legacyUrl) {
    return (
      <a href={f.legacyUrl} target="_blank" rel="noreferrer" className={className} onClick={(e) => e.stopPropagation()}>
        Earlier tracker ↗
      </a>
    );
  }
  return null;
}

/** An issue key as a chip that links to the issue on the tracker. */
export function IssueChip({ k }: { k: string }) {
  const href = issueUrlFor(useAppConfig(), k);
  // No issue URL base configured: show the key without a link.
  if (!href) return <span className="pill pill-team">{k}</span>;
  return (
    <a className="pill pill-team" href={href} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title="Open the issue">
      {k} ↗
    </a>
  );
}
