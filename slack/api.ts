/**
 * Client for the LOCAL UI server of the swarm (address from HOST/PORT or SWARM_API,
 * see engine/server-config.ts). Every request carries the server's bearer
 * token, read from the token file when the request is made. The
 * bot never talks to the code host or the tracker itself — every action goes through the
 * same routes the web UI uses, so all guards (approve blocked by blocker/major
 * findings, stale drafts, single-flight jobs, gate checks) stay server-side.
 */
import type { Feature } from "../engine/state.js";
import type { PrAction, PrNotification, PrSnapshot } from "../engine/prs.js";
import type { ReviewDraft, ReviewSnapshot } from "../engine/reviews.js";

export interface PrsPayload {
  snapshot: PrSnapshot;
  actions: PrAction[];
  notifications: PrNotification[];
}

export interface ReviewsPayload {
  snapshot: ReviewSnapshot;
  drafts: ReviewDraft[];
  running?: { reviews: string[]; posts: string[] };
  syncing?: boolean;
}

export interface RunRow {
  id: string;
  name: string;
  label?: string;
  agentName?: string;
  status: string;
  startedAt: string;
  target?: { type: string; key?: string };
}

export interface UsageSummary {
  total: { runs: number; costUsd: number };
}

/** The server isn't reachable (vs. a 4xx/5xx it answered with). */
export class ServerDownError extends Error {
  constructor(public base: string) {
    super(`the swarm server is not running (${base})`);
  }
}

/** A refusal/validation error from the server, with its reason. */
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The optional views of the server the bot has lists and buttons for. Each is
 * a module that is off unless the installation switched it on; the bot offers
 * nothing of one that the server does not run.
 */
export interface Views {
  /** The team backlog (module `teamPool`): refresh from the tracker. */
  backlog: boolean;
  /** One's open pull requests (module `myPullRequests`). */
  prs: boolean;
  /** Review requests (module `reviewRequests`). */
  reviews: boolean;
}
export const VIEW_MODULES: Record<keyof Views, string> = { backlog: "teamPool", prs: "myPullRequests", reviews: "reviewRequests" };
export const ALL_VIEWS: Views = { backlog: true, prs: true, reviews: true };
export const NO_VIEWS: Views = { backlog: false, prs: false, reviews: false };

export interface SwarmApi {
  base: string;
  /** Which of the optional views the server runs (GET /api/modules). */
  views(): Promise<Views>;
  features(): Promise<Feature[]>;
  feature(key: string): Promise<Feature>;
  prs(): Promise<PrsPayload>;
  reviews(): Promise<ReviewsPayload>;
  runs(): Promise<{ running: RunRow[]; recent: RunRow[] }>;
  usageToday(): Promise<UsageSummary>;
  /** The automation rules in effect and whether automation is paused (GET /api/automation). */
  automation(): Promise<{ paused: boolean; rules: Array<{ id: string; enabled: boolean; badge: string }> }>;
  /** POST — only called in response to an explicit, confirmed user action. */
  post<T = any>(pathname: string, body?: unknown): Promise<T>;
}

/**
 * `token` is called per request, so a token created after the bot started (the
 * server generates it on first start) or rotated later is picked up.
 */
export function swarmApi(base: string, fetchImpl: typeof fetch = fetch, token: () => string | undefined = () => undefined): SwarmApi {
  async function req<T>(method: "GET" | "POST", pathname: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      const headers: Record<string, string> = {};
      const bearer = token();
      if (bearer) headers.Authorization = `Bearer ${bearer}`;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      res = await fetchImpl(`${base}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new ServerDownError(base);
    }
    const json = (await res.json().catch(() => ({}))) as any;
    if (!res.ok || json?.ok === false) {
      throw new ApiError(res.status, String(json?.error ?? json?.detail ?? `HTTP ${res.status}`));
    }
    return json as T;
  }
  /** The answer of a route an optional module serves; `empty` when the module is off (the route answers 404). */
  const optional = async <T>(pathname: string, empty: T): Promise<T> => {
    try {
      return await req<T>("GET", pathname);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return empty;
      throw err;
    }
  };
  return {
    base,
    views: async () => {
      const report = await optional<{ modules?: Array<{ id?: string; enabled?: boolean }> }>("/api/modules", {});
      const runs = (id: string): boolean => (report.modules ?? []).some((m) => m.id === id && m.enabled === true);
      return { backlog: runs(VIEW_MODULES.backlog), prs: runs(VIEW_MODULES.prs), reviews: runs(VIEW_MODULES.reviews) };
    },
    features: () => req("GET", "/api/features"),
    feature: (key) => req("GET", `/api/features/${encodeURIComponent(key)}`),
    // The pull-request list and the review requests are optional modules of the server: without them there is nothing to show.
    prs: () => optional<PrsPayload>("/api/prs", { snapshot: { prs: [] } as unknown as PrSnapshot, actions: [], notifications: [] }),
    reviews: () => optional<ReviewsPayload>("/api/reviews", { snapshot: { prs: [] } as unknown as ReviewSnapshot, drafts: [] }),
    runs: () => req("GET", "/api/runs?limit=50"),
    usageToday: () => req("GET", "/api/runs/usage?days=1"),
    automation: async () => {
      const a = await req<{ paused?: boolean; rules?: Array<{ id: string; enabled: boolean; badge: string }> }>("GET", "/api/automation");
      return { paused: a.paused === true, rules: a.rules ?? [] };
    },
    post: (pathname, body) => req("POST", pathname, body ?? {}),
  };
}

/** "/api/reviews/<owner>/<repo>/<number>" for a PR id "owner/repo#n". */
export function reviewPath(prId: string): string {
  const m = /^([^/]+)\/([^#]+)#(\d+)$/.exec(prId);
  if (!m) throw new ApiError(400, `bad PR id: ${prId}`);
  return `/api/reviews/${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}/${m[3]}`;
}

export function describeError(err: unknown): string {
  if (err instanceof ServerDownError) return `The swarm server is not running (${err.base}). Start it with \`npm run ui:server\`.`;
  if (err instanceof ApiError && err.status === 401) return "The swarm server refused the bot's API token. Check that the bot and the server use the same data dir (SWARM_DATA_DIR), or set SWARM_API_TOKEN.";
  if (err instanceof ApiError) return err.message;
  return String((err as any)?.message ?? err);
}
