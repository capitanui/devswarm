import { appConfigNow, statusTargetFor, type AppConfig } from "./appConfig";
import type { Feature, Intent } from "./types";
import { intakeNext, stageOf } from "./work/workflow";

/**
 * Apply an intent to a feature locally for instant UI feedback, mirroring the
 * engine's apply-intents rules. The engine remains the source of truth — we
 * refresh shortly after sending, which overwrites this optimistic state.
 *
 * The tracker write-back shown for finish/close comes from the configured
 * status map (`tracker.statusMap`, via GET /api/config), like the engine's:
 * a stage that is not mapped queues nothing.
 */
export function nowIsoLikeApply(f: Feature, intent: Intent, cfg: AppConfig = appConfigNow()): Feature {
  const now = new Date().toISOString();
  const next: Feature = { ...f, updatedAt: now };
  const l = cfg.lifecycle;
  const def = stageOf(l, f.stage);

  switch (intent.kind) {
    case "answer": {
      next.questions = f.questions.map((q) =>
        q.id === intent.questionId ? { ...q, answer: intent.answer, answeredAt: now } : q,
      );
      const allAnswered = next.questions.every((q) => q.answer);
      if (allAnswered && def?.waits === "question") {
        // Answers go back to the stage that works them in: the one the question stage names, else the one that asked.
        const asked = [...f.history].reverse().find((h) => h.to === f.stage && h.from && h.from !== f.stage)?.from;
        next.stage = def.back ?? asked ?? l.entry;
      }
      break;
    }
    case "approve": {
      const g = f.gates.find((x) => x.id === intent.gateId);
      next.gates = f.gates.map((x) =>
        x.id === intent.gateId
          ? { ...x, status: "approved" as const, note: intent.note, decidedAt: now }
          : x,
      );
      // Advance to the stage the gate guards.
      if (g && (def?.waits === "gate" || def?.waits === "signoff" || f.stage === "blocked")) {
        next.stage = g.stage;
      }
      break;
    }
    case "reject": {
      const g = f.gates.find((x) => x.id === intent.gateId);
      next.gates = f.gates.map((x) =>
        x.id === intent.gateId
          ? { ...x, status: "rejected" as const, note: intent.note, decidedAt: now }
          : x,
      );
      if (g) next.stage = g.onReject ?? def?.back ?? "blocked";
      break;
    }
    case "stop": {
      next.stage = "blocked";
      break;
    }
    case "retry": {
      if (f.stage === "failed" || f.stage === "blocked") {
        next.error = undefined;
        // Mirrors engine retryTarget: the stage before it last went failed/blocked.
        const stuck = (s?: string) => s === "failed" || s === "blocked";
        const prior = [...f.history].reverse().find((h) => stuck(h.to) && h.from && !stuck(h.from));
        next.stage = prior?.from ?? l.entry;
      }
      break;
    }
    case "trigger":
      // Mirrors engine applyTrigger: a work item in a stage that only queues work for an agent's next stage starts there at once.
      if (intakeNext(l, f.stage)) next.stage = intakeNext(l, f.stage) as string;
      break;
    case "park": {
      if (f.stage !== "backlog") {
        next.parkedFrom = f.stage;
        next.stage = "backlog";
      }
      break;
    }
    case "resume": {
      if (f.stage === "backlog") {
        next.stage = f.parkedFrom ?? l.entry;
        next.parkedFrom = undefined;
      }
      break;
    }
    case "ask": {
      next.inquiries = [
        ...(f.inquiries ?? []),
        { id: `tmp-${now}`, question: intent.question, askedAt: now, status: "pending" as const },
      ];
      break;
    }
    case "instruct": {
      next.directives = [
        ...(f.directives ?? []),
        { id: `tmp-${now}`, instruction: intent.instruction, requestedAt: now, status: "pending" as const },
      ];
      break;
    }
    case "finish": {
      // Mark done and optimistically show the queued tracker sync (the status
      // map's entry for `done`); the engine guards which stages are finishable,
      // so a refuse just reverts this.
      next.stage = "done";
      const target = statusTargetFor(cfg, "done");
      if (target && (f.issueUrl || f.issueId)) next.trackerSync = { ...target, status: "pending", queuedAt: now };
      break;
    }
    case "close": {
      // Mirrors engine applyClose: any stage → canceled/done, tracker sync queued when there's an issue.
      const to = intent.resolution === "done" ? "done" : "canceled";
      if (f.stage !== to) {
        next.stage = to;
        next.dismissed = undefined;
        next.parkedFrom = undefined;
        const target = statusTargetFor(cfg, to);
        if (target && (f.issueUrl || f.issueId)) next.trackerSync = { ...target, status: "pending", queuedAt: now };
      }
      break;
    }
    case "claim": {
      // Mirrors engine applyClaim: candidate → the first stage of the workflow + tracker assign-to-me.
      if (f.stage === "candidate") {
        next.stage = l.entry || f.stage;
        next.source = "assigned";
        next.dismissed = undefined;
        next.trackerSync = {
          ...(f.trackerSync?.status === "pending" ? f.trackerSync : {}),
          assignToMe: true,
          status: "pending",
          queuedAt: now,
        };
      }
      break;
    }
    case "dismiss": {
      if (f.stage === "candidate") next.dismissed = true;
      break;
    }
    case "move":
      // The engine checks the stage against the workflow; a refusal just reverts this.
      next.stage = intent.stage;
      break;
    case "delete":
      // Deletion removes the feature entirely; App handles the optimistic
      // removal via removeLocal(), so there's nothing to patch in place here.
      break;
  }
  return next;
}
