import { BASE } from "../../api";
import type { ActionKind, PrActionResponse, PrId, PrRunLog, PrsPayload } from "./prTypes";
import { openEventSource } from "../../shell/streams";

/** Thrown when /api/prs isn't deployed (404 / non-JSON) so the tab can show a friendly state. */
export class PrsUnavailable extends Error {
  constructor() {
    super("The pull-request list is not available");
  }
}

async function json<T>(res: Response): Promise<T> {
  if (res.status === 404) throw new PrsUnavailable();
  const ct = res.headers.get("content-type") ?? "";
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}${body ? `: ${body}` : ""}`);
  }
  if (!ct.includes("json")) throw new PrsUnavailable();
  return res.json() as Promise<T>;
}

function normalize(p: Partial<PrsPayload> | null | undefined): PrsPayload {
  const snap = p?.snapshot && typeof p.snapshot === "object" ? p.snapshot : { prs: [] };
  return {
    snapshot: { ...snap, prs: Array.isArray(snap.prs) ? snap.prs : [] },
    actions: Array.isArray(p?.actions) ? p!.actions : [],
    notifications: Array.isArray(p?.notifications) ? p!.notifications : [],
    autoUpdate:
      p?.autoUpdate && typeof p.autoUpdate === "object"
        ? { enabled: Boolean(p.autoUpdate.enabled), status: p.autoUpdate.status ?? {} }
        : null,
  };
}

export async function fetchPrs(): Promise<PrsPayload> {
  return normalize(await json<PrsPayload>(await fetch(`${BASE}/api/prs`)));
}

export async function requestPrSync(): Promise<{ ok: boolean; launched: boolean }> {
  return json(await fetch(`${BASE}/api/prs/refresh`, { method: "POST" }));
}

export async function requestPrAction(prId: PrId, kind: ActionKind, instruction?: string): Promise<PrActionResponse> {
  const res = await fetch(`${BASE}/api/prs/actions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prId, kind, ...(instruction ? { instruction } : {}) }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}) as Record<string, unknown>);
    const why = (body as { error?: string })?.error;
    throw new Error(
      res.status === 409 ? why ?? "PR is closed" : res.status === 404 ? `Unknown PR (or the pull-request list is switched off)${why ? `: ${why}` : ""}` : `${res.status}${why ? ` ${why}` : ""}`,
    );
  }
  return res.json() as Promise<PrActionResponse>;
}

export async function fetchPrRunLog(actionId: string): Promise<PrRunLog> {
  return json<PrRunLog>(await fetch(`${BASE}/api/prs/actions/${encodeURIComponent(actionId)}/runlog`));
}

/** SSE /api/prs/stream — named `update` events with the full {snapshot, actions}. */
export function openPrsStream(onData: (p: PrsPayload) => void, onOpen: () => void, onError: () => void): () => void {
  let es: EventSource | null = null;
  try {
    es = openEventSource(`${BASE}/api/prs/stream`);
  } catch {
    onError();
    return () => {};
  }
  const handle = (raw: string) => {
    try {
      const p = JSON.parse(raw);
      if (p && typeof p === "object") onData(normalize(p));
    } catch {
      /* ignore malformed frames */
    }
  };
  es.onopen = () => onOpen();
  es.addEventListener("update", (ev) => handle((ev as MessageEvent).data));
  es.onmessage = (ev) => handle(ev.data);
  es.onerror = () => {
    es?.close();
    onError();
  };
  return () => es?.close();
}

/** Per-PR auto update-branch switch / resume after a pause. */
export async function setPrAuto(
  prId: PrId,
  body: { enabled?: boolean; resume?: true },
): Promise<{ ok: boolean; enabled: boolean; paused: string | null }> {
  const res = await fetch(`${BASE}/api/prs/auto`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prId, ...body }),
  });
  if (!res.ok) {
    const b = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(`${res.status}${b.error ? ` ${b.error}` : ""}`);
  }
  return res.json();
}
