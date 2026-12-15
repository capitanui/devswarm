/**
 * A local stand-in for Slack, for tests: the Web API methods the bot and the
 * Test button call, over HTTP, and a Socket Mode endpoint, over WebSocket.
 * Loopback only, on a port the system picks; nothing here reaches a network.
 *
 *   POST /api/auth.test               the bot token → bot and workspace
 *   POST /api/apps.connections.open   the app-level token → ws://127.0.0.1:<port>/socket
 *   GET  /api/users.info              a member by id
 *   GET  /api/users.lookupByEmail     a member by email
 *   POST /api/conversations.open, chat.postMessage, chat.update,
 *        chat.postEphemeral, views.publish, views.open     accepted
 *   GET  /socket (Upgrade)            says hello; envelopes can be sent, acks are recorded
 *
 * It answers the way Slack does for the cases the tests need: an unknown
 * token is `invalid_auth`, a token of the wrong kind `not_allowed_token_type`,
 * a missing scope `missing_scope` with `needed`, an unknown member
 * `users_not_found` / `user_not_found`.
 *
 * The WebSocket side is written by hand (RFC 6455: the handshake, unmasked
 * text frames out, masked frames in), so the tests need no dependency.
 */
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

export interface FakeSlackOptions {
  /** Bot tokens that sign in. */
  botTokens: string[];
  /** App-level tokens that may open Socket Mode. */
  appTokens: string[];
  /** App-level tokens that exist but lack connections:write. */
  appTokensWithoutScope?: string[];
  /** Bot tokens whose app lacks users:read. */
  botTokensWithoutUsersRead?: string[];
  /** Members: id → email and name. */
  users: Record<string, { email: string; name: string }>;
  /** The scopes the bot token has, as Slack reports them with every answer (`x-oauth-scopes`). Absent: the header is not sent. */
  botScopes?: string[];
}

export interface FakeSlackCall {
  method: string;
  /** The bearer token the call carried. Kept so a test can tell WHICH token a process used. */
  token: string;
}

export interface FakeSlack {
  /** What SWARM_SLACK_API_BASE is set to. */
  apiBase: string;
  port: number;
  calls: FakeSlackCall[];
  /** Every message the bot posted (chat.postMessage). */
  messages: Array<{ channel: string; text: string }>;
  /** Every envelope acknowledgement received over a socket. */
  acks: Array<{ envelope_id: string; payload?: unknown }>;
  /** Sockets open now. */
  connections(): number;
  /** Send an envelope to every open socket. */
  send(envelope: Record<string, unknown>): void;
  /** Allow or refuse tokens from now on (a token regenerated at Slack). */
  options: FakeSlackOptions;
  close(): Promise<void>;
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** One unmasked text frame (server → client). */
function frame(text: string): Buffer {
  const body = Buffer.from(text, "utf8");
  const head = body.length < 126 ? Buffer.from([0x81, body.length]) : body.length < 65536 ? Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff]) : null;
  if (!head) throw new Error("fake Slack: frame too long for this stand-in");
  return Buffer.concat([head, body]);
}

/** The complete frames at the start of `buf` (client → server, masked), and what is left over. */
function readFrames(buf: Buffer): { frames: Array<{ opcode: number; text: string }>; rest: Buffer } {
  const frames: Array<{ opcode: number; text: string }> = [];
  let at = 0;
  for (;;) {
    if (buf.length - at < 2) break;
    const opcode = buf[at] & 0x0f;
    const masked = (buf[at + 1] & 0x80) !== 0;
    let len = buf[at + 1] & 0x7f;
    let head = 2;
    if (len === 126) {
      if (buf.length - at < 4) break;
      len = buf.readUInt16BE(at + 2);
      head = 4;
    } else if (len === 127) {
      if (buf.length - at < 10) break;
      len = Number(buf.readBigUInt64BE(at + 2));
      head = 10;
    }
    const maskLen = masked ? 4 : 0;
    if (buf.length - at < head + maskLen + len) break;
    const mask = masked ? buf.subarray(at + head, at + head + 4) : null;
    const body = Buffer.from(buf.subarray(at + head + maskLen, at + head + maskLen + len));
    if (mask) for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
    frames.push({ opcode, text: body.toString("utf8") });
    at += head + maskLen + len;
  }
  return { frames, rest: buf.subarray(at) };
}

export async function startFakeSlack(options: FakeSlackOptions): Promise<FakeSlack> {
  const calls: FakeSlackCall[] = [];
  const acks: FakeSlack["acks"] = [];
  const messages: FakeSlack["messages"] = [];
  const sockets = new Set<Duplex>();
  let ts = 1000;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = url.pathname.replace(/^\/api\//, "");
    const token = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      calls.push({ method, token });
      const o = out.options;
      const answer = (body: Record<string, unknown>) => {
        res.writeHead(200, { "content-type": "application/json", ...(o.botScopes && token.startsWith("xoxb-") ? { "x-oauth-scopes": o.botScopes.join(",") } : {}) });
        res.end(JSON.stringify(body));
      };
      const fail = (error: string, extra: Record<string, unknown> = {}) => answer({ ok: false, error, ...extra });
      /** The checks every bot-token method makes first. */
      const botProblem = (): string | null => (token.startsWith("xapp-") ? "not_allowed_token_type" : o.botTokens.includes(token) ? null : "invalid_auth");

      if (method === "apps.connections.open") {
        if (!token.startsWith("xapp-")) return fail("not_allowed_token_type");
        if ((o.appTokensWithoutScope ?? []).includes(token)) return fail("missing_scope", { needed: "connections:write", provided: "authorizations:read" });
        if (!o.appTokens.includes(token)) return fail("invalid_auth");
        return answer({ ok: true, url: `ws://127.0.0.1:${out.port}/socket?ticket=${calls.length}` });
      }
      const problem = botProblem();
      if (problem) return fail(problem);
      switch (method) {
        case "auth.test":
          return answer({ ok: true, url: "https://test-workspace.example.test/", team: "Test Workspace", user: "swarm-bot", team_id: "T0000TEST", user_id: "U0000BOT0", bot_id: "B0000TEST" });
        case "users.info": {
          if ((o.botTokensWithoutUsersRead ?? []).includes(token)) return fail("missing_scope", { needed: "users:read", provided: "chat:write,im:write,commands" });
          const id = url.searchParams.get("user") ?? "";
          const u = Object.hasOwn(o.users, id) ? o.users[id] : undefined;
          return u ? answer({ ok: true, user: { id, name: u.name.toLowerCase().replace(/\s+/g, "."), real_name: u.name } }) : fail("user_not_found");
        }
        case "users.lookupByEmail": {
          if ((o.botTokensWithoutUsersRead ?? []).includes(token)) return fail("missing_scope", { needed: "users:read.email", provided: "chat:write,im:write,commands" });
          const email = url.searchParams.get("email") ?? "";
          const hit = Object.entries(o.users).find(([, u]) => u.email === email);
          return hit ? answer({ ok: true, user: { id: hit[0], real_name: hit[1].name } }) : fail("users_not_found");
        }
        case "conversations.open":
          return answer({ ok: true, channel: { id: "D0000TEST" } });
        case "chat.postMessage": {
          try {
            const sent = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
            messages.push({ channel: String(sent.channel ?? ""), text: String(sent.text ?? "") });
          } catch {
            /* not JSON: nothing to note */
          }
          return answer({ ok: true, channel: "D0000TEST", ts: String(ts++) });
        }
        case "chat.update":
        case "chat.postEphemeral":
        case "views.publish":
        case "views.open":
          return answer({ ok: true });
        default:
          return fail("unknown_method");
      }
    });
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!req.url?.startsWith("/socket") || typeof key !== "string") return void socket.destroy();
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const { frames, rest } = readFrames(Buffer.concat([pending, chunk]));
      pending = Buffer.from(rest);
      for (const f of frames) {
        if (f.opcode === 0x8) {
          socket.end(Buffer.from([0x88, 0x00]));
        } else if (f.opcode === 0x1) {
          try {
            const msg = JSON.parse(f.text);
            if (typeof msg?.envelope_id === "string") acks.push({ envelope_id: msg.envelope_id, ...(msg.payload !== undefined ? { payload: msg.payload } : {}) });
          } catch {
            /* not an acknowledgement */
          }
        }
      }
    });
    const gone = () => void sockets.delete(socket);
    socket.on("close", gone);
    // A client that died without a closing frame (its process was killed) only ends its side: an upgraded socket
    // of an HTTP server stays half open until this side closes it too.
    socket.on("end", () => {
      gone();
      socket.destroy();
    });
    socket.on("error", gone);
    socket.write(frame(JSON.stringify({ type: "hello", num_connections: sockets.size, connection_info: { app_id: "A0000TEST" } })));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const out: FakeSlack = {
    apiBase: `http://127.0.0.1:${port}/api`,
    port,
    calls,
    acks,
    messages,
    options,
    connections: () => sockets.size,
    send(envelope) {
      const data = frame(JSON.stringify(envelope));
      for (const s of sockets) s.write(data);
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  return out;
}
