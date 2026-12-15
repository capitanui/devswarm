/**
 * Following a run's trace: the pages that are there (`GET …/trace?after=<seq>`),
 * then — while the run is live — the server-sent stream from the cursor
 * (`…/trace/stream?after=<seq>&epoch=<n>`). When the stream breaks, the
 * follower waits, reads what it missed from its cursor and opens the stream
 * again, so nothing is read twice and nothing is lost. Events that arrive
 * between two paints are applied together.
 *
 * Each attempt in a row waits longer than the one before (backoffMs). The
 * count starts over only when the stream has delivered a frame: a page that
 * loads, or a stream that opens, while the stream keeps breaking is not a
 * connection that works, and must not bring the wait back to a second.
 *
 * The network, the timers and the frame clock are given (FollowerDeps), so
 * this runs in a test without a browser.
 */
import { applyEvents, emptyTrace, type TraceState } from "./traceModel";
import type { TraceEvent, TracePage } from "./traceTypes";

export type Connection =
  /** Reading the pages that exist. */
  | "loading"
  /** The stream is open: events are shown as they come. */
  | "live"
  /** The stream broke; trying again. */
  | "reconnecting"
  /** The run is over and everything was read. */
  | "ended"
  /** No such run. */
  | "missing";

/** As much of an EventSource as the follower uses. */
export interface StreamLike {
  addEventListener(type: string, fn: (e: { data: string }) => void): void;
  close(): void;
  onerror: ((e: unknown) => void) | null;
  onopen: ((e: unknown) => void) | null;
}

export interface FollowerDeps {
  /** A page of events after the cursor; null when the run is not known. */
  fetchPage(runId: string, cursor: { after: number; epoch?: number }): Promise<TracePage | null>;
  openStream(url: string): StreamLike;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Call back before the next paint. */
  frame(fn: () => void): void;
}

export interface FollowerSnapshot {
  state: TraceState;
  connection: Connection;
  /** Why the last attempt failed, while reconnecting. */
  error?: string;
}

const enc = encodeURIComponent;

export function tracePageUrl(runId: string, after: number, epoch?: number): string {
  return `/api/runs/${enc(runId)}/trace?after=${after}${epoch ? `&epoch=${epoch}` : ""}`;
}
export function traceLastStepUrl(runId: string): string {
  return `/api/runs/${enc(runId)}/trace/last-step`;
}
export function traceStreamUrl(runId: string, after: number, epoch?: number): string {
  return `/api/runs/${enc(runId)}/trace/stream?after=${after}${epoch ? `&epoch=${epoch}` : ""}`;
}
export function traceBlobUrl(runId: string, ref: string): string {
  return `/api/runs/${enc(runId)}/trace/blob/${enc(ref)}`;
}

/** How long to wait before the n-th attempt in a row (0-based): 1s, 2s, 4s … at most 15s. */
export function backoffMs(attempt: number): number {
  return Math.min(15_000, 1000 * 2 ** Math.max(0, Math.min(attempt, 10)));
}

type Queued = { events: TraceEvent[]; epoch: number; live: boolean } | { reset: number } | { end: true };

export class TraceFollower {
  private state: TraceState;
  private connection: Connection = "loading";
  private error?: string;
  private stream: StreamLike | null = null;
  private timer: unknown = null;
  private queue: Queued[] = [];
  private framed = false;
  private stopped = false;
  /** Attempts in a row since the stream last delivered a frame. */
  private attempt = 0;
  /** Counts loads, so an answer that arrives after a newer load began is dropped. */
  private generation = 0;

  constructor(
    private readonly runId: string,
    private readonly deps: FollowerDeps,
    private readonly onChange: (s: FollowerSnapshot) => void,
  ) {
    this.state = emptyTrace(runId);
  }

  get snapshot(): FollowerSnapshot {
    return { state: this.state, connection: this.connection, ...(this.error ? { error: this.error } : {}) };
  }

  start(): void {
    void this.load();
  }

  stop(): void {
    this.stopped = true;
    this.stream?.close();
    this.stream = null;
    if (this.timer !== null) this.deps.clearTimeout(this.timer);
    this.timer = null;
  }

  private emit(): void {
    if (!this.stopped) this.onChange(this.snapshot);
  }

  private retry(why: string): void {
    if (this.stopped) return;
    this.stream?.close();
    this.stream = null;
    this.connection = "reconnecting";
    this.error = why;
    this.emit();
    if (this.timer !== null) this.deps.clearTimeout(this.timer);
    this.timer = this.deps.setTimeout(() => {
      this.timer = null;
      void this.load();
    }, backoffMs(this.attempt++));
  }

  /** Read what is there after the cursor, then follow the stream if the run is live. */
  private async load(): Promise<void> {
    const gen = ++this.generation;
    try {
      for (;;) {
        const page = await this.deps.fetchPage(this.runId, { after: this.state.lastSeq, ...(this.state.epoch ? { epoch: this.state.epoch } : {}) });
        if (this.stopped || gen !== this.generation) return;
        if (!page) {
          this.connection = "missing";
          this.error = undefined;
          this.emit();
          return;
        }
        // The trace was built again: what was read no longer stands.
        if (page.reset || (this.state.epoch !== 0 && page.epoch !== this.state.epoch)) this.state = emptyTrace(this.runId, page.epoch);
        this.state = applyEvents(this.state, page.events, { epoch: page.epoch, live: page.live || page.more, final: page.final && !page.more });
        this.error = undefined;
        if (!page.more) {
          if (page.final) {
            this.connection = "ended";
            this.emit();
            return;
          }
          break;
        }
        this.emit();
      }
    } catch (err) {
      if (this.stopped || gen !== this.generation) return;
      this.retry((err as Error)?.message || "the trace could not be read");
      return;
    }
    this.open();
  }

  private open(): void {
    if (this.stopped) return;
    const es = this.deps.openStream(traceStreamUrl(this.runId, this.state.lastSeq, this.state.epoch || undefined));
    this.stream = es;
    this.connection = "live";
    this.emit();
    const mine = () => this.stream === es && !this.stopped;
    // An open stream has proved nothing yet (a proxy can accept it and drop it): only a frame starts the waits over.
    es.onopen = null;
    es.addEventListener("trace", (e) => {
      if (!mine()) return;
      this.attempt = 0;
      try {
        const d = JSON.parse(e.data) as { epoch: number; events: TraceEvent[]; live: boolean };
        this.push({ events: Array.isArray(d.events) ? d.events : [], epoch: d.epoch, live: d.live });
      } catch {
        /* a frame that is not JSON: the next one, or a reconnect, makes up for it */
      }
    });
    es.addEventListener("reset", (e) => {
      if (!mine()) return;
      this.attempt = 0;
      try {
        this.push({ reset: (JSON.parse(e.data) as { epoch: number }).epoch });
      } catch {
        /* as above */
      }
    });
    es.addEventListener("end", () => {
      if (!mine()) return;
      // The server closes the stream after this: closing first keeps the browser from reconnecting.
      es.close();
      this.stream = null;
      this.push({ end: true });
    });
    es.onerror = () => {
      if (mine()) this.retry("the live stream was interrupted");
    };
  }

  private push(q: Queued): void {
    this.queue.push(q);
    if (this.framed) return;
    this.framed = true;
    this.deps.frame(() => {
      this.framed = false;
      this.flush();
    });
  }

  /** Apply everything that arrived since the last paint, in order, and tell the page once. */
  private flush(): void {
    if (this.stopped) return;
    const queue = this.queue;
    this.queue = [];
    for (const q of queue) {
      if ("reset" in q) this.state = emptyTrace(this.runId, q.reset);
      else if ("end" in q) {
        this.state = applyEvents(this.state, [], { live: false, final: true });
        this.connection = "ended";
        this.error = undefined;
      } else {
        if (this.state.epoch !== 0 && q.epoch !== this.state.epoch) this.state = emptyTrace(this.runId, q.epoch);
        this.state = applyEvents(this.state, q.events, { epoch: q.epoch, live: q.live });
        this.error = undefined;
      }
    }
    if (queue.length) this.emit();
  }
}
