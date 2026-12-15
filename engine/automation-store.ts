/**
 * The files of the automation model that both the server's runtime
 * (ui/server/automation.ts) and the engine CLI (`automation …`) read and
 * write, under `.swarm/automation/`:
 *
 *   paused.json   the rules that are paused, by hand or by themselves: rule id → since when and why
 *   state.json    what each rule remembers (written by the runtime only)
 *   log.jsonl     what automation started, decided, would have done, or asked about (written by the runtime only)
 *
 * The global switch is not here: it is `automation.paused` in the config.
 */
import fs from "node:fs";
import path from "node:path";

import type { AutomationRecord, RuleState } from "./automation.js";

export const automationDir = (swarmDir: string): string => path.join(swarmDir, "automation");
const pausesFile = (swarmDir: string): string => path.join(automationDir(swarmDir), "paused.json");

export interface RulePause {
  at: string;
  reason: string;
}

/** The paused rules. */
export function readPauses(swarmDir: string): Record<string, RulePause> {
  try {
    const raw = JSON.parse(fs.readFileSync(pausesFile(swarmDir), "utf8"));
    return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

/** Pause one rule (an entry) or resume it (null). */
export function writePause(swarmDir: string, id: string, entry: RulePause | null): void {
  const all = readPauses(swarmDir);
  if (entry) all[id] = entry;
  else delete all[id];
  const file = pausesFile(swarmDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
  fs.renameSync(tmp, file);
}

/** What the runtime last saved of each rule. Empty when it never ran. */
export function readRuleStates(swarmDir: string): Record<string, RuleState> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(automationDir(swarmDir), "state.json"), "utf8"));
    return typeof raw?.rules === "object" && raw.rules !== null ? raw.rules : {};
  } catch {
    return {};
  }
}

/** The record of what automation did, oldest first. */
export function readRecords(swarmDir: string, filter: { rule?: string; outcome?: string; since?: number; limit?: number } = {}): AutomationRecord[] {
  let lines: string[];
  try {
    lines = fs.readFileSync(path.join(automationDir(swarmDir), "log.jsonl"), "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
  const out: AutomationRecord[] = [];
  for (const line of lines) {
    try {
      const r = JSON.parse(line) as AutomationRecord;
      if (filter.rule && r.rule !== filter.rule) continue;
      if (filter.outcome && r.outcome !== filter.outcome) continue;
      if (filter.since && Date.parse(r.at) < filter.since) continue;
      out.push(r);
    } catch {
      /* a torn line */
    }
  }
  return filter.limit ? out.slice(-filter.limit) : out;
}
