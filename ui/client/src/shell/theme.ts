/**
 * Theme: light or dark, following the system setting unless the user chose
 * one. The choice is kept in localStorage; the resolved theme is the
 * `data-theme` attribute of <html>, which the tokens style sheet reads.
 *
 * Density, the other appearance choice, works the same way: "comfortable"
 * (the default) or "compact", kept in localStorage and set as the
 * `data-density` attribute of <html>, where the tokens style sheet tightens
 * the spacing and type scale.
 */
import { useSyncExternalStore } from "react";

export type ThemeChoice = "system" | "light" | "dark";
export type Theme = "light" | "dark";

export const THEME_KEY = "swarm.theme.v1";
export const THEME_CHOICES: readonly ThemeChoice[] = ["system", "light", "dark"];

export function isThemeChoice(v: unknown): v is ThemeChoice {
  return v === "system" || v === "light" || v === "dark";
}

/** The theme shown for a choice: the choice itself, or the system's when it is "system". */
export function resolveTheme(choice: ThemeChoice, systemDark: boolean): Theme {
  return choice === "system" ? (systemDark ? "dark" : "light") : choice;
}

/** The choice after this one, for a button that cycles through them. */
export function nextThemeChoice(choice: ThemeChoice): ThemeChoice {
  return THEME_CHOICES[(THEME_CHOICES.indexOf(choice) + 1) % THEME_CHOICES.length];
}

export function themeLabel(choice: ThemeChoice): string {
  return choice === "system" ? "System" : choice === "light" ? "Light" : "Dark";
}

function readChoice(): ThemeChoice {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return isThemeChoice(v) ? v : "system";
  } catch {
    return "system";
  }
}

function systemDark(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

let choice: ThemeChoice = "system";
let started = false;
const listeners = new Set<() => void>();

function apply(): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = resolveTheme(choice, systemDark());
}

/** Read the stored choice, apply it, and follow the system setting from now on. Call once, before the first render. */
export function initTheme(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  choice = readChoice();
  apply();
  const mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  mq?.addEventListener?.("change", apply);
  // Another tab changed it.
  window.addEventListener("storage", (e) => {
    if (e.key !== THEME_KEY) return;
    choice = readChoice();
    apply();
    for (const fn of listeners) fn();
  });
}

export function setThemeChoice(next: ThemeChoice): void {
  choice = next;
  try {
    if (next === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, next);
  } catch {
    /* storage blocked: the choice holds until reload */
  }
  apply();
  for (const fn of listeners) fn();
}

/** Be told when the choice changes (here or in another tab). Returns the unsubscribe function. */
export function onThemeChoice(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const subscribe = onThemeChoice;

/** The current choice and a setter. */
export function useThemeChoice(): [ThemeChoice, (next: ThemeChoice) => void] {
  return [useSyncExternalStore(subscribe, () => choice, () => "system" as ThemeChoice), setThemeChoice];
}

// ---------------------------------------------------------------------------
// Density
// ---------------------------------------------------------------------------

export type Density = "comfortable" | "compact";
export const DENSITY_KEY = "swarm.density.v1";
export const DENSITIES: readonly Density[] = ["comfortable", "compact"];

export function isDensity(v: unknown): v is Density {
  return v === "comfortable" || v === "compact";
}

export function densityLabel(d: Density): string {
  return d === "compact" ? "Compact" : "Comfortable";
}

function readDensity(): Density {
  try {
    const v = localStorage.getItem(DENSITY_KEY);
    return isDensity(v) ? v : "comfortable";
  } catch {
    return "comfortable";
  }
}

let density: Density = "comfortable";
let densityStarted = false;
const densityListeners = new Set<() => void>();

function applyDensity(): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.density = density;
}

/** Read the stored density and apply it. Call once, before the first render. */
export function initDensity(): void {
  if (densityStarted || typeof window === "undefined") return;
  densityStarted = true;
  density = readDensity();
  applyDensity();
  window.addEventListener("storage", (e) => {
    if (e.key !== DENSITY_KEY) return;
    density = readDensity();
    applyDensity();
    for (const fn of densityListeners) fn();
  });
}

export function setDensity(next: Density): void {
  density = next;
  try {
    if (next === "comfortable") localStorage.removeItem(DENSITY_KEY);
    else localStorage.setItem(DENSITY_KEY, next);
  } catch {
    /* storage blocked: the choice holds until reload */
  }
  applyDensity();
  for (const fn of densityListeners) fn();
}

const subscribeDensity = (fn: () => void): (() => void) => {
  densityListeners.add(fn);
  return () => densityListeners.delete(fn);
};

/** The current density and a setter. */
export function useDensity(): [Density, (next: Density) => void] {
  return [useSyncExternalStore(subscribeDensity, () => density, () => "comfortable" as Density), setDensity];
}
