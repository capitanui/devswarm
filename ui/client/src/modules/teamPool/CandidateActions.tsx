import type { WorkItemActionsProps } from "../../moduleApi";

/**
 * What can be done to a backlog issue in its drawer: claim it into the
 * lifecycle, or hide it from the list. Shown for a candidate only; the
 * intents are the module's own (engine/team-pool.ts).
 */
export function CandidateActions({ feature: f, busy, intent }: WorkItemActionsProps) {
  if (f.stage !== "candidate") return null;
  return (
    <>
      <button
        className="btn btn-primary"
        disabled={busy}
        onClick={() => {
          const other = f.assignee ? `${f.key} is assigned to ${f.assignee} on the tracker. Claim anyway?` : null;
          if (!other || window.confirm(other)) intent({ kind: "claim", key: f.key });
        }}
      >
        Claim
      </button>
      {!f.dismissed && (
        <button className="btn btn-ghost" disabled={busy} onClick={() => intent({ kind: "dismiss", key: f.key })}>
          Dismiss
        </button>
      )}
    </>
  );
}
