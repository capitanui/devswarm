/**
 * The automation API (ui/server/automation-routes.ts). A call that fails
 * throws a SettingsError with the server's answer, so a refusal that asks
 * for a confirmation (409, `needsConfirm`) can be told from an invalid rule.
 */
import { BASE } from "../api";
import { SettingsError } from "./api";
import type { AutomationRecord, AutomationView, Explanation, Rule, RuleView } from "./automationModel";

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${url}`, { method, ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text.slice(0, 300) };
  }
  if (!res.ok) throw new SettingsError(res.status, data);
  return data as T;
}

export interface Validation {
  ok: boolean;
  problems: string[];
  words?: string;
  outwardStatement?: string;
  needsConfirm?: boolean;
}

export interface NewHook {
  ok: true;
  id: string;
  url?: string;
  auth?: string;
  /** Shown once: the server does not answer it again. */
  secret: string;
}

export const getAutomation = () => call<AutomationView>("GET", "/api/automation");
export const setPaused = (paused: boolean) => call<{ ok: true; paused: boolean }>("POST", "/api/automation/pause", { paused });
export const saveAutomationSettings = (body: { schedule?: AutomationView["schedule"]; keepDone?: string; failuresToPause?: number }) => call<AutomationView>("PUT", "/api/automation/settings", body);
export const validateRule = (id: string, rule: Rule) => call<Validation>("POST", "/api/automation/validate", { id, rule });
export const saveRule = (id: string, rule: Rule, confirmOutward: boolean) => call<{ ok: true; rule: RuleView | null }>("PUT", `/api/automation/rules/${encodeURIComponent(id)}`, { rule, confirmOutward });
export const resetRule = (id: string) => call<{ ok: true; inEffect: string }>("DELETE", `/api/automation/rules/${encodeURIComponent(id)}`);
export const pauseRule = (id: string, paused: boolean) => call<{ ok: true }>("POST", `/api/automation/rules/${encodeURIComponent(id)}/${paused ? "pause" : "resume"}`);
export const explainRule = (id: string) => call<Explanation>("GET", `/api/automation/rules/${encodeURIComponent(id)}/explain`);
export const ruleLog = (rule: string, limit = 8) => call<{ ok: true; records: AutomationRecord[] }>("GET", `/api/automation/log?rule=${encodeURIComponent(rule)}&limit=${limit}`);
export const undoRecord = (id: string) => call<{ ok: true }>("POST", `/api/automation/records/${encodeURIComponent(id)}/undo`);
export const settleRecord = (id: string, how: "run" | "dismissed") => call<{ ok: true; started?: boolean; reason?: string }>("POST", `/api/automation/records/${encodeURIComponent(id)}/settle`, { how });
export const createHook = (body: { id: string; auth: "hmac" | "bearer"; map?: { key?: string; repo?: string; pr?: string } }) => call<NewHook>("POST", "/api/automation/hooks", body);
export const rotateHook = (id: string) => call<NewHook>("POST", `/api/automation/hooks/${encodeURIComponent(id)}/rotate`);
export const deleteHook = (id: string) => call<{ ok: true }>("DELETE", `/api/automation/hooks/${encodeURIComponent(id)}`);
