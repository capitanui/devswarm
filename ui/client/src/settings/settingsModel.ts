/**
 * The Settings page's own logic: search within the sections, which sections
 * hold unsaved changes, which need a restart, and whether a move away may
 * happen. Pure, apart from the small store of unsaved sections the forms
 * report to.
 */
import { useEffect, useSyncExternalStore } from "react";

export interface SectionEntry {
  id: string;
  label: string;
  hint: string;
  /** What is set on the page, in the words someone would look for. */
  terms?: string[];
  /** The optional module whose settings this section is: it is listed only while that module is switched on. */
  module?: string;
}

/** The sections to list: all of them, except a module's own while the module is off (the one being shown stays). */
export function listedSections<T extends SectionEntry>(sections: readonly T[], modulesOn: readonly string[] | undefined, current?: string): T[] {
  return sections.filter((s) => !s.module || s.id === current || (modulesOn ?? []).includes(s.module));
}

export interface SettingsHit {
  id: string;
  label: string;
  /** The terms of the section that matched (empty when its name or description did). */
  terms: string[];
  score: number;
}

/** The sections that match a query, best first. Every word of the query has to be found in the section. */
export function searchSettings(sections: SectionEntry[], query: string): SettingsHit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hits: SettingsHit[] = [];
  for (const s of sections) {
    const label = s.label.toLowerCase();
    const hint = s.hint.toLowerCase();
    const terms = s.terms ?? [];
    let score = 0;
    const matched = new Set<string>();
    let all = true;
    for (const w of words) {
      let best = 0;
      if (label.startsWith(w)) best = 100;
      else if (label.includes(w)) best = 80;
      for (const t of terms) {
        const tl = t.toLowerCase();
        const at = tl.startsWith(w) ? 60 : tl.includes(w) ? 50 : 0;
        if (at) {
          matched.add(t);
          best = Math.max(best, at);
        }
      }
      if (!best && hint.includes(w)) best = 30;
      if (!best) {
        all = false;
        break;
      }
      score += best;
    }
    if (all) hits.push({ id: s.id, label: s.label, terms: [...matched], score });
  }
  return hits.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
}

/** The sections whose saved values the running server does not use yet, from the config paths that need a restart. */
export function restartSections(paths: string[], sections: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const p of paths) {
    const head = p.split(".")[0];
    if (sections.includes(head)) out.add(head);
    else if (head === "harness") out.add("harnesses");
  }
  return out;
}

/**
 * Whether a move to `to` may happen without asking: nothing is unsaved, or
 * the move stays on the section that holds the changes (a work item opened
 * over it, the same address).
 */
export function staysOnSection(to: string, current: string): boolean {
  const path = to.split("?")[0].replace(/\/+$/, "");
  return path === `/settings/${encodeURIComponent(current)}`;
}

export function leaveMessage(labels: string[]): string {
  return `${labels.length === 1 ? `${labels[0]} has` : `${labels.join(" and ")} have`} unsaved changes. Leave and discard them?`;
}

// ---------------------------------------------------------------------------
// Unsaved sections
// ---------------------------------------------------------------------------

/** By section: the editors in it that hold unsaved changes (its form, a dialog over it). */
const dirty = new Map<string, Set<string>>();
const listeners = new Set<() => void>();
let snapshot: readonly string[] = [];

/**
 * An editor says whether it holds changes that are not saved. A section is
 * unsaved while any editor in it is: `source` tells them apart (the
 * section's own form, the connector dialog, an agent's prompt).
 */
export function markDirty(id: string, isDirty: boolean, source = "form"): void {
  const sources = dirty.get(id);
  if (!!sources?.has(source) === isDirty) return;
  if (isDirty) {
    if (sources) sources.add(source);
    else dirty.set(id, new Set([source]));
  } else {
    sources!.delete(source);
    if (!sources!.size) dirty.delete(id);
  }
  const next = [...dirty.keys()].sort();
  if (next.join("\n") === snapshot.join("\n")) return;
  snapshot = next;
  for (const fn of listeners) fn();
}

export function dirtySections(): readonly string[] {
  return snapshot;
}

const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** Report an editor's unsaved changes for as long as the component is shown. */
export function useUnsaved(id: string, source: string, isDirty: boolean): void {
  useEffect(() => {
    markDirty(id, isDirty, source);
    return () => markDirty(id, false, source);
  }, [id, source, isDirty]);
}

/** What closing an editor with unsaved changes asks. */
export const discardMessage = (what: string): string => `${what} has unsaved changes. Close and discard them?`;

/** The sections with unsaved changes; the component renders again when that changes. */
export function useDirtySections(): readonly string[] {
  return useSyncExternalStore(subscribe, dirtySections, dirtySections);
}
