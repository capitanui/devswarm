/** Helpers shared by harness adapters. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Prompt version of an agent definition: first 12 hex of the sha256 of the file. */
export function agentVersionOf(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 12);
}

/** SIGTERM a detached run's process group, falling back to the process itself. */
export function terminateProcessGroup(pid: number): { ok: boolean; error?: string } {
  try {
    process.kill(-pid, "SIGTERM"); // detached → own process group
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch (err: any) {
      return { ok: false, error: err?.message };
    }
  }
  return { ok: true };
}

/** Absolute path of an executable on PATH, without running it. */
export function findOnPath(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, command);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* not here */
    }
  }
  return undefined;
}

/** Errors that say nothing about the task itself — worth retrying the same step. */
export const TRANSIENT_RE =
  /rate.?limit|usage limit|overloaded|\b(429|500|502|503|504|529)\b|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network|fetch failed|ENOSPC|no space left|timed? ?out|API Error/i;

/** Whether a run that ended `interrupted` did so on a transient error (rate limit, outage, network) and not by being killed or cut off. */
export function isTransientReason(reason: string | undefined): boolean {
  return !!reason && !/^no (final result|log)/.test(reason) && TRANSIENT_RE.test(reason);
}
