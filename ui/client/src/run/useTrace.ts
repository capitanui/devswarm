/** The run page's connection to the server: a TraceFollower (runStream.ts) on the browser's fetch, EventSource, timers and frame clock. */
import { useEffect, useState } from "react";
import { openEventSource } from "../shell/streams";
import { TraceFollower, tracePageUrl, type FollowerDeps, type FollowerSnapshot, type StreamLike } from "./runStream";
import { emptyTrace } from "./traceModel";
import type { TracePage } from "./traceTypes";

const browserDeps: FollowerDeps = {
  async fetchPage(runId, cursor) {
    const res = await fetch(tracePageUrl(runId, cursor.after, cursor.epoch));
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return (await res.json()) as TracePage;
  },
  openStream(url) {
    let es: EventSource | null = null;
    const s: StreamLike = {
      addEventListener: (type, fn) => es?.addEventListener(type, (e) => fn(e as MessageEvent<string>)),
      close: () => es?.close(),
      onerror: null,
      onopen: null,
    };
    try {
      // The run on screen comes before the lists: it takes a list's place when the page's streams are at their limit (shell/streams.ts).
      es = openEventSource(url, "run");
    } catch {
      // Every place is held by another run's trace: told as an interrupted stream, so the follower tries again.
      window.setTimeout(() => s.onerror?.(new Event("error")), 0);
      return s;
    }
    es.onerror = (e) => s.onerror?.(e);
    es.onopen = (e) => s.onopen?.(e);
    return s;
  },
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (h) => window.clearTimeout(h as number),
  frame: (fn) => {
    // A hidden tab gets no frames: there the events are applied on a timer instead.
    if (typeof document !== "undefined" && document.hidden) window.setTimeout(fn, 250);
    else window.requestAnimationFrame(() => fn());
  },
};

const initial = (runId: string): FollowerSnapshot => ({ state: emptyTrace(runId), connection: "loading" });

/** The trace of a run, followed while the run is live. */
export function useTrace(runId: string): FollowerSnapshot {
  const [snap, setSnap] = useState<FollowerSnapshot>(() => initial(runId));
  useEffect(() => {
    setSnap(initial(runId));
    const follower = new TraceFollower(runId, browserDeps, setSnap);
    follower.start();
    return () => follower.stop();
  }, [runId]);
  return snap.state.runId === runId ? snap : initial(runId);
}
