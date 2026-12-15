/**
 * Socket Mode client on Node's built-in WebSocket — outbound only, no public
 * URL, no listening port.
 *
 *   apps.connections.open (app token) → wss URL → envelopes:
 *     hello | disconnect | events_api | slash_commands | interactive
 *
 * Every envelope with an envelope_id is ACKed with {envelope_id, payload?}
 * within Slack's 3s window: the handler's quick part returns the ack payload
 * (raced against ACK_DEADLINE_MS), the slow part runs after the ack.
 * `disconnect` (refresh/warning) opens a fresh socket before closing the old;
 * an unexpected close reconnects with exponential backoff.
 *
 * The socket and the URL opener are injected so tests can drive it with a fake.
 */

export interface WsLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export interface Envelope {
  envelope_id?: string;
  type: string;
  payload?: any;
  accepts_response_payload?: boolean;
  retry_attempt?: number;
  retry_reason?: string;
  reason?: string; // disconnect
  num_connections?: number; // hello
}

/** What a handler returns: an optional ack payload, and work to do after acking. */
export interface HandlerResult {
  ack?: Record<string, unknown>;
  after?: () => Promise<void>;
}

export type EnvelopeHandler = (env: Envelope) => Promise<HandlerResult | void>;

export interface SocketOptions {
  openUrl: () => Promise<string>;
  createSocket: (url: string) => WsLike;
  handler: EnvelopeHandler;
  log: (msg: string) => void;
  /** Overridable for tests. */
  ackDeadlineMs?: number;
  backoff?: { initialMs: number; maxMs: number };
  setTimer?: (fn: () => void, ms: number) => unknown;
}

export const ACK_DEADLINE_MS = 2500;

export class SocketModeClient {
  private ws: WsLike | null = null;
  private stopped = false;
  private attempt = 0;
  private connecting = false;
  /** Envelope ids already handled (Slack retries un-acked envelopes). */
  private seen = new Set<string>();
  connected = false;
  readonly stats = { hello: 0, acks: 0, reconnects: 0, dropped: 0 };
  /** When Slack last said hello on a socket (ms since the epoch); 0 = never. */
  helloAt = 0;
  /** When the last envelope (a command, a click, an event) arrived; 0 = none yet. */
  lastEventAt = 0;
  /** Why the socket is not connected, when it is not: the last failure, in words. Cleared by the next hello. */
  lastError = "";

  constructor(private opts: SocketOptions) {}

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.ws?.close(1000, "stopping");
    this.ws = null;
    this.connected = false;
  }

  private timer(fn: () => void, ms: number): void {
    (this.opts.setTimer ?? ((f, t) => setTimeout(f, t)))(fn, ms);
  }

  private scheduleReconnect(why: string): void {
    if (this.stopped) return;
    const { initialMs, maxMs } = this.opts.backoff ?? { initialMs: 1000, maxMs: 30_000 };
    const delay = Math.min(maxMs, initialMs * 2 ** this.attempt);
    this.attempt++;
    this.stats.reconnects++;
    this.lastError = why;
    this.opts.log(`socket: reconnecting in ${Math.round(delay / 1000)}s (${why})`);
    this.timer(() => void this.connect(), delay);
  }

  /** Open a new socket; when `replacing`, the old one is closed once the new one says hello. */
  async connect(replacing = false): Promise<void> {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    let url: string;
    try {
      url = await this.opts.openUrl();
    } catch (err: any) {
      this.connecting = false;
      this.scheduleReconnect(`apps.connections.open: ${err?.message ?? err}`);
      return;
    }
    const old = replacing ? this.ws : null;
    const ws = this.opts.createSocket(url);
    this.ws = ws;
    this.connecting = false;
    ws.onopen = () => this.opts.log("socket: open");
    ws.onerror = () => this.opts.log("socket: error");
    ws.onclose = (ev) => {
      if (this.ws !== ws) return; // an old socket we replaced on purpose
      this.connected = false;
      this.ws = null;
      this.scheduleReconnect(`closed ${ev?.code ?? ""} ${ev?.reason ?? ""}`.trim());
    };
    ws.onmessage = (ev) => {
      void this.onMessage(ws, ev.data, old);
    };
  }

  private async onMessage(ws: WsLike, data: unknown, old: WsLike | null): Promise<void> {
    let env: Envelope;
    try {
      env = JSON.parse(typeof data === "string" ? data : String(data));
    } catch {
      this.opts.log("socket: unparseable frame dropped");
      return;
    }
    if (env.type === "hello") {
      this.connected = true;
      this.attempt = 0;
      this.stats.hello++;
      this.helloAt = Date.now();
      this.lastError = "";
      this.opts.log(`socket: hello (${env.num_connections ?? "?"} connection(s))`);
      if (old && old !== ws) old.close(1000, "replaced");
      return;
    }
    if (env.type === "disconnect") {
      this.opts.log(`socket: disconnect requested (${env.reason ?? "?"})`);
      if (env.reason === "link_disabled") {
        this.opts.log("socket: Socket Mode was disabled for this app — not reconnecting. Re-enable it at api.slack.com/apps.");
        this.lastError = "Socket Mode was disabled for this app (link_disabled) — re-enable it at api.slack.com/apps";
        this.stop();
        return;
      }
      void this.connect(true); // refresh_requested / warning / too_many_websockets
      return;
    }
    if (!env.envelope_id) return;
    this.lastEventAt = Date.now();
    if (this.seen.has(env.envelope_id)) {
      // A retry of something we already handled: ack again, don't redo the work.
      ws.send(JSON.stringify({ envelope_id: env.envelope_id }));
      this.stats.dropped++;
      return;
    }
    this.seen.add(env.envelope_id);
    if (this.seen.size > 500) this.seen = new Set([...this.seen].slice(-250));

    let result: HandlerResult | void = undefined;
    const deadline = this.opts.ackDeadlineMs ?? ACK_DEADLINE_MS;
    const TIMEOUT = Symbol("timeout");
    const handled = Promise.resolve()
      .then(() => this.opts.handler(env))
      .catch((err: any) => {
        this.opts.log(`handler error (${env.type}): ${err?.message ?? err}`);
        return undefined;
      });
    const first = await Promise.race([handled, new Promise<typeof TIMEOUT>((r) => setTimeout(() => r(TIMEOUT), deadline))]);
    if (first === TIMEOUT) {
      this.opts.log(`handler slow (${env.type}); acked without payload`);
      // Ack now; still run the handler's follow-up work when it arrives.
      void handled.then((late) => late?.after?.()).catch((err: any) => this.opts.log(`late work failed: ${err?.message ?? err}`));
    } else {
      result = first;
    }
    const ack: Record<string, unknown> = { envelope_id: env.envelope_id };
    if (result?.ack && env.accepts_response_payload !== false) ack.payload = result.ack;
    try {
      ws.send(JSON.stringify(ack));
      this.stats.acks++;
    } catch (err: any) {
      this.opts.log(`ack failed: ${err?.message ?? err}`);
    }
    if (result?.after) {
      try {
        await result.after();
      } catch (err: any) {
        this.opts.log(`after-ack work failed (${env.type}): ${err?.message ?? err}`);
      }
    }
  }
}
