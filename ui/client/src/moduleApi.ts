import type { ComponentType, LazyExoticComponent } from "react";
import type { Feature, Intent } from "./types";

/**
 * What an optional module's client code is given and what it provides.
 *
 * The server says which modules it runs and which tabs and sections they have
 * (GET /api/config → `moduleUi`, from engine/modules.ts). The components are
 * in the module's client entry, loaded on first use (moduleRegistry.tsx): a
 * module that is off is never downloaded.
 *
 * A tab component stays mounted while its module is on, so its data and its
 * navigation badge are live on every tab; it renders nothing unless `active`.
 */

/** A count shown on a navigation item. */
export interface NavBadge {
  value: number;
  /** attn = needs you (amber); plain = informational. */
  tone?: "attn" | "plain";
  title?: string;
}

export interface NavState {
  badges?: NavBadge[];
  /** Small status dot after the label: running (pulsing) or ready (green). */
  dot?: { kind: "running" | "ready"; title: string };
}

/** A tab as the server declares it (engine/modules.ts ModuleTab). */
export interface ModuleTabMeta {
  id: string;
  label: string;
  hint: string;
  /** Where it sits: `work` and `insights` tabs are views of those navigation items; the others are entries of the Modules group. */
  group: "work" | "codeHost" | "insights" | "system";
  icon: string[];
  /** Kinds of run target whose items are opened in this tab. */
  opens?: string[];
  module: string;
  pack?: string;
  /** False when the tab is only shown because another module has a section in it. */
  enabled: boolean;
}

/** A view inside another module's tab (engine/modules.ts ModuleSection). */
export interface ModuleSectionMeta {
  id: string;
  tab: string;
  label: string;
  title: string;
  hint?: string;
  focus?: string;
  module: string;
  pack?: string;
}

export interface ModuleUi {
  tabs: ModuleTabMeta[];
  sections: ModuleSectionMeta[];
}

/** What the app does for a module. */
export interface ModuleHost {
  toast: (text: string, kind: "ok" | "err") => void;
  /** Open the latest agent run for a PR in the Agents tab. */
  openRunForPr: (prId: string) => void;
  /** A longer-lived toast for something that happened elsewhere (a pull request became ready), with a link to it. */
  alert: (text: string, tone: "ok" | "err" | "info" | "warn" | "neutral", link?: { href: string; label: string }) => void;
}

export interface ModuleTabProps {
  tab: ModuleTabMeta;
  /** The sections other modules add to this tab. */
  sections: ModuleSectionMeta[];
  /** Whether the tab is the one on screen. */
  active: boolean;
  host: ModuleHost;
  /** Report the navigation badges and status dot. */
  setNav: (nav: NavState) => void;
  /** Changes when the user asks for fresh data (Refresh on this tab, or the app woke up). */
  refreshSignal: number;
  /** An item another tab asked to open here. */
  focusId: string | null;
  onFocusConsumed: () => void;
}

export interface ModuleSectionProps {
  section: ModuleSectionMeta;
  active: boolean;
  host: ModuleHost;
  /** Report the count shown next to the section's name. */
  setCount: (n: number) => void;
  focusId: string | null;
  onFocusConsumed: () => void;
}

/** What the buttons a module adds to a work item's drawer are given. They render nothing for an item that is not theirs. */
export interface WorkItemActionsProps {
  feature: Feature;
  /** A request for this item is in flight. */
  busy: boolean;
  /** Send an intent the way the drawer's own buttons do. */
  intent: (intent: Intent) => void;
}

/** A view of a module: a component, or one loaded on first use (`lazy(() => import(…))`). */
export type ModuleView<P> = ComponentType<P> | LazyExoticComponent<ComponentType<P>>;

/** One module's components, by tab id and section id. */
export interface ClientModule {
  tabs?: Record<string, ModuleView<ModuleTabProps>>;
  sections?: Record<string, ModuleView<ModuleSectionProps>>;
  /** Buttons shown among the actions of a work item's drawer while the module is on (the team backlog: Claim, Dismiss). */
  workItemActions?: ModuleView<WorkItemActionsProps>;
}

/** What a pack's client entry (packs/<name>/client/index.tsx) exports by default: its modules, by module id. */
export type ClientPack = Record<string, ClientModule>;
