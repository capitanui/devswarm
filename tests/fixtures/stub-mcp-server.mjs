/**
 * A tiny MCP server for the test suite: `initialize`, `notifications/initialized`
 * and a paginated `tools/list`, over stdio or streamable HTTP. Nothing else.
 *
 *   stdio:  node stub-mcp-server.mjs [mode] [anything…]
 *             mode "ok" (default) | "exit" (dies with a message on stderr)
 *             | "hang" (never answers) | "noisy" (also prints non-protocol lines)
 *           When STUB_RECORD is set, argv and the STUB_* env are written to that
 *           file, so a test can see exactly what the process was started with.
 *   http:   import { startHttpStub } — listens on 127.0.0.1, random port.
 */
import fs from "node:fs";
import http from "node:http";
import { pathToFileURL } from "node:url";

export const STUB_TOOLS = [
  { name: "get_issue", description: "Read one issue." },
  { name: "list_issues", description: "List issues." },
  { name: "save_issue", description: "Create or change an issue." },
  { name: "extra_tool" },
];
// A test may add one tool of its own name (to see what a server-chosen name can carry back).
if (process.env.STUB_EXTRA_TOOL) STUB_TOOLS.push({ name: process.env.STUB_EXTRA_TOOL });
const PAGE = 2;

/** The JSON-RPC answer to one message, or undefined for a notification. `state.initialized` enforces the handshake order. */
export function answer(msg, state) {
  const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  if (msg.method === "initialize") {
    state.initialized = true;
    return reply({ protocolVersion: msg.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: process.env.STUB_SERVER_NAME ?? "stub-mcp", version: process.env.STUB_SERVER_VERSION ?? "0.0.1" } });
  }
  if (msg.method === "notifications/initialized") {
    state.ready = true;
    return undefined;
  }
  if (msg.id === undefined) return undefined;
  if (msg.method === "tools/list") {
    if (!state.initialized || !state.ready) return fail(-32002, "tools/list before the handshake finished");
    const from = msg.params?.cursor ? Number(msg.params.cursor) : 0;
    const tools = STUB_TOOLS.slice(from, from + PAGE).map((t) => ({ ...t, inputSchema: { type: "object" } }));
    return reply({ tools, ...(from + PAGE < STUB_TOOLS.length ? { nextCursor: String(from + PAGE) } : {}) });
  }
  return fail(-32601, `method not found: ${msg.method}`);
}

function runStdio(mode) {
  if (process.env.STUB_RECORD) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("STUB_")));
    fs.writeFileSync(process.env.STUB_RECORD, JSON.stringify({ argv: process.argv.slice(2), env }));
  }
  if (mode === "exit") {
    process.stderr.write(`stub: cannot start, bad credentials ${process.env.STUB_TOKEN ?? ""}\n`);
    process.exit(3);
  }
  if (mode === "hang") {
    setInterval(() => undefined, 1000);
    return;
  }
  if (mode === "noisy") process.stdout.write("stub server starting…\n");
  const state = {};
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const out = answer(JSON.parse(line), state);
      if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

/**
 * Start the HTTP stub. Options:
 *   sse        answer requests as a text/event-stream instead of JSON
 *   auth       the Authorization header every request must carry (else 401 with WWW-Authenticate)
 *   echoAuth   on a wrong Authorization, answer 500 quoting what was sent (to test scrubbing)
 *   html       answer everything with an HTML page (not an MCP endpoint)
 *   redirect   answer everything with a redirect to this URL
 * Returns { url, requests, sessions, close }.
 */
export function startHttpStub(opts = {}) {
  const requests = [];
  const sessions = new Map();
  const closed = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ method: req.method, headers: req.headers, body });
      if (opts.redirect) return void res.writeHead(307, { Location: opts.redirect }).end();
      if (opts.html) return void res.writeHead(200, { "Content-Type": "text/html" }).end("<html><body>Sign in</body></html>");
      if (opts.auth && req.headers.authorization !== opts.auth) {
        if (opts.echoAuth) return void res.writeHead(500, { "Content-Type": "text/plain" }).end(`upstream rejected credentials "${req.headers.authorization}"`);
        return void res.writeHead(401, { "WWW-Authenticate": 'Bearer realm="stub"' }).end();
      }
      const sid = req.headers["mcp-session-id"];
      if (req.method === "DELETE") {
        closed.push(sid);
        sessions.delete(sid);
        return void res.writeHead(204).end();
      }
      if (req.method !== "POST") return void res.writeHead(405).end();
      const msg = JSON.parse(body);
      let state;
      if (msg.method === "initialize") {
        const id = `session-${sessions.size + 1}`;
        state = {};
        sessions.set(id, state);
        res.setHeader("Mcp-Session-Id", id);
      } else {
        state = sessions.get(sid);
        if (!state) return void res.writeHead(400, { "Content-Type": "text/plain" }).end("unknown or missing Mcp-Session-Id");
      }
      const out = answer(msg, state);
      if (!out) return void res.writeHead(202).end();
      if (opts.sse) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        // A server-side notification first, and the answer split over two writes: the client must cope with both.
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info" } })}\n\n`);
        const data = JSON.stringify(out);
        res.write(`event: message\r\ndata: ${data.slice(0, 10)}`);
        setTimeout(() => res.end(`${data.slice(10)}\r\n\r\n`), 5);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(out));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        requests,
        sessions,
        closed,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) runStdio(process.argv[2] ?? "ok");
