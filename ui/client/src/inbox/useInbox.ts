/** The inbox from the server: read when the screen opens, when the work items change, and every so often. */
import { useCallback, useEffect, useRef, useState } from "react";
import { EMPTY_INBOX, countInbox, type InboxPayload } from "./inboxModel";

const POLL_MS = 20_000;

export async function fetchInbox(): Promise<InboxPayload | null> {
  const res = await fetch("/api/inbox");
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const p = (await res.json()) as Partial<InboxPayload>;
  const items = Array.isArray(p.items) ? p.items : [];
  return { items, counts: p.counts ?? countInbox(items), ...(p.automation ? { automation: p.automation } : {}) };
}

/** `signal` changes whenever the work items did (their latest update time): the inbox is read again then. */
export function useInbox(signal: string): InboxPayload & { loaded: boolean; error: string | null; refresh: () => void } {
  const [data, setData] = useState<InboxPayload>(EMPTY_INBOX);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const load = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    fetchInbox()
      .then((p) => {
        if (!alive.current) return;
        if (p) setData(p);
        setError(null);
        setLoaded(true);
      })
      .catch((e) => alive.current && setError((e as Error).message))
      .finally(() => {
        if (alive.current) timer.current = setTimeout(load, POLL_MS);
      });
  }, []);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  useEffect(() => {
    load();
  }, [load, signal]);
  return { ...data, loaded, error, refresh: load };
}
