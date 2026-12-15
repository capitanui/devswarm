/**
 * Who or what is starting runs right now.
 *
 * The automation runtime (./automation.ts) starts a job by calling the same
 * function a button calls; that function launches the run several calls
 * down. So the "started by" of a launch is carried by the async context, not
 * by a parameter through every layer: the runtime wraps the start in
 * `withStarter`, and the run registry reads `currentStarter()` when a launch
 * names none itself. Outside such a call a launch was asked for by a person
 * (a route, a command), or names its starter explicitly (a stage step, a
 * recovery).
 */
import { AsyncLocalStorage } from "node:async_hooks";

import type { StartedBy } from "../../engine/automation.ts";

const store = new AsyncLocalStorage<StartedBy>();

/** Run `fn` with every launch inside it marked as started by `by`. */
export function withStarter<T>(by: StartedBy, fn: () => T): T {
  return store.run(by, fn);
}

/** What the current call was started by, when the automation runtime started it. */
export function currentStarter(): StartedBy | undefined {
  return store.getStore();
}
