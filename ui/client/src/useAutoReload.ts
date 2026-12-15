import { useEffect, useRef, useState } from "react";
import { fetchVersion } from "./api";

/** Fired on window when the tab comes back (visible again, or after a long sleep): data hooks refresh on it. */
export const RESUME_EVENT = "swarm:resume";

/** A gap this long between ticks means the tab or the laptop was asleep. */
const SLEEP_GAP_MS = 60_000;
/** Consecutive failed version checks before the UI says it's offline. */
const OFFLINE_AFTER = 2;

/**
 * Polls the server's build version and reloads the page when it changes, so a
 * rebuilt UI appears automatically — no manual hard-refresh. Data already
 * live-updates via SSE/polling (useSwarm); this only handles new code bundles.
 *
 * Also the UI's heartbeat: returns `offline` when the server stops answering,
 * so the app can warn that clicks aren't reaching it, and fires RESUME_EVENT
 * when the tab wakes up (SSE streams can die silently across a sleep).
 */
export function useAutoReload(intervalMs = 10000): { offline: boolean } {
  const known = useRef<string | null>(null);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let lastTick = Date.now();
    const tick = async () => {
      const slept = Date.now() - lastTick > SLEEP_GAP_MS;
      lastTick = Date.now();
      try {
        const v = await fetchVersion();
        if (!alive) return;
        if (failures >= OFFLINE_AFTER || slept) window.dispatchEvent(new Event(RESUME_EVENT));
        failures = 0;
        setOffline(false);
        if (known.current === null) {
          known.current = v;
        } else if (v !== known.current) {
          // New build deployed — pick it up.
          window.location.reload();
          return;
        }
      } catch {
        failures += 1;
        if (alive && failures >= OFFLINE_AFTER) setOffline(true);
      }
      if (alive) timer = setTimeout(tick, intervalMs);
    };
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (timer) clearTimeout(timer);
      // Treat coming back to the tab as a resume: re-check now and refresh data.
      lastTick = 0;
      void tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    tick();
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisible);
      if (timer) clearTimeout(timer);
    };
  }, [intervalMs]);
  return { offline };
}
