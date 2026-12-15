import { useState } from "react";
import { resumeFeature } from "../api";
import type { Feature } from "../types";
import { timeAgo } from "./timeAgo";

/** "in 4m" / "now" for a future ISO time. */
function untilLabel(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso) - Date.now();
  if (!(ms > 0)) return "now";
  const m = Math.ceil(ms / 60_000);
  return m < 60 ? `in ${m}m` : `in ${Math.round(m / 60)}h`;
}

/** Pill for a feature whose analyst/implementer run was interrupted. */
export function RecoveryBadge({ feature }: { feature: Feature }) {
  const r = feature.recovery;
  if (!r || r.status === "exhausted") return null;
  const tries = `${Math.max(r.attempts, 1)}/${r.maxAttempts}`;
  const label =
    r.status === "recovering"
      ? `Recovering ${tries}`
      : r.nextAt
        ? `Interrupted · resumes ${untilLabel(r.nextAt)}`
        : "Interrupted";
  const tip = [
    r.reason && `Why: ${r.reason}`,
    r.interruptedAt && `Interrupted ${timeAgo(r.interruptedAt)}`,
    r.mode && `Last attempt: ${r.mode === "resume" ? "resumed the agent's session" : "fresh run with recovery brief"}`,
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <span className="pill pill-attn" title={tip}>
      {label}
    </span>
  );
}

/** Resume an interrupted step right away (skips the backoff; works with auto-recovery off). */
export function ResumeButton({ feature, disabled, className = "btn btn-ghost btn-warn" }: { feature: Feature; disabled?: boolean; className?: string }) {
  const [busy, setBusy] = useState(false);
  if (feature.recovery?.status !== "interrupted") return null;
  const onClick = async () => {
    setBusy(true);
    try {
      await resumeFeature(feature.key);
    } catch (err) {
      window.alert((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button className={className} disabled={disabled || busy} onClick={onClick} title="Resume the interrupted agent run now">
      Resume Now
    </button>
  );
}
