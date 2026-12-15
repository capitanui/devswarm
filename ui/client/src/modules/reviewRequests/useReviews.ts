import { useCallback, useEffect, useRef, useState } from "react";
import {
  PR_REVIEWS_API,
  ReviewsUnavailable,
  askAboutPr,
  retryAsk,
  fetchReviews,
  openReviewsStream,
  patchFinding,
  postReview,
  refreshReviews,
  runReview,
  type PrId,
  type ReviewDraft,
  type ReviewEvent,
  type ReviewFinding,
  type ReviewsPayload,
} from "./reviewTypes";
import type { ConnState } from "../../useSwarm";

const POLL_MS = 15000;
const EMPTY: ReviewsPayload = { snapshot: { prs: [] }, drafts: [] };

export interface ReviewsData extends ReviewsPayload {
  conn: ConnState;
  available: boolean | null;
  error: string | null;
  refresh: () => void;
  sync: () => Promise<void>;
  review: (prId: PrId) => Promise<void>;
  patch: (prId: PrId, fid: string, p: Partial<Pick<ReviewFinding, "selected" | "body" | "title">>) => Promise<void>;
  post: (prId: PrId, body: { event: ReviewEvent; body?: string; forceApprove?: boolean }) => Promise<void>;
  ask: (prId: PrId, question: string) => Promise<void>;
  retryQuestion: (prId: PrId, qid: string) => Promise<void>;
}

/** One review section's data; `api` picks the section (default: review requests). */
export function useReviews(api: string = PR_REVIEWS_API, reviewerName = "PrReviewer", enabled = true): ReviewsData {
  const [data, setData] = useState<ReviewsPayload>(EMPTY);
  const [conn, setConn] = useState<ConnState>("connecting");
  const [available, setAvailable] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const ingest = useCallback((next: ReviewsPayload) => {
    setData(next);
    setAvailable(true);
    setError(null);
  }, []);

  const refresh = useCallback(() => {
    if (!enabled) return; // the section's module is off on this server
    fetchReviews(api)
      .then(ingest)
      .catch((e) => {
        if (e instanceof ReviewsUnavailable) setAvailable(false);
        else {
          setError((e as Error).message);
          setConn((c) => (c === "live" ? c : "error"));
        }
      });
  }, [ingest, enabled]);

  const startPolling = useCallback(() => {
    if (pollTimer.current) return;
    setConn("polling");
    refresh();
    pollTimer.current = setInterval(refresh, POLL_MS);
  }, [refresh]);

  useEffect(() => {
    if (!enabled) return;
    refresh();
    let dropped = false;
    const dispose = openReviewsStream(
      (next) => {
        if (pollTimer.current) {
          clearInterval(pollTimer.current);
          pollTimer.current = null;
        }
        setConn("live");
        ingest(next);
      },
      () => setConn("live"),
      () => {
        if (!dropped) {
          dropped = true;
          startPolling();
        }
      },
      api,
    );
    return () => {
      dispose();
      if (pollTimer.current) clearInterval(pollTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  const patchDraft = (prId: PrId, fn: (d: ReviewDraft) => ReviewDraft) =>
    setData((d) => ({ ...d, drafts: d.drafts.map((x) => (x.prId === prId ? fn(x) : x)) }));

  const sync = useCallback(async () => {
    setData((d) => ({ ...d, snapshot: { ...d.snapshot, syncRequestedAt: new Date().toISOString() } }));
    try {
      await refreshReviews(api);
    } finally {
      setTimeout(refresh, 800);
    }
  }, [refresh]);

  const review = useCallback(
    async (prId: PrId) => {
      // Optimistic: show "Reviewing…" at once (placeholder draft if none yet).
      setData((d) => {
        const has = d.drafts.some((x) => x.prId === prId);
        const now = new Date().toISOString();
        return {
          ...d,
          drafts: has
            ? d.drafts.map((x) => (x.prId === prId ? { ...x, status: "reviewing" as const, stale: false } : x))
            : [
                ...d.drafts,
                { prId, headSha: "", verdict: "comment", summary: "", findings: [], reviewedAt: now, by: reviewerName, status: "reviewing" },
              ],
        };
      });
      try {
        await runReview(prId, api);
      } finally {
        setTimeout(refresh, 800);
      }
    },
    [refresh, api, reviewerName],
  );

  const patch = useCallback(
    async (prId: PrId, fid: string, p: Partial<Pick<ReviewFinding, "selected" | "body" | "title">>) => {
      patchDraft(prId, (d) => ({ ...d, findings: d.findings.map((f) => (f.id === fid ? { ...f, ...p } : f)) }));
      try {
        await patchFinding(prId, fid, p, api);
      } catch (e) {
        refresh();
        throw e;
      }
    },
    [refresh],
  );

  const post = useCallback(
    async (prId: PrId, body: { event: ReviewEvent; body?: string; forceApprove?: boolean }) => {
      try {
        await postReview(prId, body, api);
        patchDraft(prId, (d) => ({ ...d, status: "posting" }));
      } finally {
        setTimeout(refresh, 800);
      }
    },
    [refresh],
  );

  const ask = useCallback(
    async (prId: PrId, question: string) => {
      // Optimistic: show the question as pending at once.
      const tmp = { id: `tmp${Date.now()}`, question, askedAt: new Date().toISOString(), status: "pending" as const };
      setData((d) => ({ ...d, questions: { ...(d.questions ?? {}), [prId]: [...(d.questions?.[prId] ?? []), tmp] } }));
      try {
        await askAboutPr(prId, question, api);
      } finally {
        setTimeout(refresh, 800);
      }
    },
    [refresh, api],
  );

  const retryQuestion = useCallback(
    async (prId: PrId, qid: string) => {
      try {
        await retryAsk(prId, qid, api);
      } finally {
        setTimeout(refresh, 800);
      }
    },
    [refresh, api],
  );

  return { ...data, conn, available, error, refresh, sync, review, patch, post, ask, retryQuestion };
}
