/**
 * A minimal MCP client: `initialize`, then `tools/list`, over stdio or
 * streamable HTTP. Node built-ins only.
 *
 * It exists for one thing — the "Test connection" / "discover tools" action
 * of a connector (./connectors.ts). Agent runs never go through it: they talk
 * to MCP servers through their harness. It calls no tool.
 *
 * A stdio server is started without a shell (command + argument array) and
 * killed when the listing is done. Error texts are scrubbed of the secret
 * values the entry was resolved with before they are returned.
 */
import { spawn } from "node:child_process";

import { redact, type ResolvedMcpServer } from "../../engine/connectors.ts";

export interface McpTool {
  name: string;
  description?: string;
}

export type McpTestResult =
  | { ok: true; latencyMs: number; server?: { name?: string; version?: string }; protocolVersion?: string; tools: McpTool[] }
  | { ok: false; latencyMs: number; error: string };

export interface McpTestOptions {
  /** Give up after this long (default 15 s). */
  timeoutMs?: number;
  /** Environment a stdio server inherits (default: this process's); the entry's own `env` is laid over it. */
  baseEnv?: NodeJS.ProcessEnv;
}

const PROTOCOL_VERSION = "2025-03-26";
const CLIENT_INFO = { name: "devswarm-connection-test", version: "1" };
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PAGES = 50;

type Rpc = (method: string, params?: unknown) => Promise<any>;
type Notify = (method: string, params?: unknown) => Promise<void>;

/** The handshake and the listing, over whatever carries the messages. */
async function handshakeAndList(rpc: Rpc, notify: Notify, onInit?: (result: any) => void): Promise<Omit<Extract<McpTestResult, { ok: true }>, "latencyMs" | "ok">> {
  const init = await rpc("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO });
  if (!init || typeof init !== "object") throw new Error("the server's answer to initialize is not an object");
  onInit?.(init);
  await notify("notifications/initialized");
  const tools: McpTool[] = [];
  let cursor: unknown;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await rpc("tools/list", cursor === undefined ? {} : { cursor });
    if (!Array.isArray(res?.tools)) throw new Error("the server's answer to tools/list has no tool list");
    for (const t of res.tools) {
      if (typeof t?.name === "string") tools.push({ name: t.name, ...(typeof t.description === "string" ? { description: t.description } : {}) });
    }
    cursor = res.nextCursor;
    if (typeof cursor !== "string" || !cursor) break;
  }
  const info = init.serverInfo;
  return {
    server: info && typeof info === "object" ? { name: typeof info.name === "string" ? info.name : undefined, version: typeof info.version === "string" ? info.version : undefined } : undefined,
    protocolVersion: typeof init.protocolVersion === "string" ? init.protocolVersion : undefined,
    tools,
  };
}

function rpcError(method: string, error: any): Error {
  return new Error(`${method} failed: ${typeof error?.message === "string" ? error.message : JSON.stringify(error)}${error?.code !== undefined ? ` (code ${error.code})` : ""}`);
}

// ---------------------------------------------------------------------------
// stdio
// ---------------------------------------------------------------------------

function listOverStdio(server: ResolvedMcpServer, opts: McpTestOptions, signal: AbortSignal) {
  const { command, args = [], env = {} } = server.mcp;
  if (!command) throw new Error("the stdio transport needs a command");
  return new Promise<Awaited<ReturnType<typeof handshakeAndList>>>((resolve, reject) => {
    // No shell: the command is an executable, the arguments are passed as they are.
    const child = spawn(command, args, { env: { ...(opts.baseEnv ?? process.env), ...env }, stdio: ["pipe", "pipe", "pipe"], shell: false });
    const pending = new Map<number, { method: string; resolve: (v: any) => void; reject: (e: Error) => void }>();
    let nextId = 1;
    let buffer = "";
    let stderr = "";
    let received = 0;
    let settled = false;
    const finish = (err: Error | null, value?: Awaited<ReturnType<typeof handshakeAndList>>) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      try {
        child.stdin.end();
      } catch {
        /* already closed */
      }
      child.kill("SIGTERM");
      const hard = setTimeout(() => child.kill("SIGKILL"), 2000);
      hard.unref();
      child.once("exit", () => clearTimeout(hard));
      if (err) reject(err);
      else resolve(value!);
    };
    const onAbort = () => finish(new Error("timed out"));
    signal.addEventListener("abort", onAbort);

    const send = (msg: unknown) =>
      new Promise<void>((res, rej) => child.stdin.write(`${JSON.stringify(msg)}\n`, (err) => (err ? rej(err) : res())));
    const rpc: Rpc = (method, params) =>
      new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { method, resolve: res, reject: rej });
        send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }).catch(rej);
      });
    const notify: Notify = (method, params) => send({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      received += chunk.length;
      if (received > MAX_BYTES) return finish(new Error("the server sent more than this test reads"));
      buffer += chunk;
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // not a protocol message (a server that logs to stdout)
        }
        const waiter = typeof msg?.id === "number" ? pending.get(msg.id) : undefined;
        if (!waiter || msg.method !== undefined) continue; // a request or notification from the server: not needed for a listing
        pending.delete(msg.id);
        if (msg.error) waiter.reject(rpcError(waiter.method, msg.error));
        else waiter.resolve(msg.result);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4000) stderr += chunk;
    });
    child.stdin.on("error", () => {
      /* reported through exit */
    });
    child.on("error", (err: NodeJS.ErrnoException) =>
      finish(new Error(err.code === "ENOENT" ? `command not found: ${command}` : `could not start ${command}: ${err.message}`)),
    );
    child.on("exit", (code, sig) => {
      const tail = stderr.trim().split("\n").slice(-3).join(" | ");
      finish(new Error(`the server exited before answering (${sig ? `signal ${sig}` : `exit code ${code}`})${tail ? `: ${tail}` : ""}`));
    });

    handshakeAndList(rpc, notify).then(
      (v) => finish(null, v),
      (err) => finish(err instanceof Error ? err : new Error(String(err))),
    );
  });
}

// ---------------------------------------------------------------------------
// Streamable HTTP
// ---------------------------------------------------------------------------

/** The JSON-RPC response with `id` from an SSE body: `data:` lines joined per event, events separated by a blank line. */
async function responseFromEventStream(res: Response, id: number): Promise<any> {
  if (!res.body) throw new Error("the server sent an empty event stream");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        received += value.length;
        if (received > MAX_BYTES) throw new Error("the server sent more than this test reads");
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
      }
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = event.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
        if (!data) continue;
        let msg: any;
        try {
          msg = JSON.parse(data);
        } catch {
          continue;
        }
        if (msg?.id === id && msg.method === undefined) return msg;
      }
      if (done) break;
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  throw new Error("the event stream ended without the answer");
}

async function listOverHttp(server: ResolvedMcpServer, signal: AbortSignal) {
  const { url, headers = {} } = server.mcp;
  if (!url) throw new Error("the http transport needs a url");
  let sessionId: string | undefined;
  let protocol: string | undefined;
  let nextId = 1;
  const post = (body: unknown) =>
    fetch(url, {
      method: "POST",
      signal,
      // A redirect could carry the credentials to another host: treat it as an error.
      redirect: "error",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
        ...(protocol ? { "MCP-Protocol-Version": protocol } : {}),
      },
      body: JSON.stringify(body),
    });
  const fail = async (res: Response): Promise<never> => {
    if (res.status === 401 || res.status === 403) {
      const oauth = /bearer/i.test(res.headers.get("www-authenticate") ?? "");
      throw new Error(
        `the server refused the request (HTTP ${res.status})${oauth ? " and asks for a bearer token — set an Authorization header on the connector, or, if the server signs in with OAuth, sign in through the agent harness (this test cannot)" : " — check the connector's headers"}`,
      );
    }
    const text = (await res.text().catch(() => "")).slice(0, 300).replace(/\s+/g, " ").trim();
    throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}${text ? `: ${text}` : ""}`);
  };
  const rpc: Rpc = async (method, params) => {
    const id = nextId++;
    const res = await post({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    if (!res.ok) await fail(res);
    sessionId = res.headers.get("mcp-session-id") ?? sessionId;
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    let msg: any;
    if (type === "text/event-stream") msg = await responseFromEventStream(res, id);
    else {
      const text = await res.text();
      if (text.length > MAX_BYTES) throw new Error("the server sent more than this test reads");
      try {
        msg = JSON.parse(text);
      } catch {
        throw new Error(`the server did not answer ${method} with JSON (content type "${type || "none"}") — is this an MCP endpoint?`);
      }
    }
    if (msg?.error) throw rpcError(method, msg.error);
    if (msg?.result === undefined) throw new Error(`the server's answer to ${method} is not a JSON-RPC result`);
    return msg.result;
  };
  const notify: Notify = async (method, params) => {
    const res = await post({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) await fail(res);
  };
  try {
    return await handshakeAndList(rpc, notify, (init) => {
      if (typeof init.protocolVersion === "string") protocol = init.protocolVersion;
    });
  } finally {
    // End the session we opened; a server without sessions answers 405, which is fine.
    if (sessionId && !signal.aborted) {
      await fetch(url, { method: "DELETE", signal, redirect: "error", headers: { ...headers, "Mcp-Session-Id": sessionId } })
        .then((r) => r.body?.cancel())
        .catch(() => undefined);
    }
  }
}

// ---------------------------------------------------------------------------

/** Connect to an MCP server, list its tools and disconnect. Never throws: a failure is `{ ok: false, error }`. */
export async function testMcpServer(server: ResolvedMcpServer, opts: McpTestOptions = {}): Promise<McpTestResult> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    let listed: Awaited<ReturnType<typeof handshakeAndList>>;
    if (server.mcp.transport === "stdio") listed = await listOverStdio(server, opts, abort.signal);
    else if (server.mcp.transport === "http") listed = await listOverHttp(server, abort.signal);
    else throw new Error(`testing the ${server.mcp.transport} transport is not supported yet (stdio and streamable http are)`);
    return { ok: true, latencyMs: Date.now() - started, ...listed };
  } catch (err: any) {
    const cause = err?.cause?.code ?? err?.cause?.message;
    const raw = abort.signal.aborted ? `no answer within ${Math.round(timeoutMs / 1000)} s` : `${err?.message ?? err}${cause ? ` (${cause})` : ""}`;
    return { ok: false, latencyMs: Date.now() - started, error: redact(raw, server.secretValues) };
  } finally {
    clearTimeout(timer);
  }
}
