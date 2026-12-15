import { statusTargetLabel, useAppConfig } from "../appConfig";
import { useEffect, useState } from "react";
import { openPrCount, type CloseResolution, type Feature } from "../types";

interface Props {
  features: Feature[];
  onConfirm: (resolution: CloseResolution, note?: string) => void;
  onCancel: () => void;
}

/** Close one or many tasks here and on the tracker (Canceled by default, or Done). */
export function CloseDialog({ features, onConfirm, onCancel }: Props) {
  const [resolution, setResolution] = useState<CloseResolution>("canceled");
  const [note, setNote] = useState("");

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onCancel]);

  // What the engine will queue on the tracker for this resolution (config tracker.statusMap).
  const cfg = useAppConfig();
  const target = statusTargetLabel(cfg, resolution === "done" ? "done" : "canceled");
  const single = features.length === 1 ? features[0] : null;
  const linked = features.filter((f) => f.issueUrl);
  const legacy = features.filter((f) => !f.issueUrl);
  const prs = features.reduce((n, f) => n + openPrCount(f), 0);
  const othersAssigned = features.filter((f) => f.stage === "candidate" && f.assignee);

  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div className="modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <h3 className="modal-title">
          {single ? (
            <>
              Close <span className="card-key">{single.key}</span>
            </>
          ) : (
            `Close ${features.length} Tasks`
          )}
        </h3>
        {single && <p className="modal-sub">{single.title}</p>}

        <div className="close-options">
          <label className={`close-opt${resolution === "canceled" ? " is-on" : ""}`}>
            <input type="radio" name="resolution" checked={resolution === "canceled"} onChange={() => setResolution("canceled")} />
            <span>
              <strong>Canceled</strong>
              <span className="faint"> — won't do / stale</span>
            </span>
          </label>
          <label className={`close-opt${resolution === "done" ? " is-on" : ""}`}>
            <input type="radio" name="resolution" checked={resolution === "done"} onChange={() => setResolution("done")} />
            <span>
              <strong>Done</strong>
              <span className="faint"> — already finished</span>
            </span>
          </label>
        </div>

        <textarea
          className="textarea"
          rows={2}
          placeholder="Note (optional) — recorded in the task's history"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />

        <ul className="close-info">
          {single ? (
            <li>{single.issueUrl ? <>Moves {single.key} to <strong>{target}</strong> on the tracker.</> : "Closes locally — no tracker issue."}</li>
          ) : (
            <>
              {linked.length > 0 && (
                <li>
                  Moves {linked.length} issue{linked.length === 1 ? "" : "s"} to <strong>{target}</strong> on the tracker.
                </li>
              )}
              {legacy.length > 0 && <li>{legacy.length} legacy record{legacy.length === 1 ? "" : "s"} close locally only — no tracker issue.</li>}
            </>
          )}
          {prs > 0 && (
            <li className="close-warn">
              ⚠ {prs} PR{prs === 1 ? "" : "s"} stay open — close {prs === 1 ? "it" : "them"} on the code host.
            </li>
          )}
          {othersAssigned.map((f) => (
            <li key={f.key} className="close-warn">
              ⚠ {single ? "" : `${f.key} is `}assigned to {f.assignee} on the tracker.
            </li>
          ))}
        </ul>

        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button
            className={`btn ${resolution === "canceled" ? "btn-danger-solid" : "btn-primary"}`}
            onClick={() => onConfirm(resolution, note.trim() || undefined)}
            autoFocus
          >
            {single ? `Close as ${target}` : `Close ${features.length} as ${target}`}
          </button>
        </div>
      </div>
    </div>
  );
}
