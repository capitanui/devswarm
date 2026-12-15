/**
 * The browser side of the router (router.ts): the current route as a hook,
 * `navigate`, and the redirect of the addresses of before the router.
 */
import { useSyncExternalStore } from "react";
import { HOME, buildPath, legacyHashToPath, parsePath, type Route } from "./router";

const listeners = new Set<() => void>();
let current: Route = HOME;
let currentKey = "";
let started = false;

function read(): void {
  const key = `${window.location.pathname}${window.location.search}`;
  if (key === currentKey) return;
  currentKey = key;
  current = parsePath(window.location.pathname, window.location.search) ?? HOME;
}

function notify(): void {
  read();
  for (const fn of listeners) fn();
}

/** A hash of before the router becomes the address it stands for (replacing the entry: back does not return to it). */
function redirectLegacyHash(): boolean {
  // Those addresses were all at the root; a hash under a path is a link into the page, not one of them.
  if (window.location.pathname !== "/") return false;
  const to = legacyHashToPath(window.location.hash);
  if (!to) return false;
  window.history.replaceState(null, "", to);
  return true;
}

function start(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  redirectLegacyHash();
  // An address that is not one of ours shows the home screen under its own address.
  if (!parsePath(window.location.pathname, window.location.search)) window.history.replaceState(null, "", buildPath(HOME));
  read();
  window.addEventListener("popstate", notify);
  window.addEventListener("hashchange", () => {
    if (redirectLegacyHash()) notify();
  });
}

/**
 * A screen with something to lose (a form with unsaved changes) can ask to be
 * consulted before the address changes: the guard is given where the move
 * goes and answers whether it may happen. One guard at a time; the function
 * returned takes it away again. Back and forward are not held (the browser
 * has moved by the time the page hears of it).
 */
type Guard = (to: string) => boolean;
let guard: Guard | null = null;
export function setNavigationGuard(fn: Guard): () => void {
  guard = fn;
  return () => {
    if (guard === fn) guard = null;
  };
}

/** Go to an address or a route. `replace` keeps the history entry (for a redirect, or a change that is not a step). */
export function navigate(to: string | Route, opts: { replace?: boolean; force?: boolean } = {}): void {
  start();
  const path = typeof to === "string" ? to : buildPath(to);
  if (path === `${window.location.pathname}${window.location.search}`) return;
  if (guard && !opts.force && !guard(path)) return;
  if (opts.replace) window.history.replaceState(null, "", path);
  else window.history.pushState(null, "", path);
  notify();
}

/** Be told when the address changes (navigate, back, forward). Returns the unsubscribe function. */
export function onRouteChange(fn: () => void): () => void {
  start();
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const subscribe = onRouteChange;

function snapshot(): Route {
  start();
  return current;
}

/** The current route; the component renders again when the address changes. */
export function useRoute(): Route {
  return useSyncExternalStore(subscribe, snapshot, () => HOME);
}

/** The route now, outside a component. */
export function routeNow(): Route {
  return snapshot();
}
