import "./greeting.css";
import { useCallback, useEffect, useState } from "react";
import { BASE } from "../../../ui/client/src/api";
import type { ModuleTabProps } from "../../../ui/client/src/moduleApi";

interface GreetingPayload {
  greeting: string;
  name: string;
  note: { text: string; by: string; at: string } | null;
  running: boolean;
}

/**
 * The Greeting tab. A tab component stays mounted while its module is on (so
 * its navigation badge is live on every tab) and draws nothing unless it is
 * the one on screen (`active`).
 */
export default function GreetingTab({ active, host, setNav, refreshSignal }: ModuleTabProps) {
  const [data, setData] = useState<GreetingPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    fetch(`${BASE}/api/greeting`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`the server answered ${res.status}`);
        setData((await res.json()) as GreetingPayload);
        setError(null);
      })
      .catch((e) => setError((e as Error).message));
  }, []);

  // Fresh data on mount, when the user presses Refresh, and every few seconds while the agent runs.
  const running = data?.running === true;
  useEffect(() => {
    load();
    if (!running) return;
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [load, refreshSignal, running]);

  // The dot next to the tab's name in the navigation.
  useEffect(() => {
    setNav({ dot: running ? { kind: "running", title: "The greeter is writing" } : undefined });
  }, [running, setNav]);

  const ask = useCallback(() => {
    fetch(`${BASE}/api/greeting/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
      .then(async (res) => {
        const body = (await res.json()) as { launched?: boolean; alreadyRunning?: boolean };
        if (body.launched) host.toast("The greeter is writing", "ok");
        else host.toast(body.alreadyRunning ? "The greeter is already writing" : "The greeter was not started — the server log says why", "err");
        load();
      })
      .catch((e) => host.toast((e as Error).message, "err"));
  }, [host, load]);

  if (!active) return null;
  return (
    <div className="view-scroll">
      {error && <div className="banner banner-error">{error}</div>}
      <div className="hw-greeting">
        <p className="hw-greeting-text">{data?.greeting ?? "…"}</p>
        {data?.note ? (
          <p className="hw-greeting-note">
            {data.note.text} <span className="hw-greeting-by">— {data.note.by}</span>
          </p>
        ) : (
          <p className="hw-greeting-note">No line from the greeter yet.</p>
        )}
        <button className="btn" onClick={ask} disabled={running}>
          {running ? "Writing…" : "Ask the greeter"}
        </button>
      </div>
    </div>
  );
}
