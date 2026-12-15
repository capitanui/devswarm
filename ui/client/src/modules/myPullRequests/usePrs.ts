import { useCallback, useEffect, useRef, useState } from "react";
import { fetchPrs, openPrsStream, PrsUnavailable, requestPrAction, requestPrSync, setPrAuto } from "./prApi";
import type { ActionKind, PrAction, PrId, PrsPayload } from "./prTypes";
import type { ConnState } from "../../useSwarm";

const POLL_MS = 15000;
const EMPTY: PrsPayload = { snapshot: { prs: [] }, actions: [], notifications: [], autoUpdate: null };

export interface PrsData extends PrsPayload {
  conn: ConnState;
  /** null = unknown yet; false = /api/prs not deployed. */
  available: boolean | null;
  error: string | null;
  refresh: () => void;
  /** POST /api/prs/refresh (full sync, ~1–3 min). */
  sync: () => Promise<void>;
  /** Queue an agent action; resolves with whether a new one was created. */
  act: (prId: PrId, kind: ActionKind, instruction?: string) => Promise<{ created: boolean }>;
  /** Toggle auto update-branch for a PR, or resume it after a pause. */
  setAuto: (prId: PrId, body: { enabled?: boolean; resume?: true }) => Promise<void>;
}

let tmpSeq = 0;

export function usePrs(): PrsData {
  const [data, setData] = useState<PrsPayload>(EMPTY);
  const [conn, setConn] = useState<ConnState>("connecting");
  const [available, setAvailable] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const ingest = useCallback((next: PrsPayload) => {
    setData(next);
    setAvailable(true);
    setError(null);
  }, []);

  const refresh = useCallback(() => {
    fetchPrs()
      .then(ingest)
      .catch((e) => {
        if (e instanceof PrsUnavailable) setAvailable(false);
        else {
          setError((e as Error).message);
          setConn((c) => (c === "live" ? c : "error"));
        }
      });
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
    refresh();
    let dropped = false;
    const dispose = openPrsStream(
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

  const sync = useCallback(async () => {
    setData((d) => ({ ...d, snapshot: { ...d.snapshot, syncRequestedAt: new Date().toISOString() } }));
    try {
      await requestPrSync();
      setTimeout(refresh, 800);
    } catch (e) {
      refresh();
      throw e;
    }
  }, [refresh]);

  const act = useCallback(
    async (prId: PrId, kind: ActionKind, instruction?: string) => {
      // Optimistic: prepend a queued action so the row shows a badge at once.
      const tmp: PrAction = {
        id: `tmp-${++tmpSeq}`,
        prId,
        kind,
        instruction: instruction?.trim() || undefined,
        status: "queued",
        requestedAt: new Date().toISOString(),
      };
      setData((d) => ({ ...d, actions: [tmp, ...d.actions] }));
      try {
        const res = await requestPrAction(prId, kind, tmp.instruction);
        setData((d) => {
          const rest = d.actions.filter((a) => a.id !== tmp.id && a.id !== res.action?.id);
          return { ...d, actions: res.action ? [res.action, ...rest] : rest };
        });
        setTimeout(refresh, 600);
        return { created: Boolean(res.created) };
      } catch (e) {
        setData((d) => ({ ...d, actions: d.actions.filter((a) => a.id !== tmp.id) }));
        refresh();
        throw e;
      }
    },
    [refresh],
  );

  const setAuto = useCallback(
    async (prId: PrId, body: { enabled?: boolean; resume?: true }) => {
      // Optimistic: flip the switch / clear the pause locally.
      setData((d) => {
        if (!d.autoUpdate) return d;
        const cur = d.autoUpdate.status[prId] ?? { eligible: false, reason: "", enabled: true };
        const next = {
          ...cur,
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(body.resume ? { paused: undefined } : {}),
        };
        return { ...d, autoUpdate: { ...d.autoUpdate, status: { ...d.autoUpdate.status, [prId]: next } } };
      });
      try {
        await setPrAuto(prId, body);
        setTimeout(refresh, 600);
      } catch (e) {
        refresh();
        throw e;
      }
    },
    [refresh],
  );

  return { ...data, conn, available, error, refresh, sync, act, setAuto };
}
