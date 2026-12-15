import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import { asComponent } from "./moduleView";
import type { ClientModule, ClientPack, ModuleSectionMeta, ModuleSectionProps, ModuleTabMeta, ModuleTabProps, WorkItemActionsProps } from "./moduleApi";

/**
 * Where the client code of the optional modules comes from.
 *
 *   - a core module: listed in CORE below, each behind a dynamic import;
 *   - a pack's modules: the pack's client entry, packs/<name>/client/index.tsx,
 *     found at build time by the glob below. Nothing here names a pack: a
 *     checkout without packs builds with an empty list.
 *
 * Every entry is its own chunk, fetched the first time one of its tabs or
 * sections is shown to be enabled by the server.
 */
const CORE: Record<string, () => Promise<ClientModule>> = {
  teamPool: () => import("./modules/teamPool").then((m) => m.default),
  myPullRequests: () => import("./modules/myPullRequests").then((m) => m.default),
  reviewRequests: () => import("./modules/reviewRequests").then((m) => m.default),
};

const PACK_ENTRIES = import.meta.glob<{ default: ClientPack }>("../../../packs/*/client/index.tsx");

function entryOf(pack: string): (() => Promise<{ default: ClientPack }>) | undefined {
  const key = Object.keys(PACK_ENTRIES).find((k) => k.endsWith(`/packs/${pack}/client/index.tsx`));
  return key ? PACK_ENTRIES[key] : undefined;
}

async function loadModule(module: string, pack?: string): Promise<ClientModule> {
  if (!pack) {
    const load = Object.prototype.hasOwnProperty.call(CORE, module) ? CORE[module] : undefined;
    if (!load) throw new Error(`module '${module}' has no client code in this build`);
    return load();
  }
  const entry = entryOf(pack);
  if (!entry) throw new Error(`pack '${pack}' has no client code in this build — rebuild the client`);
  const mod = (await entry()).default[module];
  if (!mod) throw new Error(`pack '${pack}' has no client code for module '${module}'`);
  return mod;
}

/** Shown in place of a tab or section whose code is not in this build. */
function missing<P extends { active: boolean }>(what: string): ComponentType<P> {
  return function Missing({ active }: P) {
    return active ? (
      <div className="view-scroll">
        <div className="banner banner-error">{what}</div>
      </div>
    ) : null;
  };
}

const tabs = new Map<string, LazyExoticComponent<ComponentType<ModuleTabProps>>>();
const sections = new Map<string, LazyExoticComponent<ComponentType<ModuleSectionProps>>>();
const itemActions = new Map<string, LazyExoticComponent<ComponentType<WorkItemActionsProps>>>();

const NoActions: ComponentType<WorkItemActionsProps> = () => null;

/**
 * The buttons a module adds to a work item's drawer, loaded on first render;
 * nothing for a module that adds none (or whose code cannot be loaded: its
 * tab says why). Asked only for modules the server runs.
 */
export function lazyWorkItemActions(module: string, pack?: string): LazyExoticComponent<ComponentType<WorkItemActionsProps>> {
  const key = `${pack ?? ""}/${module}`;
  let c = itemActions.get(key);
  if (!c) {
    const made = lazy(async (): Promise<{ default: ComponentType<WorkItemActionsProps> }> => {
      try {
        const component = (await loadModule(module, pack)).workItemActions;
        return { default: component ? asComponent(component) : NoActions };
      } catch {
        return { default: NoActions };
      }
    });
    itemActions.set(key, made);
    c = made;
  }
  return c;
}

/** The component of a module tab, loaded on first render. */
export function lazyTab(meta: ModuleTabMeta): LazyExoticComponent<ComponentType<ModuleTabProps>> {
  const key = `${meta.pack ?? ""}/${meta.module}/${meta.id}`;
  let c = tabs.get(key);
  if (!c) {
    const made = lazy(async (): Promise<{ default: ComponentType<ModuleTabProps> }> => {
      try {
        const component = (await loadModule(meta.module, meta.pack)).tabs?.[meta.id];
        return { default: component ? asComponent(component) : missing<ModuleTabProps>(`The ${meta.label} tab has no client code in this build.`) };
      } catch (e) {
        return { default: missing<ModuleTabProps>((e as Error).message) };
      }
    });
    tabs.set(key, made);
    c = made;
  }
  return c;
}

/** The component of a section a module adds to another module's tab. */
export function lazySection(meta: ModuleSectionMeta): LazyExoticComponent<ComponentType<ModuleSectionProps>> {
  const key = `${meta.pack ?? ""}/${meta.module}/${meta.id}`;
  let c = sections.get(key);
  if (!c) {
    const made = lazy(async (): Promise<{ default: ComponentType<ModuleSectionProps> }> => {
      try {
        const component = (await loadModule(meta.module, meta.pack)).sections?.[meta.id];
        return { default: component ? asComponent(component) : missing<ModuleSectionProps>(`${meta.label} has no client code in this build.`) };
      } catch (e) {
        return { default: missing<ModuleSectionProps>((e as Error).message) };
      }
    });
    sections.set(key, made);
    c = made;
  }
  return c;
}

/** Names of the packs whose client code is in this build (for diagnostics and tests). */
export function builtPacks(): string[] {
  return Object.keys(PACK_ENTRIES)
    .map((k) => /\/packs\/([^/]+)\/client\/index\.tsx$/.exec(k)?.[1])
    .filter((n): n is string => Boolean(n));
}
