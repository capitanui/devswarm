/**
 * A review section's reviewer, started by a rule that names no request
 * (ui/server/reviews.ts → `ReviewVariant.autoReviews`).
 *
 * The section is set up as the server does it (`startReviewVariantJobs`),
 * with a stand-in for the automation runtime that keeps the starters it is
 * given, a review store in a throwaway directory and a job launcher that
 * only notes what it was asked to start. No server, no model, no network.
 *
 *   1. A section with `autoReviews`: a start without a request reviews each
 *      request the section says is due; one that cannot start is named in
 *      the log; nothing due, or nothing started, is said as the reason.
 *   2. A named request does not ask the section: it is reviewed as before,
 *      once per commit.
 *   3. A section without the hook (the core's own): a start without a
 *      request starts nothing.
 *
 * Run: npm test (or npx tsx tests/review-variant.test.ts).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { makeReviewStore, newReviewingDraft } from "../engine/reviews.ts";
import { PR_REVIEWS, startReviewVariantJobs, type ReviewApi, type ReviewDeps, type ReviewVariant } from "../ui/server/reviews.ts";
import { clearScheduled } from "../ui/server/schedule.ts";

let checks = 0;
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "review-variant-test-"));

interface Section {
  starters: Map<string, any>;
  launched: Array<{ job: string; agent?: string; label?: string; target?: unknown }>;
  log: string[];
  refuse: Set<string>;
  asked: ReviewApi[];
  store: ReturnType<typeof makeReviewStore>;
}

async function section(name: string, due: (() => string[]) | undefined): Promise<Section> {
  const s: Section = { starters: new Map(), launched: [], log: [], refuse: new Set(), asked: [], store: makeReviewStore(path.join(tmp, name)) };
  const deps: ReviewDeps = {
    spawnJob: (job, _prompt, opts) => {
      if (s.refuse.has(job)) return false;
      s.launched.push({ job, agent: opts?.agent, label: opts?.label, target: opts?.target });
      return true;
    },
    isJobRunning: () => false,
    parseInterval: () => NaN,
    log: (m) => void s.log.push(m),
    automation: { registerStarter: (id: string, st: unknown) => void s.starters.set(id, st), registerDecision: () => {}, rule: () => ({ enabled: true }) } as any,
    launchedRun: (job) => `run-of-${job}`,
  };
  const variant: ReviewVariant = {
    ...PR_REVIEWS,
    name,
    apiBase: `/api/${name}`,
    store: s.store,
    syncJob: `${name}-sync`,
    syncAgent: `${name}-sync`,
    reviewerAgent: `${name}-reviewer`,
    reviewerJobPrefix: `${name}-reviewer`,
    posterJobPrefix: `${name}-poster`,
    postDecision: undefined,
    ...(due ? { autoReviews: async (api: ReviewApi) => (s.asked.push(api), due()) } : {}),
  };
  await startReviewVariantJobs(deps, variant);
  return s;
}

const BY = { kind: "after", detail: "after the sync" };
const A = "acme/app#1";
const B = "acme/app#2";
const C = "acme/lib#7";

try {
  // 1. The section says which requests are due.
  let due: string[] = [A, B];
  const picks = await section("picks", () => due);
  const reviewer = picks.starters.get("picks-reviewer");
  same([[...picks.starters.keys()].sort(), typeof reviewer?.start], [["picks-reviewer", "picks-sync"], "function"], "a review section registers how its sync and its reviewer are started");

  same(await reviewer.start({ by: BY }), { started: true }, "started without a request, the reviewer takes what the section says is due — several requests, so no single run is named");
  same(
    [picks.launched.map((l) => [l.job, l.agent, l.label, l.target]), picks.asked.length, picks.asked[0]?.variant.name],
    [
      [
        ["picks-reviewer-acme-app-1", "picks-reviewer", "Review PR (Auto)", { type: "pr", key: A }],
        ["picks-reviewer-acme-app-2", "picks-reviewer", "Review PR (Auto)", { type: "pr", key: B }],
      ],
      1,
      "picks",
    ],
    "… one review run per due request, each for its pull request; the section was asked once, with the section's own handle",
  );

  picks.launched.length = 0;
  due = [C];
  same([await reviewer.start({ by: BY }), picks.launched.map((l) => l.job)], [{ started: true, runId: "run-of-picks-reviewer-acme-lib-7" }, ["picks-reviewer-acme-lib-7"]], "… a single due request: its run is the one the start reports");

  picks.launched.length = 0;
  picks.log.length = 0;
  due = [A, B];
  picks.refuse.add("picks-reviewer-acme-app-1");
  same([await reviewer.start({ by: BY }), picks.launched.map((l) => l.job), picks.log.filter((m) => /not started/.test(m))], [{ started: true, runId: "run-of-picks-reviewer-acme-app-2" }, ["picks-reviewer-acme-app-2"], [`picks: automatic review of ${A} not started: the reviewer could not be started`]], "… a request whose review cannot start is named in the log, and the others are still reviewed");

  picks.launched.length = 0;
  picks.log.length = 0;
  picks.refuse.clear();
  await picks.store.saveDraft(newReviewingDraft(B, "sha-b", "picks-reviewer"));
  same([await reviewer.start({ by: BY }), picks.launched.map((l) => l.job), picks.log.filter((m) => /not started/.test(m)).map((m) => m.replace(/\(.*\)$/, "(…)"))], [{ started: true, runId: "run-of-picks-reviewer-acme-app-1" }, ["picks-reviewer-acme-app-1"], [`picks: automatic review of ${B} not started: a review is already running (…)`]], "… a request that is being reviewed already is not reviewed twice");

  picks.launched.length = 0;
  due = [B];
  same([await reviewer.start({ by: BY }), picks.launched], [{ started: false, reason: "the reviewer could not be started" }, []], "… when none of the due requests could be started, the start says so");
  due = [];
  same([await reviewer.start({ by: BY }), picks.launched], [{ started: false, reason: "no request is due for a review" }, []], "… and when nothing is due, that is the reason — nothing is started");

  // 2. A named request is reviewed as before: the section is not asked.
  const askedBefore = picks.asked.length;
  due = [A, B];
  same([await reviewer.start({ by: BY, item: { kind: "review-request", key: C } }), picks.launched.map((l) => l.job), picks.asked.length - askedBefore], [{ started: true, runId: "run-of-picks-reviewer-acme-lib-7" }, ["picks-reviewer-acme-lib-7"], 0], "a rule that names a request reviews that one, whatever the section would pick");
  picks.launched.length = 0;
  await picks.store.writeSnapshot({ syncedAt: new Date().toISOString(), prs: [{ id: C, headSha: "sha-c" }] } as any);
  await picks.store.saveDraft({ ...newReviewingDraft(C, "sha-c", "picks-reviewer"), status: "ready" });
  const again = await reviewer.start({ by: BY, item: { kind: "review-request", key: C } });
  same([again.started, /already reviewed at this commit/.test(again.reason ?? ""), picks.launched], [false, true, []], "… once per commit: a request with a draft of its head is not reviewed again");

  // 3. Without the hook a start without a request starts nothing.
  const plain = await section("plain", undefined);
  same([await plain.starters.get("plain-reviewer").start({ by: BY }), plain.launched], [{ started: false, reason: "it reviews one pull request: none was named (owner/repo#number)" }, []], "a section that does not say which requests are due (the core's own) starts nothing without a named request");
  same((await plain.starters.get("plain-reviewer").start({ by: BY, item: { kind: "review-request", key: A } })).started, true, "… and reviews a named one");

  console.log(`review-variant: ok — ${checks} checks`);
} finally {
  clearScheduled();
  fs.rmSync(tmp, { recursive: true, force: true });
}
