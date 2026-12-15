/**
 * Where the UI server listens and how callers authenticate to it.
 *
 * Shared by the UI server, the Vite dev proxy and the Slack bot so the address
 * and the token file are defined once. Node built-ins only, no imports from the
 * rest of the engine (the Vite config loads this file).
 *
 * Every function takes the environment to read. Callers pass
 * `serverEnv()` from engine/config.ts, which fills HOST and PORT from the
 * swarm config (`server.host`, `server.port`) where the real environment does
 * not set them — so the order is environment, config, built-in default.
 *   HOST       interface to bind, default 127.0.0.1
 *   PORT       port to bind, default 7717
 *   SWARM_API  full base URL for clients, overrides HOST/PORT on the client side
 *   SWARM_CLIENT_PORT  port of the Vite dev client, else config `server.clientPort`, default 5173
 *                      (SWARM_CLIENT_URL overrides the whole origin)
 *   SWARM_FROM_CONFIG  set by scripts/start.sh: the names above it took from the config
 *                      (see `setByEnvironment`)
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 7717;

/** File name inside the data dir (`.swarm/`, gitignored) that holds the bearer token. */
export const TOKEN_FILE_NAME = "server-token";

type Env = Record<string, string | undefined>;

export function serverHost(env: Env = process.env): string {
  return env.HOST?.trim() || DEFAULT_HOST;
}

export function serverPort(env: Env = process.env): number {
  const raw = env.PORT?.trim();
  if (!raw) return DEFAULT_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`PORT must be an integer between 1 and 65535 (got '${raw}')`);
  return n;
}

const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]", ""]);

/** `host:port` as it appears in a URL or Host header (brackets for IPv6). */
function hostPort(host: string, port: number): string {
  const bare = host.replace(/^\[|\]$/g, "");
  return `${bare.includes(":") ? `[${bare}]` : bare}:${port}`;
}

/**
 * Base URL a client on this machine uses to reach the server. A wildcard bind
 * address is reached over loopback. Uses 127.0.0.1 rather than `localhost`,
 * which can resolve to ::1 where the server is not listening.
 */
export function serverUrl(env: Env = process.env): string {
  const explicit = env.SWARM_API?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const host = serverHost(env);
  return `http://${hostPort(WILDCARD_HOSTS.has(host) ? DEFAULT_HOST : host, serverPort(env))}`;
}

/**
 * Host header values the server answers to. Anything else is refused, which
 * stops DNS-rebinding pages from reaching the API under another name.
 * SWARM_ALLOWED_HOSTS (comma-separated `host:port`) adds names for a
 * non-loopback bind.
 */
export function allowedHosts(env: Env = process.env): Set<string> {
  const port = serverPort(env);
  const hosts = new Set(["127.0.0.1", "localhost", "[::1]"].map((h) => hostPort(h, port)));
  const bound = serverHost(env);
  if (!WILDCARD_HOSTS.has(bound)) hosts.add(hostPort(bound, port));
  for (const extra of (env.SWARM_ALLOWED_HOSTS ?? "").split(",")) {
    if (extra.trim()) hosts.add(extra.trim().toLowerCase());
  }
  return hosts;
}

export const DEFAULT_CLIENT_PORT = 5173;

/**
 * Whether a server-address variable (HOST, PORT, SWARM_CLIENT_PORT) was set by
 * the person starting the swarm — and so wins over the config at every start —
 * rather than filled in from the config. scripts/start.sh reads the ports
 * from the config and exports them for the processes it starts; it lists the
 * names it filled that way in SWARM_FROM_CONFIG, and those do not count.
 */
export function setByEnvironment(name: string, env: Env = process.env): boolean {
  return !!env[name]?.trim() && !(env.SWARM_FROM_CONFIG ?? "").split(/[\s,]+/).includes(name);
}

/** Port of the Vite dev client: SWARM_CLIENT_PORT, default 5173. */
export function devClientPort(env: Env = process.env): number {
  const raw = env.SWARM_CLIENT_PORT?.trim();
  if (!raw) return DEFAULT_CLIENT_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`SWARM_CLIENT_PORT must be an integer between 1 and 65535 (got '${raw}')`);
  return n;
}

/** Origin of the Vite dev client: SWARM_CLIENT_URL, else http://localhost:<SWARM_CLIENT_PORT, default 5173>. */
export function devClientUrl(env: Env = process.env): string {
  return (env.SWARM_CLIENT_URL?.trim() || `http://localhost:${devClientPort(env)}`).replace(/\/+$/, "");
}

/**
 * Origins allowed to call the API from a browser: the server's own, and the
 * dev client's (under both loopback names, since the browser may use either).
 */
export function allowedOrigins(env: Env = process.env): Set<string> {
  const origins = new Set<string>();
  for (const h of allowedHosts(env)) origins.add(`http://${h}`);
  try {
    const dev = new URL(devClientUrl(env));
    origins.add(dev.origin);
    if (dev.hostname === "localhost" || dev.hostname === "127.0.0.1") {
      for (const name of ["localhost", "127.0.0.1"]) origins.add(`${dev.protocol}//${name}${dev.port ? `:${dev.port}` : ""}`);
    }
  } catch {
    /* malformed SWARM_CLIENT_URL — no dev origin */
  }
  return origins;
}

/** The data folder (logs, traces, work items, secrets) is for its owner only: other accounts on the machine do not read it. */
function privateDir(dir: string): void {
  try {
    if ((fs.statSync(dir).mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  } catch {
    /* best effort (a file system without modes) */
  }
}

/** Headers a reverse proxy, a tunnel or a port forward adds: the request reached us over loopback but did not start on this machine's loopback. */
const FORWARD_HEADERS = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded", "via", "x-real-ip", "cf-connecting-ip", "true-client-ip"];
export function wasForwarded(headers: Record<string, string | string[] | undefined>): boolean {
  return FORWARD_HEADERS.some((h) => headers[h] !== undefined);
}

export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.replace(/^::ffff:/i, "");
  return a === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

// ---------------------------------------------------------------------------
// Bearer token
// ---------------------------------------------------------------------------

/** Path of the token file for a swarm root (the directory that contains `.swarm/`). */
export function tokenFile(root: string): string {
  return path.join(root, ".swarm", TOKEN_FILE_NAME);
}

const TOKEN_RE = /^[A-Za-z0-9_-]{32,}$/;

/** The stored token, or undefined when the server has not created one yet. */
export function readServerToken(root: string): string | undefined {
  try {
    const t = fs.readFileSync(tokenFile(root), "utf8").trim();
    return TOKEN_RE.test(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Token for API clients: SWARM_API_TOKEN when set (a server on another
 * machine), else the local token file.
 */
export function clientToken(root: string, env: Env = process.env): string | undefined {
  return env.SWARM_API_TOKEN?.trim() || readServerToken(root);
}

/**
 * Return the stored token, creating it on first start. The file is written
 * with mode 0600 and tightened to 0600 if it was found looser.
 */
export function loadOrCreateServerToken(root: string): string {
  const file = tokenFile(root);
  const existing = readServerToken(root);
  if (existing) {
    try {
      if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
    privateDir(path.dirname(file));
    return existing;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  privateDir(path.dirname(file));
  const token = randomBytes(32).toString("base64url");
  // Write to a private temp file and rename, so a reader never sees a partial token.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return token;
}

/** Constant-time comparison (both sides hashed first, so length does not leak). */
export function tokenMatches(candidate: string | undefined, token: string): boolean {
  if (!candidate) return false;
  const a = createHash("sha256").update(candidate).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}

/** Name of the browser session cookie; per port so two swarms on one machine do not clash. */
export function tokenCookieName(port: number): string {
  return `swarm_session_${port}`;
}

/**
 * Value of the browser session cookie. Cookies are scoped by host name and
 * not by port, so the browser also sends this one to any other server on
 * localhost that has an /api path. It is therefore derived from the token
 * (one-way) rather than being the token: whoever receives it does not learn
 * the bearer token, and the server accepts the cookie from loopback peers only.
 */
export function sessionCookieValue(token: string): string {
  return createHmac("sha256", token).update("swarm-session-cookie").digest("base64url");
}
