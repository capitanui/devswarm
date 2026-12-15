import { useCallback, useEffect, useRef, useState } from "react";
import { fetchRuns, type RunsPayload } from "./runTypes";

/** Polls /api/runs every 3s while `fast` (Agents tab visible), else every 15s. */
export function useRuns(fast: boolean): RunsPayload & { available: boolean | null; refresh: () => void } {
  const [data, setData] = useState<RunsPayload>({ running: [], recent: [] });
  const [available, setAvailable] = useState<boolean | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fastRef = useRef(fast);
  fastRef.current = fast;

  const poll = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    fetchRuns()
      .then((p) => {
        if (p) {
          setData(p);
          setAvailable(true);
        } else setAvailable(false);
      })
      .catch(() => {
        /* offline — keep last */
      })
      .finally(() => {
        timer.current = setTimeout(poll, fastRef.current ? 3000 : 15000);
      });
  }, []);

  useEffect(() => {
    poll();
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [poll]);
  // Speed up immediately when the tab becomes visible.
  useEffect(() => {
    if (fast) poll();
  }, [fast, poll]);

  return { ...data, available, refresh: poll };
}
