/**
 * Run trace API (behind the server's access control like every other route):
 *
 *   GET /api/runs/:id/trace?after=<seq>&limit=<n>   a page of events after a cursor
 *   GET /api/runs/:id/trace/stream?after=<seq>      the same as server-sent events, following a live run
 *   GET /api/runs/:id/trace/blob/:ref               a payload that was too large to send inline
 *   GET /api/runs/:id/trace/export[?blobs=1]        the whole trace as one JSON document, to keep or to send
 *   GET /api/runs/:id/trace/last-step               what the run is doing now, in one line (for a board card)
 *
 * The export is what the store holds: secrets were taken out when the trace
 * was written, so nothing is redacted again and nothing comes back. With
 * `blobs=1` the payloads that were too large to send inline are included
 * whole (as stored: redacted, and cut at the store's limit).
 *
 * A trace has an `epoch` (see trace-store.ts): it goes up when the trace was
 * built again and the events handed out before no longer stand. A cursor is
 * therefore an epoch and a seq. The page takes `&epoch=<n>` and answers
 * `reset: true`, from the start, when that is not the trace's epoch any more.
 *
 * The stream sends `trace` events (`{epoch, events, live}`), `reset`
 * (`{epoch}`) when what the reader has no longer stands and it must drop it —
 * the events from the start follow — and `end` once `run.ended` has been
 * sent, after which it closes. The SSE id of a frame is `<epoch>:<seq>`, so
 * a reconnecting EventSource (`Last-Event-ID`) says which build of the trace
 * its cursor is in, and gets `reset` first when that build is gone. The same
 * cursor can be given as `?after=<seq>&epoch=<n>`.
 *
 * The stream writes no faster than the connection takes: after a write the
 * socket did not take whole, it waits for the socket to drain before reading
 * the next batch from the store.
 *
 * The handlers are plain functions so they can be tested without a socket.
 */
import type { FastifyInstance } from "fastify";

import type { TraceEvent } from "./trace.ts";
import type { TraceBlob, TracePage, TraceSnapshot, TraceStore } from "./trace-store.ts";

export const TRACE_PAGE_DEFAULT = 2000;
export const TRACE_PAGE_MAX = 5000;
const STREAM_BATCH = 500;
/** One stream frame holds about this many bytes of events at most. */
const STREAM_BYTES = 1024 * 1024;

export interface Answer<T> {
  status: number;
  body: T | { error: string };
}

function cursor(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Where a reader is: the last seq it has, and the epoch that seq belongs to (absent when it did not say). */
export interface TraceCursor {
  after: number;
  epoch?: number;
}

/** A cursor from an SSE id (`<epoch>:<seq>`, or a bare seq) or from the query (`after`, `epoch`). */
export function parseCursor(lastEventId: unknown, query: { after?: unknown; epoch?: unknown } = {}): TraceCursor {
  if (typeof lastEventId === "string" && lastEventId.trim()) {
    const m = /^(\d+):(\d+)$/.exec(lastEventId.trim());
    if (m) return { epoch: cursor(m[1]), after: cursor(m[2]) };
    return { after: cursor(lastEventId) };
  }
  const epoch = cursor(query.epoch);
  return { after: cursor(query.after), ...(epoch ? { epoch } : {}) };
}

export function tracePage(store: TraceStore, id: string, query: { after?: unknown; limit?: unknown; epoch?: unknown }): Answer<TracePage & { reset?: true }> {
  const limit = Math.min(cursor(query.limit) || TRACE_PAGE_DEFAULT, TRACE_PAGE_MAX);
  const at = parseCursor(undefined, query);
  try {
    const page = store.read(id, at.after, limit);
    if (!page) return { status: 404, body: { error: "run not found" } };
    // A cursor of an earlier build of the trace, or past its end: the reader starts over.
    if ((at.epoch !== undefined && at.epoch !== page.epoch) || at.after > page.lastSeq) {
      const first = store.read(id, 0, limit);
      if (!first) return { status: 404, body: { error: "run not found" } };
      return { status: 200, body: { ...first, reset: true } };
    }
    return { status: 200, body: page };
  } catch (err) {
    return { status: 500, body: { error: `the trace cannot be read: ${(err as Error).message}` } };
  }
}

const oneLine = (s: string, max = 120): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

function inputHint(input: unknown): string {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  for (const k of ["command", "file_path", "path", "pattern", "query", "url", "description", "prompt"]) if (typeof o[k] === "string") return o[k] as string;
  const first = Object.values(o).find((v) => typeof v === "string");
  return typeof first === "string" ? first : "";
}

/** The line for the latest step among these events — a tool call, the model's text, a request to a person, the end; undefined when none of them is a step. */
export function lastStepLine(events: readonly TraceEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === "tool.call") return oneLine(`${e.tool ?? e.name} ${inputHint(e.input?.value)}`);
    if (e.type === "llm.turn") {
      const text = [...e.blocks].reverse().find((b) => b.kind === "text" && typeof b.text.value === "string" && b.text.value.trim());
      if (text && text.kind === "text") return oneLine(text.text.value as string);
    }
    if (e.type === "human.request") return oneLine(`Waiting on a person: ${e.prompt ?? e.kind}`);
    if (e.type === "run.ended") return oneLine(e.reason ? `Ended: ${e.reason}` : `Ended: ${e.status}`);
  }
  return undefined;
}

export interface TraceLastStep extends TraceSnapshot {
  /** Absent while the trace has no step. */
  line?: string;
}

/** What `traceLastStep` found last time, by run: a trace that has not grown is not read again, one that has is read from where it was. */
export type LastStepCache = Map<string, { epoch: number; lastSeq: number; line?: string }>;

const LAST_STEP_CHUNK = 40;
/** How far back from the end a first reading looks for a step. */
const LAST_STEP_REACH = 400;
const LAST_STEP_CACHED = 500;

/**
 * The latest step of a run in one line. Reads the end of the trace only —
 * backwards, a few events at a time, until one is a step — so what it costs
 * does not grow with the run.
 */
export function traceLastStep(store: TraceStore, id: string, cache: LastStepCache = new Map()): Answer<TraceLastStep> {
  try {
    const snap = store.state(id);
    if (!snap) return { status: 404, body: { error: "run not found" } };
    const known = cache.get(id);
    const same = known && known.epoch === snap.epoch && known.lastSeq <= snap.lastSeq ? known : undefined;
    if (same && same.lastSeq === snap.lastSeq) return { status: 200, body: { ...snap, ...(same.line ? { line: same.line } : {}) } };
    // Not past what was read before; the first time, not past a fixed reach.
    const floor = same ? same.lastSeq : Math.max(0, snap.lastSeq - LAST_STEP_REACH);
    let line: string | undefined;
    for (let to = snap.lastSeq; to > floor && line === undefined; to -= LAST_STEP_CHUNK) {
      const from = Math.max(floor, to - LAST_STEP_CHUNK);
      const page = store.read(id, from, to - from);
      if (!page) return { status: 404, body: { error: "run not found" } };
      line = lastStepLine(page.events);
      // A page cut short by its size: what it left out is nearer the end, and is read next.
      const got = page.events.length;
      if (line === undefined && got < to - from && got > 0) {
        const rest = store.read(id, from + got, to - from - got);
        line = rest ? lastStepLine(rest.events) : undefined;
      }
    }
    line ??= same?.line;
    cache.delete(id);
    cache.set(id, { epoch: snap.epoch, lastSeq: snap.lastSeq, ...(line ? { line } : {}) });
    while (cache.size > LAST_STEP_CACHED) cache.delete(cache.keys().next().value as string);
    return { status: 200, body: { ...snap, ...(line ? { line } : {}) } };
  } catch (err) {
    return { status: 500, body: { error: `the trace cannot be read: ${(err as Error).message}` } };
  }
}

export function traceBlob(store: TraceStore, id: string, ref: string): Answer<TraceBlob> {
  const blob = store.blob(id, ref);
  return blob ? { status: 200, body: blob } : { status: 404, body: { error: "payload not found" } };
}

export const TRACE_EXPORT_FORMAT = "swarm-trace";
/** With `blobs=1`: at most this many characters of whole payloads; past it the rest stay previews. */
export const EXPORT_BLOB_CHARS = 32 * 1024 * 1024;

export interface TraceExport {
  format: typeof TRACE_EXPORT_FORMAT;
  version: 1;
  exportedAt: string;
  runId: string;
  epoch: number;
  /** The run had not ended when this was written: the trace is what there was. */
  live: boolean;
  /** What was done to the content before it was stored. */
  redaction: string;
  events: TraceEvent[];
  /** By `blobRef`: the payloads the events only carry the beginning of. */
  blobs?: Record<string, TraceBlob>;
  /** Payloads left out of `blobs` because the export would have grown too large. */
  blobsOmitted?: number;
}

/** A run's whole trace as one document. */
export function traceExport(store: TraceStore, id: string, opts: { blobs?: boolean; now?: number } = {}): Answer<TraceExport> {
  try {
    const events: TraceEvent[] = [];
    let epoch = 0;
    let live = false;
    for (let after = 0; ; ) {
      const page = store.read(id, after, TRACE_PAGE_MAX);
      if (!page) return { status: 404, body: { error: "run not found" } };
      if (after > 0 && page.epoch !== epoch) {
        // Built again while it was read: start over, once more from the beginning.
        events.length = 0;
        after = 0;
        epoch = page.epoch;
        continue;
      }
      epoch = page.epoch;
      live = page.live;
      events.push(...page.events);
      if (!page.more || !page.events.length) break;
      after = page.events[page.events.length - 1].seq;
    }
    const out: TraceExport = {
      format: TRACE_EXPORT_FORMAT,
      version: 1,
      exportedAt: new Date(opts.now ?? Date.now()).toISOString(),
      runId: id,
      epoch,
      live,
      redaction: "Secrets and credentials were removed when the trace was stored. Payloads over the inline limit are previews with a blobRef.",
      events,
    };
    if (opts.blobs) {
      const blobs: Record<string, TraceBlob> = {};
      let chars = 0;
      let omitted = 0;
      const refs = new Set<string>();
      const walk = (v: unknown): void => {
        if (!v || typeof v !== "object") return;
        if (Array.isArray(v)) return v.forEach(walk);
        const o = v as Record<string, unknown>;
        if (typeof o.blobRef === "string") refs.add(o.blobRef);
        for (const k of Object.keys(o)) if (k !== "value") walk(o[k]);
      };
      events.forEach(walk);
      for (const ref of refs) {
        const b = store.blob(id, ref);
        if (!b) continue;
        if (chars + b.size > EXPORT_BLOB_CHARS) {
          omitted++;
          continue;
        }
        chars += b.size;
        blobs[ref] = b;
      }
      out.blobs = blobs;
      if (omitted) out.blobsOmitted = omitted;
    }
    return { status: 200, body: out };
  } catch (err) {
    return { status: 500, body: { error: `the trace cannot be read: ${(err as Error).message}` } };
  }
}

export interface StreamSink {
  /** Write one SSE frame. `false` = the connection has not taken it yet: nothing more is written until `onDrain` calls back. */
  write(frame: string): boolean | void;
  /** Call back once, when the connection can take more. Without it a `false` from `write` is ignored. */
  onDrain?(fn: () => void): void;
  /** No more frames: the run is over and everything was sent. */
  end(): void;
}

const frame = (event: string, data: unknown, id?: string): string => `${id !== undefined ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function stateOf(store: TraceStore, id: string): TraceSnapshot | null | undefined {
  try {
    return store.state(id);
  } catch {
    return undefined; // known, but not readable right now
  }
}

/**
 * Follow a run's trace: what is there after the cursor now, then what is
 * added, until the run has ended. Returns a function that stops it. Null for
 * an unknown run.
 */
export function followTrace(store: TraceStore, id: string, from: number | TraceCursor, sink: StreamSink, opts: { intervalMs?: number } = {}): (() => void) | null {
  if (stateOf(store, id) === null) return null;
  const at: TraceCursor = typeof from === "number" ? { after: from } : from;
  let sent = at.after;
  let epoch: number | null = at.epoch ?? null;
  let stopped = false;
  let waiting = false;
  let timer: NodeJS.Timeout | null = null;
  const stop = () => {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
  };
  /** Write a frame; true when the connection wants a pause. */
  const send = (f: string): boolean => {
    if (sink.write(f) !== false || !sink.onDrain) return false;
    waiting = true;
    sink.onDrain(() => {
      waiting = false;
      tick();
    });
    return true;
  };
  const tick = () => {
    if (stopped || waiting) return;
    for (;;) {
      let page: TracePage | null;
      try {
        page = store.read(id, sent, STREAM_BATCH, STREAM_BYTES);
      } catch {
        return; // try again on the next tick
      }
      if (!page) {
        stop();
        sink.end();
        return;
      }
      if ((epoch !== null && page.epoch !== epoch) || sent > page.lastSeq) {
        // Built again from the log (or a cursor of a build that is gone): what the reader has no longer stands.
        epoch = page.epoch;
        sent = 0;
        if (send(frame("reset", { epoch }, `${epoch}:0`))) return;
        continue;
      }
      epoch = page.epoch;
      if (page.events.length) {
        sent = page.events[page.events.length - 1].seq;
        if (send(frame("trace", { epoch, events: page.events, live: page.live }, `${epoch}:${sent}`))) return;
      }
      if (page.more) continue;
      if (page.final) {
        sink.write(frame("end", { epoch, lastSeq: page.lastSeq }));
        stop();
        sink.end();
      }
      return;
    }
  };
  timer = setInterval(tick, opts.intervalMs ?? 1000);
  tick();
  return stop;
}

export function registerTraceRoutes(app: FastifyInstance, store: TraceStore): void {
  app.get<{ Params: { id: string }; Querystring: { after?: string; limit?: string; epoch?: string } }>("/api/runs/:id/trace", async (req, reply) => {
    const a = tracePage(store, req.params.id, req.query);
    reply.code(a.status);
    return a.body;
  });

  const lastSteps: LastStepCache = new Map();
  app.get<{ Params: { id: string } }>("/api/runs/:id/trace/last-step", async (req, reply) => {
    const a = traceLastStep(store, req.params.id, lastSteps);
    reply.code(a.status);
    return a.body;
  });

  app.get<{ Params: { id: string; ref: string } }>("/api/runs/:id/trace/blob/:ref", async (req, reply) => {
    const a = traceBlob(store, req.params.id, req.params.ref);
    reply.code(a.status);
    return a.body;
  });

  app.get<{ Params: { id: string }; Querystring: { blobs?: string } }>("/api/runs/:id/trace/export", async (req, reply) => {
    const a = traceExport(store, req.params.id, { blobs: req.query.blobs === "1" || req.query.blobs === "true" });
    reply.code(a.status);
    if (a.status === 200) reply.header("content-disposition", `attachment; filename="run-${req.params.id.replace(/[^A-Za-z0-9_.-]/g, "_")}-trace.json"`);
    return a.body;
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string; epoch?: string } }>("/api/runs/:id/trace/stream", async (req, reply) => {
    if (stateOf(store, req.params.id) === null) {
      reply.code(404);
      return { error: "run not found" };
    }
    // A reconnecting EventSource says where it was, and in which build of the trace.
    const from = parseCursor(req.headers["last-event-id"], req.query);
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.write(": connected\n\n");
    let closed = false;
    const heartbeat = setInterval(() => {
      // Not on top of a backlog the connection has not taken yet.
      if (!closed && !reply.raw.writableNeedDrain) reply.raw.write(`: heartbeat ${Date.now()}\n\n`);
    }, 25_000);
    const stop = followTrace(store, req.params.id, from, {
      write: (f) => (closed ? true : reply.raw.write(f)),
      onDrain: (fn) => {
        if (!closed) reply.raw.once("drain", fn);
      },
      end: () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        reply.raw.end();
      },
    });
    const cleanup = () => {
      closed = true;
      clearInterval(heartbeat);
      stop?.();
    };
    req.raw.on("close", cleanup);
    reply.raw.on("close", cleanup);
    return reply;
  });
}
