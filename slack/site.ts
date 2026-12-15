/**
 * What the bot needs to know about the installation it serves: the product
 * name, the tracker, the code host and the lifecycle. Read from the swarm config (the same
 * file the server reads), so nothing about one company is written into the
 * bot. A config that cannot be loaded falls back to the built-in defaults:
 * the bot keeps working and the server reports the problem.
 */
import { codeHostOf, type CodeHost } from "../engine/codehost.js";
import { DEFAULT_CONFIG, isIssueKey, lifecycleOfConfig, loadConfig, trackerLabel, type SwarmConfig } from "../engine/config.js";
import type { Lifecycle } from "../engine/lifecycle.js";
import { SWARM_ROOT } from "./env.js";

export interface Site {
  /** Product name (config app.name). */
  name: string;
  /** What the tracker is called (config tracker.label, else its provider). */
  tracker: string;
  codeHost: CodeHost;
  /** The lifecycle (config workflow): what the stages are called and which of them wait on the person. */
  lifecycle: Lifecycle;
  /** Whether a string is an issue key (config tracker.keyPattern) or the key of a local task. */
  isKey(key: string): boolean;
}

let pinned: SwarmConfig | undefined;

/** Use this config instead of the one on disk (tests). `undefined` goes back to the file. */
export function setSiteConfig(cfg: SwarmConfig | undefined): void {
  pinned = cfg;
}

export function site(): Site {
  let cfg: SwarmConfig = DEFAULT_CONFIG;
  try {
    cfg = pinned ?? loadConfig({ root: SWARM_ROOT });
  } catch {
    /* defaults */
  }
  return {
    name: cfg.app.name,
    tracker: trackerLabel(cfg),
    codeHost: codeHostOf(cfg.codeHost),
    lifecycle: lifecycleOfConfig(cfg),
    isKey: (key) => isIssueKey(cfg, key) || /^LOCAL-\d+$/.test(key),
  };
}
