/**
 * The workflow as a picture, read-only: the lifecycle stages in order, the
 * agent that works each, the points where it waits for the person, and
 * where a "no" sends the work back. Drawn from a lifecycle the server
 * describes — the saved one, or the one an unsaved edit would make (POST
 * /api/workflow/check), so it previews an edit before it is saved.
 *
 * It is an ordered list (that is what a screen reader reads); the arrows
 * and the boxes are its styling.
 */
import type { StageMark } from "./automationModel";
import type { DiagramNode } from "./workflowModel";

export { diagramNodes, type DiagramNode } from "./workflowModel";

const Arrow = (
  <svg className="wf-arrow" viewBox="0 0 24 12" width="24" height="12" aria-hidden="true" focusable="false">
    <path d="M1 6h19M15 1.5 20.5 6 15 10.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/**
 * `marks` puts automation on the picture: on each stage an agent works, how
 * that agent is started; on each stage that waits for the person, whether a
 * person or a policy decides (the policy in words). A mark with a rule is a
 * button that opens it (`onOpen`).
 */
export function WorkflowDiagram({ nodes, marks, onOpen }: { nodes: DiagramNode[]; marks?: Record<string, StageMark | undefined>; onOpen?: (ruleId: string) => void }) {
  if (nodes.length === 0) return <p className="st-hint">The workflow has no stage to draw yet.</p>;
  return (
    <ol className="wf" aria-label="The workflow, in order">
      {nodes.map((n, i) => (
        <li key={`${n.id}:${i}`} className={`wf-node wf-${n.kind}${n.skipped ? " is-skipped" : ""}`}>
          {i > 0 && Arrow}
          <div className="wf-box">
            <span className="wf-label">{n.label}</span>
            <span className="wf-detail">{n.detail}</span>
            {n.next && <span className="wf-back">{n.next}</span>}
            {n.back && <span className="wf-back">{n.back}</span>}
            {marks?.[n.id] && <Mark mark={marks[n.id] as StageMark} label={n.label} onOpen={onOpen} />}
          </div>
        </li>
      ))}
    </ol>
  );
}

function Mark({ mark, label, onOpen }: { mark: StageMark; label: string; onOpen?: (ruleId: string) => void }) {
  const badge = <span className={`au-badge${mark.automatic ? " is-auto" : ""}`}>{mark.badge}</span>;
  const words = mark.automatic && mark.badge.startsWith("policy") ? <span className="wf-policy">{mark.words}</span> : null;
  if (!mark.ruleId || !onOpen)
    return (
      <span className="wf-mark" title={mark.words}>
        {badge}
        {words}
      </span>
    );
  return (
    <button type="button" className="wf-mark wf-mark-btn" title={mark.words} aria-label={`${label}: ${mark.words}. Edit.`} data-rule={mark.ruleId} onClick={() => onOpen(mark.ruleId)}>
      {badge}
      {words}
    </button>
  );
}
