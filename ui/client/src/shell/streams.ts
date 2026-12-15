/**
 * The page's server-sent event streams, within what a browser allows.
 *
 * Over HTTP/1.1 a browser keeps at most six connections to one origin, and
 * an EventSource holds one for as long as it is open. The lists (work items,
 * pull requests, reviews, each module's data) and the trace of the run on
 * screen are each a stream; opened without a limit they take every
 * connection, and then nothing else gets through: no API call answers, no
 * chunk loads, a reload hangs until a stream times out.
 *
 * So every stream is opened through here, and at most STREAM_BUDGET are open
 * at once — the rest of the connections stay free for requests. A stream
 * over the budget is not opened: the caller is told the way a failed stream
 * tells it (its `onerror`), and does what it does then — it polls. A stream
 * that matters more (the trace the person is looking at) takes the place of
 * the newest one that matters less, which is closed and told the same way.
 *
 * `sources` is the registry of one page; tests make their own.
 */

/** How many streams a page keeps open: six connections, two of them left for requests. */
export const STREAM_BUDGET = 4;

/** What matters more wins a place: the run on screen, then the work items, then the other lists. */
export type StreamRank = "list" | "work" | "run";
const RANK: Record<StreamRank, number> = { list: 0, work: 1, run: 2 };

/** As much of an EventSource as the registry needs. */
export interface SourceLike {
  close(): void;
  onerror: ((this: never, ev: never) => unknown) | null;
  addEventListener?(type: string, fn: (ev: unknown) => void): void;
  readonly readyState?: number;
}

interface Held<S extends SourceLike> {
  source: S;
  rank: number;
  release(): void;
}

export class StreamBudget<S extends SourceLike = EventSource> {
  private held: Held<S>[] = [];

  constructor(
    private readonly make: (url: string) => S,
    readonly budget = STREAM_BUDGET,
  ) {}

  /** How many streams are open. */
  get open(): number {
    return this.held.length;
  }

  /** Close every stream and tell each caller as a failed stream is told (it polls from then on). */
  closeAll(): void {
    for (const h of [...this.held]) this.drop(h);
  }

  private drop(h: Held<S>): void {
    const { source } = h;
    h.release();
    source.close();
    try {
      (source.onerror as ((ev: unknown) => unknown) | null)?.call(source, { type: "error" });
    } catch {
      /* the caller's handler failed: its stream is closed either way */
    }
  }

  /**
   * Open a stream, or throw when the budget is spent on streams that matter
   * at least as much. The source is the browser's own; closing it gives its
   * place back.
   */
  acquire(url: string, rank: StreamRank = "list"): S {
    const r = RANK[rank];
    if (this.held.length >= this.budget) {
      // The newest of the least important, when it matters less than this one.
      let victim: Held<S> | undefined;
      for (const h of this.held) if (h.rank < r && (!victim || h.rank <= victim.rank)) victim = h;
      if (!victim) throw new Error("too many live streams are open on this page: this one is polled instead");
      // Told as a failed stream is told: the caller falls back to polling.
      this.drop(victim);
    }
    const source = this.make(url);
    const entry: Held<S> = {
      source,
      rank: r,
      release: () => {
        this.held = this.held.filter((h) => h !== entry);
      },
    };
    this.held.push(entry);
    const close = source.close.bind(source);
    source.close = () => {
      entry.release();
      close();
    };
    // A stream the browser gave up on (readyState CLOSED) holds no connection.
    source.addEventListener?.("error", () => {
      if (source.readyState === 2) entry.release();
    });
    return source;
  }
}

let page: StreamBudget<EventSource> | null = null;

/** Open an EventSource within the page's budget. Throws when it may not be opened (the caller polls). */
export function openEventSource(url: string, rank: StreamRank = "list"): EventSource {
  if (!page) {
    const made = new StreamBudget<EventSource>((u) => new EventSource(u));
    page = made;
    // A page the browser keeps for the Back button (after a reload or a link to another address) would keep its
    // streams, and so its connections: two such pages and the one on screen cannot reach the server any more.
    if (typeof window !== "undefined") window.addEventListener("pagehide", () => made.closeAll());
  }
  return page.acquire(url, rank);
}
