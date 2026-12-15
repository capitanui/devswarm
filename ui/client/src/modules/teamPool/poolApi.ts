/** The team backlog's jobs on the server (ui/server/pool.ts): discovery refresh, the read-only pull-request check, add by key. */
import { BASE, asJson } from "../../api";


export interface PoolJobResult {
  ok: boolean;
  launched: boolean;
  alreadyRunning: boolean;
  /** Set when the job was neither started nor already running: why not (a capability no connector provides, …). */
  reason?: string;
}

/** What to tell the person about a job they asked for. */
export function jobToast(r: PoolJobResult, started: string, running: string, what: string): { text: string; kind: "ok" | "err" } {
  if (r.launched) return { text: started, kind: "ok" };
  if (r.alreadyRunning) return { text: running, kind: "ok" };
  return { text: `${what} was not started: ${r.reason ?? "the run could not be started"}`, kind: "err" };
}

export interface PoolStatus {
  refreshing: boolean;
  checkingPrs: boolean;
  /** Keys currently being fetched by "Add by ID". */
  fetching?: string[];
}

export interface PoolFetchResult extends PoolJobResult {
  key: string;
  /** Set when the issue is already on the board — nothing was launched. */
  exists?: { stage: string; dismissed: boolean };
}

export async function refreshPool(): Promise<PoolJobResult> {
  return asJson<PoolJobResult>(await fetch(`${BASE}/api/pool/refresh`, { method: "POST" }));
}

export async function checkPoolPrs(): Promise<PoolJobResult> {
  return asJson<PoolJobResult>(await fetch(`${BASE}/api/pool/check-prs`, { method: "POST" }));
}

/** Fetch one tracker issue (any team) by key into the pool as a claimable candidate. */
export async function addPoolIssue(key: string): Promise<PoolFetchResult> {
  const res = await fetch(`${BASE}/api/pool/fetch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
  });
  if (res.status === 400) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? "invalid key");
  }
  return asJson<PoolFetchResult>(res);
}

export async function fetchPoolStatus(): Promise<PoolStatus> {
  return asJson<PoolStatus>(await fetch(`${BASE}/api/pool/status`));
}
