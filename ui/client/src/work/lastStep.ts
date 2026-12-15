/**
 * What a run is doing right now, in one line: its latest tool call, or the
 * beginning of the model's latest text. The server works the line out from
 * the end of the run's trace (GET /api/runs/:id/trace/last-step), so a card
 * costs one small answer per poll however long the run is. One poller per
 * run, however many places show it (a board card and an activity lane share
 * it).
 */
import { useEffect, useState } from "react";
import { traceLastStepUrl } from "../run/runStream";

interface Watch {
  line?: string;
  listeners: Set<(line: string | undefined) => void>;
  timer: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
}

const POLL_MS = 4000;
const watches = new Map<string, Watch>();

async function poll(runId: string, w: Watch): Promise<void> {
  try {
    const res = await fetch(traceLastStepUrl(runId));
    if (res.ok) {
      const at = (await res.json()) as { line?: string; final?: boolean };
      if (at.line && at.line !== w.line) {
        w.line = at.line;
        for (const fn of w.listeners) fn(at.line);
      }
      if (at.final) w.stopped = true;
    } else if (res.status === 404) w.stopped = true;
  } catch {
    /* offline: the last line stays */
  }
  if (!w.stopped && w.listeners.size) w.timer = setTimeout(() => void poll(runId, w), POLL_MS);
}

/** The line of what the run is doing now; undefined until its trace has a step. Pass null to watch nothing. */
export function useLastStep(runId: string | null | undefined): string | undefined {
  const [line, setLine] = useState<string | undefined>(() => (runId ? watches.get(runId)?.line : undefined));
  useEffect(() => {
    if (!runId) {
      setLine(undefined);
      return;
    }
    let w = watches.get(runId);
    if (!w) {
      w = { listeners: new Set(), timer: null, stopped: false };
      watches.set(runId, w);
    }
    const watch = w;
    setLine(watch.line);
    watch.listeners.add(setLine);
    if (watch.listeners.size === 1 && !watch.stopped) void poll(runId, watch);
    return () => {
      watch.listeners.delete(setLine);
      if (watch.listeners.size === 0) {
        if (watch.timer) clearTimeout(watch.timer);
        watch.timer = null;
        // A finished run's line is kept (it will not change); a live one is read again when it is next shown.
        if (!watch.stopped) watches.delete(runId);
      }
    };
  }, [runId]);
  return line;
}
