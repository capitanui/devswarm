import { createElement, type ComponentType, type LazyExoticComponent } from "react";

/**
 * What a module gives for a tab or a section, as something `lazy` may resolve
 * to. A module may give a component, or one that is itself loaded on first
 * use (`lazy(() => import(…))`, so each of its views is a chunk of its own).
 * React refuses a lazy component that resolves to another lazy component, so
 * that one is drawn by a plain component instead; the Suspense above waits
 * for both.
 */
export function asComponent<P extends object>(given: ComponentType<P> | LazyExoticComponent<ComponentType<P>>): ComponentType<P> {
  if (typeof given === "function") return given as ComponentType<P>;
  const Inner = given as unknown as ComponentType<object>;
  return function ModuleView(props: P) {
    return createElement(Inner, props);
  };
}
