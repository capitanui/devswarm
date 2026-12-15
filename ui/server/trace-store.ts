/**
 * Stored run traces: `.swarm/traces/<runId>/`.
 *
 *   events.jsonl   the normalised events (./trace.ts), one per line, in `seq` order
 *   meta.json      how much of the run's log they cover (size, mtime), the epoch,
 *                  the number of events and the size of events.jsonl
 *   times.jsonl    when each log line of a live run was seen (`[line, epoch ms]`)
 *   launch.json    what the run was launched with (prompt, tools, connectors)
 *   blobs/<n>.json payloads over the inline limit, whole
 *
 * A trace follows its run's log:
 *
 *   - a live run is read incrementally — only the bytes added since the last
 *     read are parsed, and each new line is stamped with the time it was seen;
 *   - a run that has no trace yet (recorded before traces existed, or its
 *     trace was removed by retention) is built from its whole log: the
 *     backfill. Lines without a time of their own are then placed between the
 *     run's start and end by their position in the log (`tsSource: estimated`);
 *   - an unchanged log is not read again (size and mtime are remembered).
 *
 * When the server restarts in the middle of a run the trace is built again
 * from the log, keeping the times already observed. If that changes events
 * that were already handed out, the trace's `epoch` goes up: a reader that
 * sees a new epoch drops what it has and reads from the start.
 *
 * A trace ends (`run.ended`) when its run is recorded as ended — not when
 * its process is seen to be gone, which the run registry may record a few
 * seconds later with the status it worked out.
 *
 * The events are on disk only. In memory a trace is where each event starts
 * in events.jsonl (one number per event) and, for a running run, the state
 * needed to continue it; a read takes the bytes of the events asked for.
 * So neither a long run nor many readers grow the process with the trace.
 *
 * Nothing is written here that the log does not already hold, except with
 * secrets taken out: every text and payload goes through the redactor.
 */
import fs from "node:fs";
import path from "node:path";

import { redact, resolveMcpServer } from "../../engine/connectors.ts";
import { resolveSecretRef, type SwarmConfig } from "../../engine/config.ts";
import { readServerToken } from "../../engine/server-config.ts";
import { priceFor } from "./harness/cost.ts";
import { connectorTool } from "./harness/index.ts";
import type { HarnessAdapter, RunEvent, RunUsage } from "./harness/types.ts";
import {
  TraceBuilder,
  makeRedactor,
  payloadMaker,
  type LaunchInfo,
  type LineTime,
  type Payload,
  type PendingTraceEvent,
  type Redactor,
  type TraceEvent,
  type TraceEventBody,
  type TraceRunInfo,
} from "./trace.ts";

/** What the store reads of a run record (ui/server/runs.ts RunRecord). */
export interface TracedRun extends TraceRunInfo {
  status: string;
  endedAt?: string;
  endReason?: string;
  logFile: string;
  usage?: RunUsage;
}

export interface TraceStoreDeps {
  /** The state directory (`.swarm`). */
  swarmDir: string;
  getRun(id: string): TracedRun | undefined;
  allRuns(): TracedRun[];
  harnessOf(run: TracedRun): HarnessAdapter;
  /** The current config, or null when there is none to read. */
  config(): SwarmConfig | null;
  /**
   * The credentials in the harness's own entries of the servers that
   * harness-provided connectors name (read from the harness's configuration
   * now; ./harness/index.ts `harnessEntrySecrets`). A run is given such an
   * entry, so a tool result or an error may echo them.
   */
  harnessSecrets?: (cfg: SwarmConfig) => string[];
  now?: () => number;
}

export const DEFAULT_TRACE_MAX_RUNS = 300;
export const DEFAULT_TRACE_MAX_AGE_DAYS = 30;
/** A stored blob holds at most this many characters; the payload's full size is on the event. */
export const BLOB_MAX_CHARS = 4 * 1024 * 1024;
/** A page of events is cut at about this many bytes (it always holds at least one event). */
export const PAGE_MAX_BYTES = 4 * 1024 * 1024;
/** Trace indexes kept in memory (running ones are never dropped). */
const CACHE_MAX = 64;
/** How long the resolved secret values are reused. A config change drops them at once (invalidateSecrets). */
const SECRETS_TTL_MS = 5_000;
/** A known secret shorter than this is not searched for: it would match ordinary text. */
const MIN_SECRET_LENGTH = 6;
/** While a whole log is read, events are written out once this many are waiting. */
const REBUILD_BATCH = 1000;
const IO_CHUNK = 1024 * 1024;

/** The record's word for a run that has not ended. */
const RUNNING = "running";
const ended = (run: TracedRun): boolean => run.status !== RUNNING;

interface Meta {
  v: 1;
  epoch: number;
  logSize: number;
  logMtimeMs: number;
  final: boolean;
  status: string;
  lastSeq: number;
  /** Size of events.jsonl in bytes. */
  size?: number;
}

interface Entry {
  /** Where each event's line starts in events.jsonl; the last entry is the size of the file. Event `seq` is at `offsets[seq - 1]`. */
  offsets: number[];
  epoch: number;
  builder?: TraceBuilder;
  /** Bytes of the log consumed (whole lines only). */
  offset: number;
  lineNo: number;
  lastTs: string;
  logSize: number;
  logMtimeMs: number;
  final: boolean;
  status: string;
  blobSeq: number;
  touched: number;
}

const countOf = (e: Entry): number => e.offsets.length - 1;

export interface TraceSnapshot {
  runId: string;
  epoch: number;
  lastSeq: number;
  /** `run.ended` is not in the stream yet: more events may come. */
  live: boolean;
  /** `run.ended` is in the stream. */
  final: boolean;
}

export interface TracePage extends TraceSnapshot {
  events: TraceEvent[];
  /** There are events after the last one returned. */
  more: boolean;
}

export interface TraceBlob {
  ref: string;
  /** Size in bytes of the whole payload. */
  size: number;
  /** The payload was longer than a blob may be: `value` is its beginning, as text. */
  truncated: boolean;
  value: unknown;
}

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Appends numbered events to an open file, remembering where each starts. */
class EventWriter {
  private buf: string[] = [];
  private bufBytes = 0;
  private pos: number;

  constructor(
    private readonly fd: number,
    private readonly offsets: number[],
  ) {
    this.pos = offsets[offsets.length - 1];
  }

  add(p: PendingTraceEvent): TraceEvent {
    const event = { ...p, seq: this.offsets.length } as TraceEvent;
    const line = JSON.stringify(event) + "\n";
    const bytes = Buffer.byteLength(line);
    this.buf.push(line);
    this.bufBytes += bytes;
    this.offsets.push(this.offsets[this.offsets.length - 1] + bytes);
    if (this.bufBytes >= IO_CHUNK) this.flush();
    return event;
  }

  flush(): void {
    if (!this.buf.length) return;
    const data = Buffer.from(this.buf.join(""));
    this.buf = [];
    this.bufBytes = 0;
    let done = 0;
    while (done < data.length) done += fs.writeSync(this.fd, data, done, data.length - done, this.pos + done);
    this.pos += data.length;
  }
}

/** Every line of a file, read in pieces. */
function eachLine(file: string, fn: (line: string) => void): void {
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.alloc(IO_CHUNK);
    let rest: Buffer = Buffer.alloc(0);
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      let data: Buffer = rest.length ? Buffer.concat([rest, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      let at = 0;
      for (;;) {
        const nl = data.indexOf(0x0a, at);
        if (nl < 0) break;
        if (nl > at) fn(data.subarray(at, nl).toString("utf8"));
        at = nl + 1;
      }
      rest = Buffer.from(data.subarray(at));
    }
    if (rest.length) fn(rest.toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

/** Where each line of a file starts, then the file's size. Null when the last line is not whole. */
function lineOffsets(file: string): number[] | null {
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.alloc(IO_CHUNK);
    const offsets = [0];
    let pos = 0;
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (n <= 0) break;
      let at = 0;
      for (;;) {
        const nl = chunk.subarray(0, n).indexOf(0x0a, at);
        if (nl < 0) break;
        offsets.push(pos + nl + 1);
        at = nl + 1;
      }
      pos += n;
    }
    return offsets[offsets.length - 1] === pos ? offsets : null;
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether the first `bytes` bytes of two files are the same. */
function samePrefix(a: string, b: string, bytes: number): boolean {
  let fa: number | null = null;
  let fb: number | null = null;
  try {
    fa = fs.openSync(a, "r");
    fb = fs.openSync(b, "r");
    const ca = Buffer.alloc(Math.min(IO_CHUNK, Math.max(1, bytes)));
    const cb = Buffer.alloc(ca.length);
    let pos = 0;
    while (pos < bytes) {
      const want = Math.min(ca.length, bytes - pos);
      const na = fs.readSync(fa, ca, 0, want, pos);
      const nb = fs.readSync(fb, cb, 0, want, pos);
      if (na !== want || nb !== want || ca.compare(cb, 0, want, 0, want) !== 0) return false;
      pos += want;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fa !== null) fs.closeSync(fa);
    if (fb !== null) fs.closeSync(fb);
  }
}

export class TraceStore {
  private readonly dir: string;
  private cache = new Map<string, Entry>();
  private redaction: { at: number; redactor: Redactor } | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: TraceStoreDeps) {
    this.dir = path.join(deps.swarmDir, "traces");
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private runDir(id: string): string {
    return path.join(this.dir, id);
  }

  private eventsFile(id: string): string {
    return path.join(this.runDir(id), "events.jsonl");
  }

  /** Follow the running runs (so their events carry the time they were seen) and apply retention now and then. */
  start(intervalMs = 2000): void {
    if (this.timer) return;
    let ticks = 0;
    this.timer = setInterval(() => {
      for (const r of this.deps.allRuns()) if (!ended(r)) this.safeSync(r.id);
      if (++ticks % Math.max(1, Math.round(3_600_000 / intervalMs)) === 0) this.sweep();
    }, intervalMs);
    this.timer.unref();
    this.sweep();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private safeSync(id: string): Entry | null {
    try {
      return this.sync(id);
    } catch {
      return null;
    }
  }

  /** Record what a run was launched with. The prompt is stored redacted. */
  recordLaunch(runId: string, launch: LaunchInfo): void {
    if (!RUN_ID_RE.test(runId)) return;
    try {
      const r = this.redactor();
      fs.mkdirSync(this.runDir(runId), { recursive: true });
      const body: LaunchInfo = { ...(launch.prompt !== undefined ? { prompt: r.text(launch.prompt) } : {}), ...(launch.tools ? { tools: launch.tools } : {}), ...(launch.connectors ? { connectors: launch.connectors } : {}) };
      fs.writeFileSync(path.join(this.runDir(runId), "launch.json"), JSON.stringify(body));
    } catch {
      /* the trace is then without its launch details */
    }
  }

  /** The run ended: bring its trace to the end. */
  runEnded(runId: string): void {
    this.safeSync(runId);
    this.sweep();
  }

  /**
   * Events after `after`, at most `limit` and about `maxBytes` (always at
   * least one when there is one). Null for an unknown run. Throws when the
   * trace cannot be stored or read (the traces directory is not writable).
   */
  read(runId: string, after = 0, limit = 2000, maxBytes = PAGE_MAX_BYTES): TracePage | null {
    const run = this.deps.getRun(runId);
    if (!run) return null;
    const e = this.sync(runId);
    if (!e) return null;
    const count = countOf(e);
    const from = Math.min(count, Math.max(0, Math.floor(after)));
    let to = Math.min(count, from + Math.max(1, Math.floor(limit)));
    if (to > from + 1 && e.offsets[to] - e.offsets[from] > maxBytes) {
      // The last event that still fits.
      let lo = from + 1;
      let hi = to;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (e.offsets[mid] - e.offsets[from] <= maxBytes) lo = mid;
        else hi = mid - 1;
      }
      to = lo;
    }
    const events = this.readEvents(runId, e, from, to);
    return { ...this.snapshot(run, e), events, more: to < count };
  }

  /** The state of a run's trace without its events. Null for an unknown run. */
  state(runId: string): TraceSnapshot | null {
    const run = this.deps.getRun(runId);
    if (!run) return null;
    const e = this.sync(runId);
    return e ? this.snapshot(run, e) : null;
  }

  private readEvents(runId: string, e: Entry, from: number, to: number): TraceEvent[] {
    if (to <= from) return [];
    const start = e.offsets[from];
    const buf = Buffer.alloc(e.offsets[to] - start);
    const fd = fs.openSync(this.eventsFile(runId), "r");
    try {
      let done = 0;
      while (done < buf.length) {
        const n = fs.readSync(fd, buf, done, buf.length - done, start + done);
        if (n <= 0) throw new Error("the stored trace is shorter than its index");
        done += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    const out: TraceEvent[] = [];
    for (let i = from; i < to; i++) out.push(JSON.parse(buf.toString("utf8", e.offsets[i] - start, e.offsets[i + 1] - start - 1)) as TraceEvent);
    return out;
  }

  private snapshot(run: TracedRun, e: Entry): TraceSnapshot {
    return { runId: run.id, epoch: e.epoch, lastSeq: countOf(e), live: !e.final, final: e.final };
  }

  /** Add an event that does not come from the log (a human request or response, a server annotation). */
  append(runId: string, body: TraceEventBody): TraceEvent | null {
    const e = this.sync(runId);
    if (!e) return null;
    const pending = { ...(this.redactor().value(body) as TraceEventBody), ts: new Date(this.now()).toISOString(), tsSource: "observed", external: true } as PendingTraceEvent;
    return this.appendEvents(runId, e, [pending])[0];
  }

  /** A payload stored whole, by the `blobRef` of its event. */
  blob(runId: string, ref: string): TraceBlob | null {
    if (!RUN_ID_RE.test(runId) || !/^\d{1,9}$/.test(ref) || !this.deps.getRun(runId)) return null;
    this.safeSync(runId);
    try {
      const b = JSON.parse(fs.readFileSync(path.join(this.runDir(runId), "blobs", `${ref}.json`), "utf8"));
      let value: unknown = b.text;
      if (b.json && !b.truncated) {
        try {
          value = JSON.parse(b.text);
        } catch {
          /* kept as text */
        }
      }
      return { ref, size: b.size, truncated: !!b.truncated, value };
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Redaction
  // -------------------------------------------------------------------------

  /** Every secret value the config can resolve now (named secrets, what the connectors fill in, the credentials of the harness's entries of the servers it provides, the server's own token). */
  private secretValues(): string[] {
    const values = new Set<string>();
    const root = path.dirname(this.deps.swarmDir);
    const cfg = this.deps.config();
    if (cfg) {
      for (const ref of Object.values(cfg.secrets ?? {})) {
        try {
          values.add(resolveSecretRef(ref, { root }));
        } catch {
          /* not set on this machine: nothing to find */
        }
      }
      for (const [id, c] of Object.entries(cfg.connectors ?? {})) {
        try {
          for (const v of resolveMcpServer(id, c, cfg, { root }).secretValues) values.add(v);
        } catch {
          /* a reference that cannot be read */
        }
      }
      try {
        for (const v of this.deps.harnessSecrets?.(cfg) ?? []) values.add(v);
      } catch {
        /* the harness's configuration cannot be read: nothing of it was given to a run either */
      }
    }
    const token = readServerToken(root);
    if (token) values.add(token);
    return [...values].filter((v) => v.length >= MIN_SECRET_LENGTH);
  }

  /** The redactor for what is written now. A running run asks again for every payload, so a secret added while it runs is taken out from then on. */
  private redactor(): Redactor {
    const now = this.now();
    if (this.redaction && now - this.redaction.at < SECRETS_TTL_MS && now >= this.redaction.at) return this.redaction.redactor;
    const values = this.secretValues();
    this.redaction = { at: now, redactor: makeRedactor((s) => redact(s, values)) };
    return this.redaction.redactor;
  }

  /**
   * The redactor of this moment, for what the server shows of a run beside
   * its trace (the log views): the same secrets and the same masks.
   */
  logRedactor(): Redactor {
    return this.redactor();
  }

  /**
   * The config changed (a secret or a connector may have been added): resolve
   * the secret values again, and build the traces of the running runs again
   * from their logs, so what they stored before the change is redacted too.
   */
  invalidateSecrets(): void {
    this.redaction = null;
    for (const [id, e] of this.cache) if (!e.final) this.cache.delete(id);
  }

  // -------------------------------------------------------------------------
  // Building
  // -------------------------------------------------------------------------

  private newBuilder(run: TracedRun, entry: { blobSeq: number }, harness: HarnessAdapter): TraceBuilder {
    const cfg = this.deps.config();
    let prices: ReturnType<HarnessAdapter["models"]>["prices"] = {};
    try {
      prices = harness.models(cfg).prices;
    } catch {
      /* no price table */
    }
    let launch: LaunchInfo | undefined;
    try {
      launch = JSON.parse(fs.readFileSync(path.join(this.runDir(run.id), "launch.json"), "utf8"));
    } catch {
      /* a run from before traces */
    }
    const saveBlob = (whole: string, json: boolean): string | undefined => {
      const ref = String(++entry.blobSeq);
      try {
        const dir = path.join(this.runDir(run.id), "blobs");
        fs.mkdirSync(dir, { recursive: true });
        const truncated = whole.length > BLOB_MAX_CHARS;
        fs.writeFileSync(path.join(dir, `${ref}.json`), JSON.stringify({ json, size: Buffer.byteLength(whole), truncated, text: truncated ? whole.slice(0, BLOB_MAX_CHARS) : whole }));
        return ref;
      } catch {
        return undefined;
      }
    };
    return new TraceBuilder({
      run: { ...run, harness: run.harness ?? harness.id },
      ...(launch ? { launch } : {}),
      usageScope: harness.usageScope ?? "message",
      reportsCost: harness.capabilities.reportsCost,
      // A tool of a server the harness provides is shown under the connector that names it, like any other.
      parseToolId: (name) => connectorTool(harness, cfg?.connectors ?? {}, name),
      // Looked up by the model's exact name only: the `default` entry is for a harness whose model the engine does not know.
      priceFor: (model) => (model && Object.hasOwn(prices, model) ? prices[model] : harness.capabilities.reportsCost ? undefined : priceFor(prices, model)),
      payload: (value): Payload => payloadMaker(this.redactor(), saveBlob)(value),
      text: (s) => this.redactor().text(s),
    });
  }

  private endInfo(run: TracedRun) {
    return { status: run.status, ...(run.endReason ? { reason: run.endReason } : {}), ...(run.endedAt ? { endedAt: run.endedAt } : {}), ...(run.usage ? { usage: run.usage } : {}) };
  }

  private statLog(run: TracedRun): { size: number; mtimeMs: number } {
    try {
      const st = fs.statSync(run.logFile);
      return { size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      return { size: 0, mtimeMs: 0 };
    }
  }

  /** Bring the trace of a run up to date with its log. Null for an unknown run. */
  private sync(runId: string): Entry | null {
    if (!RUN_ID_RE.test(runId)) return null;
    const run = this.deps.getRun(runId);
    if (!run) return null;
    let e = this.cache.get(runId) ?? this.load(runId);
    const log = this.statLog(run);
    if (e && e.final && e.status === run.status && e.logSize === log.size && e.logMtimeMs === log.mtimeMs) {
      e.touched = this.now();
      this.cache.set(runId, e);
      return e;
    }
    if (e && e.builder && !e.final && log.size >= e.offset) {
      try {
        this.advance(run, e, log);
      } catch (err) {
        // Half an advance cannot be taken back: the next read builds the trace again from the log.
        this.cache.delete(runId);
        throw err;
      }
    } else e = this.rebuild(run, e, log);
    e.touched = this.now();
    this.cache.set(runId, e);
    this.evict();
    return e;
  }

  private evict(): void {
    if (this.cache.size <= CACHE_MAX) return;
    const idle = [...this.cache.entries()].filter(([, e]) => e.final).sort((a, b) => a[1].touched - b[1].touched);
    for (const [id] of idle.slice(0, this.cache.size - CACHE_MAX)) this.cache.delete(id);
  }

  /** The time of a line: the harness's own, else the one given. Never before the line above it. */
  private lineTime(events: RunEvent[], fallback: LineTime, entry: { lastTs: string }): LineTime {
    const own = events.find((x) => typeof x.ts === "string" && Number.isFinite(Date.parse(x.ts as string)))?.ts;
    let at: LineTime = own ? { ts: new Date(Date.parse(own)).toISOString(), source: "harness" } : fallback;
    if (at.source !== "harness" && at.ts < entry.lastTs) at = { ts: entry.lastTs, source: at.source };
    if (at.ts > entry.lastTs) entry.lastTs = at.ts;
    return at;
  }

  /** Write events at the end of a stored trace. */
  private appendEvents(runId: string, e: Entry, pending: PendingTraceEvent[]): TraceEvent[] {
    const out: TraceEvent[] = [];
    if (pending.length) {
      const fd = fs.openSync(this.eventsFile(runId), "r+");
      try {
        // Whatever is after the last event the index knows is not part of the trace.
        fs.ftruncateSync(fd, e.offsets[e.offsets.length - 1]);
        const w = new EventWriter(fd, e.offsets);
        for (const p of pending) out.push(w.add(p));
        w.flush();
      } finally {
        fs.closeSync(fd);
      }
    }
    fs.writeFileSync(path.join(this.runDir(runId), "meta.json"), JSON.stringify(this.meta(e)));
    return out;
  }

  /** Parse the bytes added to a running run's log since the last read. */
  private advance(run: TracedRun, e: Entry, log: { size: number; mtimeMs: number }): void {
    const harness = this.deps.harnessOf(run);
    const builder = e.builder as TraceBuilder;
    const over = ended(run);
    let chunk = Buffer.alloc(0);
    if (log.size > e.offset) {
      try {
        const fd = fs.openSync(run.logFile, "r");
        try {
          chunk = Buffer.alloc(log.size - e.offset);
          const n = fs.readSync(fd, chunk, 0, chunk.length, e.offset);
          chunk = chunk.subarray(0, n);
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        chunk = Buffer.alloc(0);
      }
    }
    const nowIso = new Date(this.now()).toISOString();
    const seenNow: string[] = [];
    let at = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, at);
      // A last line without its newline is still being written — unless the run is over.
      if (nl < 0 && (!over || at >= chunk.length)) break;
      const end = nl < 0 ? chunk.length : nl;
      const events = harness.parseLine(chunk.subarray(at, end).toString("utf8"));
      const time = this.lineTime(events, { ts: nowIso, source: "observed" }, e);
      builder.pushLine(++e.lineNo, events, time);
      if (time.source === "observed" && events.length) seenNow.push(JSON.stringify([e.lineNo, Date.parse(time.ts)]));
      at = nl < 0 ? chunk.length : nl + 1;
    }
    e.offset += at;
    if (seenNow.length) {
      try {
        fs.mkdirSync(this.runDir(run.id), { recursive: true });
        fs.appendFileSync(path.join(this.runDir(run.id), "times.jsonl"), seenNow.join("\n") + "\n");
      } catch {
        /* a rebuild then estimates these lines */
      }
    }
    if (over) builder.finish(this.endInfo(run), { ts: run.endedAt ?? nowIso, source: "observed" });
    const fresh = builder.flush();
    e.logSize = log.size;
    e.logMtimeMs = log.mtimeMs;
    e.status = run.status;
    if (over) {
      e.final = true;
      e.builder = undefined;
    }
    this.appendEvents(run.id, e, fresh);
  }

  /** Build the trace from the whole log: the backfill, and what a restart in the middle of a run does. */
  private rebuild(run: TracedRun, prev: Entry | null | undefined, log: { size: number; mtimeMs: number }): Entry {
    const harness = this.deps.harnessOf(run);
    const over = ended(run);
    const dir = this.runDir(run.id);
    const file = this.eventsFile(run.id);
    let raw = Buffer.alloc(0);
    try {
      raw = fs.readFileSync(run.logFile);
    } catch {
      /* no log: the trace is the run's start and end */
    }
    // Times seen while the run was followed live are kept; so are the events the server added itself.
    const seen = new Map<number, LineTime>();
    try {
      eachLine(path.join(dir, "times.jsonl"), (l) => {
        const [line, ms] = JSON.parse(l) as [number, number];
        if (Number.isInteger(line) && Number.isFinite(ms)) seen.set(line, { ts: new Date(ms).toISOString(), source: "observed" });
      });
    } catch {
      /* never followed live */
    }
    const external: PendingTraceEvent[] = [];
    try {
      eachLine(file, (l) => {
        if (!l.includes('"external":true')) return;
        try {
          const { seq: _seq, ...body } = JSON.parse(l) as TraceEvent;
          if (body.external) external.push(body as PendingTraceEvent);
        } catch {
          /* a line cut short */
        }
      });
    } catch {
      /* no stored trace */
    }
    // The epoch of a stored trace that cannot be read any more still counts: readers of it must start over.
    let storedEpoch = prev?.epoch ?? 0;
    if (!prev) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")) as Meta;
        if (Number.isInteger(m.epoch) && m.epoch > 0) storedEpoch = m.epoch;
      } catch {
        /* none */
      }
    }

    const e: Entry = { offsets: [0], epoch: 1, offset: 0, lineNo: 0, lastTs: run.startedAt, logSize: log.size, logMtimeMs: log.mtimeMs, final: false, status: run.status, blobSeq: 0, touched: this.now() };
    const builder = this.newBuilder(run, e, harness);
    const start = Date.parse(run.startedAt);
    const endMs = run.endedAt ? Date.parse(run.endedAt) : over ? log.mtimeMs || this.now() : this.now();
    const span = Number.isFinite(start) && Number.isFinite(endMs) && endMs > start ? endMs - start : 0;
    const total = raw.length || 1;

    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `events.${process.pid}.tmp`);
    const fd = fs.openSync(tmp, "w");
    try {
      const w = new EventWriter(fd, e.offsets);
      // The server's own events go back in by time, before the first log event that is later.
      let xi = 0;
      const put = (batch: PendingTraceEvent[]): void => {
        for (const b of batch) {
          while (xi < external.length && b.type !== "run.started" && b.ts > external[xi].ts) w.add(external[xi++]);
          w.add(b);
        }
      };
      let at = 0;
      for (;;) {
        const nl = raw.indexOf(0x0a, at);
        if (nl < 0 && (!over || at >= raw.length)) break;
        const end = nl < 0 ? raw.length : nl;
        const events = harness.parseLine(raw.subarray(at, end).toString("utf8"));
        const lineNo = ++e.lineNo;
        const estimated: LineTime = { ts: new Date((Number.isFinite(start) ? start : this.now()) + Math.round((span * end) / total)).toISOString(), source: "estimated" };
        builder.pushLine(lineNo, events, this.lineTime(events, seen.get(lineNo) ?? estimated, e));
        at = nl < 0 ? raw.length : nl + 1;
        // A long log is written out as it is read: the trace is never whole in memory.
        if (builder.pending >= REBUILD_BATCH) put(builder.take());
      }
      e.offset = at;
      if (over) builder.finish(this.endInfo(run), { ts: run.endedAt ?? new Date(endMs).toISOString(), source: "observed" });
      put(builder.flush());
      while (xi < external.length) w.add(external[xi++]);
      w.flush();
    } catch (err) {
      fs.closeSync(fd);
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    fs.closeSync(fd);
    if (over) e.final = true;
    else e.builder = builder;

    // What was handed out before must still be the beginning of the stream; otherwise readers start over.
    if (prev) {
      const before = prev.offsets[prev.offsets.length - 1];
      e.epoch = before <= e.offsets[e.offsets.length - 1] && samePrefix(file, tmp, before) ? prev.epoch : prev.epoch + 1;
    } else e.epoch = storedEpoch + 1;
    fs.renameSync(tmp, file);
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(this.meta(e)));
    return e;
  }

  // -------------------------------------------------------------------------
  // Files
  // -------------------------------------------------------------------------

  private meta(e: Entry): Meta {
    return { v: 1, epoch: e.epoch, logSize: e.logSize, logMtimeMs: e.logMtimeMs, final: e.final, status: e.status, lastSeq: countOf(e), size: e.offsets[e.offsets.length - 1] };
  }

  /** The index of a stored trace, without the state needed to continue it (a running run is built again from its log). */
  private load(runId: string): Entry | null {
    try {
      const dir = this.runDir(runId);
      const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")) as Meta;
      if (meta.v !== 1) return null;
      const offsets = lineOffsets(this.eventsFile(runId));
      // A file cut short (a crash while it was written) is not trusted.
      if (!offsets || offsets.length - 1 !== meta.lastSeq || (meta.size !== undefined && meta.size !== offsets[offsets.length - 1])) return null;
      return { offsets, epoch: meta.epoch, offset: 0, lineNo: 0, lastTs: "", logSize: meta.logSize, logMtimeMs: meta.logMtimeMs, final: meta.final, status: meta.status, blobSeq: 0, touched: this.now() };
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Retention
  // -------------------------------------------------------------------------

  /**
   * Remove stored traces beyond the configured bounds (`runs.traces`): those
   * of runs that are no longer on record, of runs older than `maxAgeDays`,
   * and all but the newest `maxRuns`. A running run's trace is never removed.
   * Returns the ids removed.
   */
  sweep(): string[] {
    const cfg = this.deps.config()?.runs?.traces;
    const maxRuns = cfg?.maxRuns ?? DEFAULT_TRACE_MAX_RUNS;
    const maxAgeDays = cfg?.maxAgeDays ?? DEFAULT_TRACE_MAX_AGE_DAYS;
    let stored: string[];
    try {
      stored = fs.readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return [];
    }
    const runs = new Map(this.deps.allRuns().map((r) => [r.id, r]));
    const newest = [...runs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map((r) => r.id);
    const keep = new Set(newest.slice(0, maxRuns));
    const cutoff = maxAgeDays > 0 ? this.now() - maxAgeDays * 86_400_000 : -Infinity;
    const removed: string[] = [];
    for (const id of stored) {
      const run = runs.get(id);
      const running = !!run && !ended(run);
      const old = !!run && Date.parse(run.endedAt ?? run.startedAt) < cutoff;
      if (running || (run && keep.has(id) && !old)) continue;
      try {
        fs.rmSync(this.runDir(id), { recursive: true, force: true });
        this.cache.delete(id);
        removed.push(id);
      } catch {
        /* next sweep */
      }
    }
    return removed;
  }
}
