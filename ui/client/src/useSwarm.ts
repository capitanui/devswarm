import { useCallback, useEffect, useRef, useState } from "react";
import { fetchFeatures, openStream } from "./api";
import type { Feature } from "./types";

export type ConnState = "connecting" | "live" | "polling" | "error";

interface SwarmData {
  features: Feature[];
  conn: ConnState;
  lastUpdated: number | null;
  refresh: () => void;
  /** Optimistically patch a feature in-place between server pushes. */
  patchLocal: (key: string, fn: (f: Feature) => Feature) => void;
  /** Optimistically drop a feature from the board between server pushes. */
  removeLocal: (key: string) => void;
}

const POLL_MS = 5000;

export function useSwarm(): SwarmData {
  const [features, setFeatures] = useState<Feature[]>([]);
  const [conn, setConn] = useState<ConnState>("connecting");
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const ingest = useCallback((next: Feature[]) => {
    setFeatures(next);
    setLastUpdated(Date.now());
  }, []);

  const refresh = useCallback(() => {
    fetchFeatures()
      .then(ingest)
      .catch(() => setConn((c) => (c === "live" ? c : "error")));
  }, [ingest]);

  const startPolling = useCallback(() => {
    if (pollTimer.current) return;
    setConn("polling");
    refresh();
    pollTimer.current = setInterval(refresh, POLL_MS);
  }, [refresh]);

  const stopPolling = useCallback(() => {
    if (pollTimer.current) {
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
  }, []);

  useEffect(() => {
    // Always load an initial snapshot so the board isn't blank while the
    // stream warms up.
    refresh();

    let dropped = false;
    const dispose = openStream(
      (next) => {
        stopPolling();
        setConn("live");
        ingest(next);
      },
      () => {
        stopPolling();
        setConn("live");
      },
      () => {
        // SSE failed/closed — fall back to polling.
        if (!dropped) {
          dropped = true;
          startPolling();
        }
      },
    );

    return () => {
      dispose();
      stopPolling();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const patchLocal = useCallback((key: string, fn: (f: Feature) => Feature) => {
    setFeatures((prev) => prev.map((f) => (f.key === key ? fn(f) : f)));
  }, []);

  const removeLocal = useCallback((key: string) => {
    setFeatures((prev) => prev.filter((f) => f.key !== key));
  }, []);

  return { features, conn, lastUpdated, refresh, patchLocal, removeLocal };
}
