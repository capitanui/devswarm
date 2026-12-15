import type { Feature, FeatureDiff, Intent, RunLog, Stage } from "./types";
import { openEventSource } from "./shell/streams";

/**
 * Base URL for the UI server. In production the client is served from the same
 * origin so the empty base resolves to relative paths. In dev, Vite's proxy
 * (see vite.config.ts) forwards /api and /health to the UI server (HOST/PORT), so we keep
 * the base empty there too — EventSource then stays same-origin.
 */
export const BASE = "";

export async function asJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}${body ? `: ${body}` : ""}`);
  }
  return res.json() as Promise<T>;
}

export async function fetchFeatures(): Promise<Feature[]> {
  return asJson<Feature[]>(await fetch(`${BASE}/api/features`));
}

export async function fetchFeature(key: string): Promise<Feature> {
  return asJson<Feature>(await fetch(`${BASE}/api/features/${encodeURIComponent(key)}`));
}

export async function fetchRunLog(key: string): Promise<RunLog> {
  return asJson<RunLog>(await fetch(`${BASE}/api/features/${encodeURIComponent(key)}/runlog`));
}

export async function fetchDiff(key: string): Promise<FeatureDiff> {
  return asJson<FeatureDiff>(await fetch(`${BASE}/api/features/${encodeURIComponent(key)}/diff`));
}

/** Resume a feature's interrupted analyst/implementer step now (skips the backoff). */
export async function resumeFeature(key: string): Promise<void> {
  const res = await fetch(`${BASE}/api/features/${encodeURIComponent(key)}/recover`, { method: "POST" });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error ?? `Resume failed: ${res.status}`);
  }
}

/** Start an on-demand test round on a feature whose PR is open (stays in in_review unless it fails). */
export async function runTests(key: string): Promise<void> {
  const res = await fetch(`${BASE}/api/features/${encodeURIComponent(key)}/test`, { method: "POST" });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error ?? `Run Tests failed: ${res.status}`);
  }
}

export async function fetchVersion(): Promise<string> {
  const { version } = await asJson<{ version: string }>(await fetch(`${BASE}/api/version`));
  return version;
}

export async function sendIntent(intent: Intent): Promise<void> {
  const res = await fetch(`${BASE}/api/intents`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(intent),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Intent failed: ${res.status}${body ? ` ${body}` : ""}`);
  }
}

/**
 * Subscribe to the server's SSE stream. The server emits "update" events whose
 * data is the full Feature[] array (legacy "features" and unnamed "message"
 * frames are also handled). On any error we report through onError so the caller
 * can fall back to polling.
 *
 * Returns a disposer that closes the stream.
 */
export function openStream(
  onFeatures: (features: Feature[]) => void,
  onOpen: () => void,
  onError: () => void,
): () => void {
  let es: EventSource | null = null;
  try {
    es = openEventSource(`${BASE}/api/stream`, "work");
  } catch {
    onError();
    return () => {};
  }

  const handle = (raw: string) => {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) onFeatures(parsed as Feature[]);
      else if (parsed && Array.isArray(parsed.features)) onFeatures(parsed.features);
    } catch {
      /* ignore malformed frames */
    }
  };

  es.onopen = () => onOpen();
  // The server emits named "update" events (see ui/server /api/stream); older
  // frames used "features". Listen for both, plus unnamed "message" frames.
  es.addEventListener("update", (ev) => handle((ev as MessageEvent).data));
  es.addEventListener("features", (ev) => handle((ev as MessageEvent).data));
  es.onmessage = (ev) => handle(ev.data);
  es.onerror = () => onError();

  return () => {
    es?.close();
  };
}

// ---------------------------------------------------------------------------
// Repository registry (config.repos)
// ---------------------------------------------------------------------------

export interface RepoInfo {
  name: string;
  githubRepo?: string;
  path?: string;
  description?: string;
  pathExists: boolean;
  isGit: boolean;
  /** Current checkout branch. */
  branch?: string;
  defaultBranch?: string;
  /** Unfinished features touching this repo. */
  activeFeatures: { key: string; stage: Stage }[];
  finishedFeatures: number;
}

export interface NewRepo {
  path?: string;
  name?: string;
  githubRepo?: string;
  description?: string;
}

/** Throw the server's `error` message on a 4xx instead of the raw body. */
async function okOrError(res: Response): Promise<void> {
  if (res.ok) return;
  const body = await res.json().catch(() => ({}));
  throw new Error(body.error ?? `${res.status} ${res.statusText}`);
}

export interface NewTask {
  title: string;
  description: string;
  taskKind: "regression" | "bug" | "task" | "improvement";
  related?: string[];
  repos?: string[];
  priority?: number;
  startNow?: boolean;
}

/** Create a local task (not on the tracker yet). Resolves with its LOCAL-<n> key. */
export async function createTask(task: NewTask): Promise<{ key: string; analyzing: boolean; agentName?: string }> {
  const res = await fetch(`${BASE}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(task),
  });
  await okOrError(res);
  return res.json();
}

export async function fetchRepos(): Promise<RepoInfo[]> {
  return asJson<RepoInfo[]>(await fetch(`${BASE}/api/repos`));
}

export async function addRepo(repo: NewRepo): Promise<void> {
  await okOrError(
    await fetch(`${BASE}/api/repos`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(repo),
    }),
  );
}

export async function removeRepo(name: string, force = false): Promise<void> {
  await okOrError(await fetch(`${BASE}/api/repos/${encodeURIComponent(name)}${force ? "?force=true" : ""}`, { method: "DELETE" }));
}
