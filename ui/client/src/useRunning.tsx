import { trackerName } from "./appConfig";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { BASE } from "./api";
import type { Stage } from "./types";
import { agentNameOf, useAppConfig, useStageAgent } from "./appConfig";

/** GET /api/running — feature keys with something running right now. */
export interface RunningSnapshot {
  steps: string[];
  asking: string[];
  directives: string[];
  trackerSync: string[];
  /** On-demand test rounds (Run Tests on an open PR). */
  testing: string[];
}

const EMPTY: RunningSnapshot = { steps: [], asking: [], directives: [], trackerSync: [], testing: [] };
const POLL_MS = 3000;
/** How long an optimistic "running" mark lasts without server confirmation. */
const OPTIMISTIC_MS = 10_000;

export interface RunState {
  step: boolean;
  asking: boolean;
  acting: boolean;
  syncing: boolean;
  testing: boolean;
}

export interface RunningApi {
  stateFor: (key: string) => RunState;
  /** Mark a key as running a step until the server confirms or 10s pass. */
  markStep: (key: string) => void;
  /** Re-poll now (call right after trigger/ask/instruct/claim/close). */
  poke: () => void;
  /** Jump to this feature's live run in the Agents tab (optional). */
  openRunFor?: (featureKey: string) => void;
}

async function fetchRunning(): Promise<RunningSnapshot> {
  const res = await fetch(`${BASE}/api/running`);
  if (res.status === 404) return EMPTY;
  if (!res.ok) throw new Error(String(res.status));
  const b = (await res.json()) as Partial<RunningSnapshot>;
  const arr = (x: unknown) => (Array.isArray(x) ? (x as string[]) : []);
  return {
    steps: arr(b.steps),
    asking: arr(b.asking),
    directives: arr(b.directives),
    trackerSync: arr(b.trackerSync),
    testing: arr(b.testing),
  };
}

export function useRunningPoller(): RunningApi {
  const [snap, setSnap] = useState<RunningSnapshot>(EMPTY);
  const [optimistic, setOptimistic] = useState<Record<string, number>>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const poll = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    fetchRunning()
      .then((s) => {
        setSnap(s);
        // Server confirmed → the optimistic mark is no longer needed.
        setOptimistic((o) => {
          const confirmed = Object.keys(o).filter((k) => s.steps.includes(k));
          if (confirmed.length === 0) return o;
          const n = { ...o };
          confirmed.forEach((k) => delete n[k]);
          return n;
        });
      })
      .catch(() => {
        /* offline: keep last snapshot */
      })
      .finally(() => {
        timer.current = setTimeout(poll, POLL_MS);
      });
  }, []);

  useEffect(() => {
    poll();
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [poll]);

  // Expire optimistic marks after 10s.
  useEffect(() => {
    const keys = Object.keys(optimistic);
    if (keys.length === 0) return;
    const next = Math.min(...keys.map((k) => optimistic[k])) - Date.now();
    const t = setTimeout(() => {
      const now = Date.now();
      setOptimistic((o) => Object.fromEntries(Object.entries(o).filter(([, exp]) => exp > now)));
    }, Math.max(0, next) + 50);
    return () => clearTimeout(t);
  }, [optimistic]);

  const markStep = useCallback((key: string) => {
    setOptimistic((o) => ({ ...o, [key]: Date.now() + OPTIMISTIC_MS }));
  }, []);

  const stateFor = useCallback(
    (key: string): RunState => ({
      step: snap.steps.includes(key) || (optimistic[key] ?? 0) > Date.now(),
      asking: snap.asking.includes(key),
      acting: snap.directives.includes(key),
      syncing: snap.trackerSync.includes(key),
      testing: snap.testing.includes(key),
    }),
    [snap, optimistic],
  );

  return { stateFor, markStep, poke: poll };
}

const IDLE: RunState = { step: false, asking: false, acting: false, syncing: false, testing: false };
export const RunningContext = createContext<RunningApi>({ stateFor: () => IDLE, markStep: () => {}, poke: () => {} });

export function useRunState(key: string): RunState {
  return useContext(RunningContext).stateFor(key);
}

/** "● <Agent> Running…" etc. Renders nothing when idle. */
export function RunningChips({ featureKey, stage }: { featureKey: string; stage: Stage }) {
  const st = useRunState(featureKey);
  const { openRunFor } = useContext(RunningContext);
  const cfg = useAppConfig();
  const agent = agentNameOf(cfg, useStageAgent(stage)) || null;
  const tester = agentNameOf(cfg, cfg.onDemandAgent, "Test");
  return (
    <>
      {st.step &&
        (openRunFor ? (
          <button
            className="pill run-chip run-chip-step pr-chip-btn"
            onClick={(e) => {
              e.stopPropagation();
              openRunFor(featureKey);
            }}
            title="Open this run's live log in the Agents tab"
          >
            ● {agent ?? "Agent"} Running… ↗
          </button>
        ) : (
          <span className="pill run-chip run-chip-step">● {agent ?? "Agent"} Running…</span>
        ))}
      {st.asking && <span className="pill run-chip">● Answering…</span>}
      {st.acting && <span className="pill run-chip">● Acting…</span>}
      {st.syncing && <span className="pill run-chip run-chip-sync">⟳ Syncing {trackerName()}…</span>}
      {st.testing && <span className="pill run-chip run-chip-step">● {tester} Running…</span>}
    </>
  );
}
