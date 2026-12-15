import { useState } from "react";
import { useAppConfig } from "../appConfig";
import type { Gate } from "../types";
import { stageText } from "../work/workflow";

interface Props {
  gate: Gate;
  disabled: boolean;
  onApprove: (gateId: string, note?: string) => void;
  onReject: (gateId: string, note?: string) => void;
}

export function GateItem({ gate, disabled, onApprove, onReject }: Props) {
  const [note, setNote] = useState(gate.note ?? "");
  const pending = gate.status === "pending";
  const { lifecycle } = useAppConfig();

  return (
    <div className={`gate gate-${gate.status}`}>
      <div className="gate-head">
        <span className="gate-title">Approval to enter “{stageText(lifecycle, gate.stage)}”</span>
        <span className={`badge badge-${gate.status === "approved" ? "done" : gate.status === "rejected" ? "bad" : "warn"}`}>
          {gate.status}
        </span>
      </div>

      {pending ? (
        <>
          <input
            className="input"
            placeholder="Optional note…"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <div className="gate-actions">
            <button
              className="btn btn-primary"
              disabled={disabled}
              onClick={() => onApprove(gate.id, note.trim() || undefined)}
            >
              Approve
            </button>
            <button
              className="btn btn-danger-solid"
              disabled={disabled}
              onClick={() => onReject(gate.id, note.trim() || undefined)}
            >
              Reject
            </button>
          </div>
        </>
      ) : (
        gate.note && <p className="gate-note">“{gate.note}”</p>
      )}
    </div>
  );
}
