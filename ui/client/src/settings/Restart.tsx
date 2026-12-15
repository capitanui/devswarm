import { useEffect, useRef, useState } from "react";
import { BASE } from "../api";
import { Dialog } from "./bits";

/**
 * Restart the swarm from the control panel (ui/server/restart.ts).
 *
 * The button asks first, then asks the server, which asks the start script to
 * stop the server, this control panel and the module processes and start them
 * again. Meanwhile the page waits for a server that is not the one it asked —
 * a different boot id — and then loads itself again, at the control panel's
 * new port if that changed.
 *
 * The button shows without asking the server anything first: a server the
 * start script did not start refuses the restart and says why, in the dialog.
 * Where the caller knows (Settings → Server), it passes `restartable` and the
 * reason is shown instead of the button.
 */

interface Boot {
  bootId: string;
}

/** How long to wait for the swarm to come back before saying so. */
const GIVE_UP_MS = 120_000;

async function readBoot(): Promise<Boot | null> {
  try {
    const res = await fetch(`${BASE}/api/server/boot`, { cache: "no-store" });
    return res.ok ? ((await res.json()) as Boot) : null;
  } catch {
    return null;
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Whether the control panel answers at `origin` (another port: the answer is opaque, but it is one). */
async function answers(origin: string): Promise<boolean> {
  try {
    await fetch(`${origin}/`, { mode: "no-cors", cache: "no-store" });
    return true;
  } catch {
    return false;
  }
}

type Phase = { kind: "idle" } | { kind: "confirm"; error?: string } | { kind: "asking" } | { kind: "waiting"; since: number; note: string } | { kind: "late" };

export const NOT_RESTARTABLE =
  "This swarm was not started by the start script (npm start / scripts/start.sh), so nothing would start it again from here. Stop it and start it the way you started it.";

export function RestartButton({ label = "Restart the Swarm", primary, restartable }: { label?: string; primary?: boolean; restartable?: boolean }) {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Known not to be started by the start script: nothing would start the swarm again, so no button — why instead.
  if (restartable === false) return <p className="st-hint">{NOT_RESTARTABLE}</p>;

  const restart = async () => {
    setPhase({ kind: "asking" });
    let answer: { ok?: boolean; error?: string; bootId?: string; clientPort?: number };
    try {
      const res = await fetch(`${BASE}/api/server/restart`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      answer = await res.json().catch(() => ({ error: `request failed (${res.status})` }));
      if (!res.ok) throw new Error(answer.error ?? `request failed (${res.status})`);
    } catch (e) {
      setPhase({ kind: "confirm", error: (e as Error).message });
      return;
    }
    const since = Date.now();
    const here = window.location;
    const movesTo = answer.clientPort && String(answer.clientPort) !== (here.port || (here.protocol === "https:" ? "443" : "80")) ? `${here.protocol}//${here.hostname}:${answer.clientPort}` : null;
    setPhase({ kind: "waiting", since, note: movesTo ? `The control panel comes back on ${movesTo}; this page goes there by itself.` : "This page loads again by itself when the swarm is back." });
    // Give the start script a moment to see the request (it looks every 2 seconds) before asking who answers.
    await pause(2500);
    while (alive.current && Date.now() - since < GIVE_UP_MS) {
      if (movesTo) {
        if (await answers(movesTo)) {
          window.location.href = `${movesTo}${here.pathname}${here.search}${here.hash}`;
          return;
        }
      } else {
        const now = await readBoot();
        if (now && now.bootId !== answer.bootId) {
          window.location.reload();
          return;
        }
      }
      await pause(1000);
    }
    if (alive.current) setPhase({ kind: "late" });
  };

  const close = () => setPhase({ kind: "idle" });
  return (
    <>
      <button type="button" className={`btn ${primary ? "btn-primary" : "btn-ghost"} st-restart-btn`} onClick={() => setPhase({ kind: "confirm" })}>
        {label}
      </button>
      {(phase.kind === "confirm" || phase.kind === "asking") && (
        <Dialog
          title="Restart the swarm?"
          onClose={phase.kind === "asking" ? () => undefined : close}
          actions={
            <>
              <button type="button" className="btn btn-ghost" onClick={close} disabled={phase.kind === "asking"}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={() => void restart()} disabled={phase.kind === "asking"}>
                {phase.kind === "asking" ? "Checking…" : "Restart"}
              </button>
            </>
          }
        >
          <p>
            The server, this control panel and the module processes stop and start again, with what is saved now — ports, modules and packs included. It takes about half a minute; this page waits and loads
            again by itself.
          </p>
          <p className="st-hint">Agent runs keep running and are picked up by the new server. Changes on this page that are not saved are lost.</p>
          {phase.kind === "confirm" && phase.error && (
            <div className="banner banner-error st-notice" role="alert">
              <strong>Not restarted.</strong>
              <pre className="st-restart-error">{phase.error}</pre>
            </div>
          )}
        </Dialog>
      )}
      {(phase.kind === "waiting" || phase.kind === "late") && (
        <Dialog
          title={phase.kind === "late" ? "The swarm is not back yet" : "Restarting the swarm…"}
          onClose={() => undefined}
          actions={
            phase.kind === "late" ? (
              <>
                <button type="button" className="btn btn-ghost" onClick={close}>
                  Close
                </button>
                <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
                  Load the Page Again
                </button>
              </>
            ) : null
          }
        >
          {phase.kind === "waiting" ? (
            <p role="status">
              <span className="spinner" /> Waiting for the swarm to come back. {phase.note}
            </p>
          ) : (
            <p role="alert">It has not answered for two minutes. Look at the terminal that runs <code>npm start</code>: it says what stopped it.</p>
          )}
        </Dialog>
      )}
    </>
  );
}
