import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSwarm } from "./useSwarm";
import { RESUME_EVENT, useAutoReload } from "./useAutoReload";
import { resumeFeature, sendIntent } from "./api";
import type { CloseResolution, Intent } from "./types";
import { nowIsoLikeApply } from "./optimistic";
import { Board } from "./work/Board";
import { ActivityStrip } from "./work/ActivityStrip";
import { buildActivity } from "./work/activity";
import { Inbox } from "./inbox/Inbox";
import { InboxContext, type InboxActions } from "./inbox/ItemActions";
import { FeatureDiff } from "./components/FeatureDiff";
import { stageText } from "./work/workflow";
import { actionIntent, inboxByKey, type InboxAction, type InboxItem } from "./inbox/inboxModel";
import { useInbox } from "./inbox/useInbox";
import { pauseRule, setPaused, settleRecord, undoRecord } from "./settings/automationApi";
import { Link } from "./shell/Link";
import { Drawer } from "./components/Drawer";
import { CloseDialog } from "./components/CloseDialog";
import { NewTaskDialog } from "./components/NewTaskDialog";
import { UsageView } from "./components/UsageView";
import { CostExplorer } from "./cost/CostExplorer";
import { Nav, type NavDecor } from "./shell/Nav";
import { StatusStrip } from "./shell/StatusStrip";
import { ViewTabs } from "./shell/ViewTabs";
import { CommandPalette } from "./shell/CommandPalette";
import { ErrorBoundary } from "./shell/ErrorBoundary";
import { activeNav, buildNav, pageMeta, screenOf } from "./shell/navModel";
import { buildCommands, type Command } from "./shell/search";
import { spendToday } from "./shell/spend";
import { navigate, useRoute } from "./shell/useRoute";
import { nextThemeChoice, useThemeChoice } from "./shell/theme";
import type { Route } from "./shell/router";
import { OnDemand } from "./components/OnDemand";
import { onOnDemandRequest, useOnDemand, type OnDemandPrefill } from "./onDemand";
import { RunningContext, useRunningPoller } from "./useRunning";
import { useRuns } from "./useRuns";
import { Agents } from "./components/Agents";
import { Repos } from "./components/Repos";
import type { RunTarget } from "./runTypes";
import { attentionItems } from "./attention";
import { reloadAppConfig, useAppConfig, useCodeHostLabel } from "./appConfig";
import { getOnboarding, dismissOnboarding, resumeOnboarding, type OnboardingStatus } from "./settings/api";
import { Onboarding, SetupReminder } from "./settings/Onboarding";
import { SETTINGS_SECTIONS, Settings } from "./settings/Settings";
import type { ModuleHost, NavState } from "./moduleApi";
import { WorkItemsContext, type WorkItems } from "./workItems";
import { lazyTab, lazyWorkItemActions } from "./moduleRegistry";

/**
 * The application shell: the navigation rail (Work, Runs, Inbox, Insights,
 * Settings, and a Modules group), the status strip, the command palette, and
 * — chosen by the address (shell/router.ts) — one screen. The screens of the
 * optional modules come from the server (GET /api/config → `moduleUi`) and
 * their components are loaded on first use (moduleRegistry.tsx).
 */
/** The names the screens had as tabs; other code still asks for them by these. */
type Tab = string;
const TAB_ROUTES: Record<string, Route> = {
  board: { section: "work", view: "board" },
  repos: { section: "work", view: "repos" },
  ondemand: { section: "runs", view: "ondemand" },
  agents: { section: "runs", view: "runs" },
  inbox: { section: "inbox", view: "inbox" },
  insights: { section: "insights", view: "usage" },
  settings: { section: "settings", view: "" },
};
/** A core screen by its name; anything else is the tab of an optional module. */
const routeOfTab = (t: Tab): Route => (Object.prototype.hasOwnProperty.call(TAB_ROUTES, t) ? TAB_ROUTES[t] : { section: "modules", view: t });
const SIDE_KEY = "swarm.sidebar.side.v1";
const COLLAPSED_KEY = "swarm.sidebar.collapsed.v1";
function loadPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}
function savePref(key: string, v: string): void {
  try {
    localStorage.setItem(key, v);
  } catch {
    /* storage blocked */
  }
}

interface Toast {
  id: number;
  text: string;
  kind: "ok" | "err" | "info" | "warn" | "neutral";
  link?: { href: string; label: string };
}

let toastSeq = 0;

export default function App() {
  const { offline } = useAutoReload();
  const { features, conn, lastUpdated, refresh, patchLocal, removeLocal } = useSwarm();
  const route = useRoute();
  const routeRef = useRef(route);
  routeRef.current = route;
  // The open work item is part of the address (/work/item/<key>, or ?item=<key> over another screen).
  const openKey = route.item ?? null;
  /** Ordered keys being stepped through from the attention inbox (null = not in review mode). */
  const [queue, setQueue] = useState<string[] | null>(null);
  const showItem = useCallback((key: string | null, opts: { replace?: boolean } = {}) => {
    const { item: _item, ...rest } = routeRef.current;
    navigate(key ? { ...rest, item: key } : rest, opts);
  }, []);
  // Opening a feature any other way leaves review mode.
  const setOpenKey = useCallback(
    (key: string | null) => {
      showItem(key);
      if (key === null) setQueue(null);
      else setQueue((q) => (q && q.includes(key) ? q : null));
    },
    [showItem],
  );
  const [busyKeys, setBusyKeys] = useState<Set<string>>(new Set());
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [sbSide, setSbSide] = useState<"left" | "right">(() => loadPref(SIDE_KEY, ["left", "right"] as const, "right"));
  const [sbCollapsed, setSbCollapsed] = useState<boolean>(() => loadPref(COLLAPSED_KEY, ["1", "0"] as const, "0") === "1");
  const [onDemandPrefill, setOnDemandPrefill] = useState<OnDemandPrefill | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [themeChoice, setThemeChoice] = useThemeChoice();
  // Identity and the optional modules this server runs (with their tabs) come from GET /api/config.
  const appConfig = useAppConfig();
  const stageLabel = useCallback((st: string) => stageText(appConfig.lifecycle, st), [appConfig.lifecycle]);
  const lifecycleOrder = useMemo(() => appConfig.lifecycle.stages.map((st) => st.id), [appConfig.lifecycle]);
  const moduleTabs = appConfig.moduleUi.tabs;
  const moduleSections = appConfig.moduleUi.sections;
  // The modules the server runs that have client code: each may add buttons to a work item's drawer.
  const itemActionModules = useMemo(() => {
    const seen = new Map<string, { module: string; pack?: string }>();
    for (const t of moduleTabs) if (t.enabled) seen.set(`${t.pack ?? ""}/${t.module}`, { module: t.module, pack: t.pack });
    for (const s of moduleSections) seen.set(`${s.pack ?? ""}/${s.module}`, { module: s.module, pack: s.pack });
    return [...seen.values()];
  }, [moduleTabs, moduleSections]);
  /** What the address shows. A module tab that is off (or not known yet) falls back to the board. */
  const screen = screenOf(route, moduleTabs);
  const shownTab: Tab = screen.kind === "module" ? screen.id : screen.id === "runs" ? "agents" : screen.id;
  const tab = shownTab;
  /** What the screen shows, as far as an error on it goes: another screen, run, comparison or hand-off is another try. */
  const screenKey = [shownTab, route.view, route.runId ?? "", route.flow ?? "", route.compare?.a ?? "", route.compare?.b ?? ""].join("|");
  /** What each module tab reports for the navigation (badges, status dot). */
  const [moduleNav, setModuleNav] = useState<Record<string, NavState>>({});
  const navSetters = useRef<Record<string, (nav: NavState) => void>>({});
  const navSetterFor = (id: string) =>
    (navSetters.current[id] ??= (nav: NavState) =>
      setModuleNav((all) => (JSON.stringify(all[id] ?? {}) === JSON.stringify(nav) ? all : { ...all, [id]: nav })));
  /** Bumped per module tab when the user asks for fresh data there, and for all of them when the app wakes up. */
  const [refreshSignals, setRefreshSignals] = useState<Record<string, number>>({});
  const [resumeSignal, setResumeSignal] = useState(0);
  const runs = useRuns(tab === "agents" || tab === "board");
  // The time, for elapsed times on the board and waiting times in the inbox: every second only where a run is shown going.
  const [now, setNow] = useState(() => Date.now());
  const ticking = tab === "board" ? (runs.running.length > 0 ? 1000 : 30_000) : tab === "inbox" ? 30_000 : 0;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ticking);
    return () => clearInterval(t);
  }, [ticking]);
  const setTab = useCallback((t: Tab) => navigate(routeOfTab(t)), []);
  const openRun = useCallback((runId?: string) => navigate({ section: "runs", view: "runs", ...(runId ? { runId } : {}) }), []);
  const onDemand = useOnDemand(tab === "ondemand");
  const openReviewRun = useCallback(
    (prId: string) => {
      const r = runs.running.find((x) => x.target?.type === "pr" && x.target.key === prId) ?? runs.recent.find((x) => x.target?.type === "pr" && x.target.key === prId);
      openRun(r?.id);
    },
    [runs.running, runs.recent, openRun],
  );
  /** Cross-tab "open this" requests (an item of a module tab, run log). */
  const [focusItem, setFocusItem] = useState<{ tab: string; id: string } | null>(null);

  // Ctrl/Cmd-K opens the command palette from anywhere.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  // "Run On Demand" from a task drawer, or from a module's screen.
  useEffect(
    () =>
      onOnDemandRequest((p) => {
        setOnDemandPrefill(p);
        setTab("ondemand");
      }),
    [setTab],
  );
  const clearOnDemandPrefill = useCallback(() => setOnDemandPrefill(null), []);

  const openTarget = useCallback(
    (t: RunTarget) => {
      if (!t.key) return;
      if (t.type === "feature") showItem(t.key);
      else {
        // Any other kind of target is opened by the module tab that declares it (`opens`), when that tab is shown.
        const host = moduleTabs.find((m) => m.opens?.includes(t.type));
        if (!host) return;
        setTab(host.id);
        setFocusItem({ tab: host.id, id: t.key });
      }
    },
    [setTab, moduleTabs, showItem],
  );
  const clearFocusItem = useCallback(() => setFocusItem(null), []);

  // A candidate (an issue nobody claimed into the lifecycle) is not on the board: the stage has no column.
  const boardFeatures = useMemo(() => features.filter((f) => f.stage !== "candidate"), [features]);
  const attention = useMemo(() => attentionItems(boardFeatures), [boardFeatures]);
  // Opening any task that needs attention lets [ ] step through the inbox order.
  const navQueue = useMemo(() => {
    if (queue) return queue;
    const active = attention.filter((i) => !i.parked).map((i) => i.key);
    return openKey && active.includes(openKey) ? active : null;
  }, [queue, attention, openKey]);
  const navIndex = navQueue && openKey ? navQueue.indexOf(openKey) : -1;
  const stepNav = useCallback(
    (delta: number) => {
      if (!navQueue || navIndex < 0) return;
      const next = navQueue[(navIndex + delta + navQueue.length) % navQueue.length];
      setQueue(navQueue);
      showItem(next, { replace: true });
    },
    [navQueue, navIndex, showItem],
  );
  useEffect(() => {
    if (navIndex < 0) return;
    const h = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "]") stepNav(1);
      else if (e.key === "[") stepNav(-1);
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [navIndex, stepNav]);
  const attentionKeys = useMemo(() => new Set(attention.map((i) => i.key)), [attention]);
  // The inbox (GET /api/inbox) is read again whenever a work item changed.
  const inboxSignal = useMemo(() => `${features.length}:${features.reduce((m, f) => (f.updatedAt > m ? f.updatedAt : m), "")}`, [features]);
  const inbox = useInbox(inboxSignal);
  const inboxOfKey = useMemo(() => inboxByKey(inbox.items.filter((i) => !i.parked)), [inbox.items]);
  const activity = useMemo(() => buildActivity([...runs.running, ...runs.recent], now), [runs.running, runs.recent, now]);

  const pushToast = useCallback((text: string, kind: "ok" | "err") => {
    const id = ++toastSeq;
    setToasts((t) => [...t, { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  }, []);

  // First-run setup: what is still missing for a working swarm, and whether the wizard was put aside.
  const [onboarding, setOnboarding] = useState<OnboardingStatus | null>(null);
  const refreshOnboarding = useCallback(() => {
    getOnboarding()
      .then(setOnboarding)
      .catch(() => undefined);
  }, []);
  useEffect(refreshOnboarding, [refreshOnboarding]);
  const settingsChanged = useCallback(() => {
    refreshOnboarding();
    reloadAppConfig();
  }, [refreshOnboarding]);
  // The wizard is open when it opened itself (a first run: essentials missing, nothing on the board, not put aside) or
  // when it was asked for ("Resume setup"). Once open it stays until it is closed, so it does not vanish with the save
  // that completes the last essential step — the optional steps after it stay reachable — and it can be resumed over
  // a board that already has features.
  const [wizardOpen, setWizardOpen] = useState(false);
  const skipSetup = useCallback(() => {
    setWizardOpen(false);
    setOnboarding((o) => (o ? { ...o, dismissed: true } : o));
    void dismissOnboarding()
      .catch((e) => pushToast(`Could not save that: ${(e as Error).message}`, "err"))
      .finally(refreshOnboarding);
  }, [pushToast, refreshOnboarding]);
  const resumeSetup = useCallback(() => {
    setWizardOpen(true);
    setOnboarding((o) => (o ? { ...o, dismissed: false } : o));
    navigate({ section: "work", view: "board" });
    void resumeOnboarding()
      .catch((e) => pushToast(`Could not save that: ${(e as Error).message}`, "err"))
      .finally(refreshOnboarding);
  }, [pushToast, refreshOnboarding]);

  const firstRun = !!onboarding && !onboarding.complete && !onboarding.dismissed && boardFeatures.length === 0;
  useEffect(() => {
    if (firstRun) setWizardOpen(true);
  }, [firstRun]);
  const showWizard = wizardOpen || firstRun;

  // Something that happened elsewhere, told by a module tab (it stays mounted): a longer-lived toast with a link.
  const pushAlert = useCallback((text: string, kind: Toast["kind"], link?: { href: string; label: string }) => {
    const id = ++toastSeq;
    setToasts((t) => [...t, { id, text, kind, link }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 10000);
  }, []);

  const openFeature = useMemo(
    () => features.find((f) => f.key === openKey) ?? null,
    [features, openKey],
  );

  const runningPoller = useRunningPoller();
  // The Board's "● running" chip jumps to the feature's live run under Runs.
  const openRunFor = useCallback(
    (featureKey: string) => {
      const r = runs.running.find((x) => x.target?.type === "feature" && x.target.key === featureKey);
      openRun(r?.id);
    },
    [runs.running, openRun],
  );
  const running = useMemo(() => ({ ...runningPoller, openRunFor }), [runningPoller, openRunFor]);
  // Trigger debounce: ignore repeat clicks while a trigger request is in flight.
  const triggerInflight = useRef<Set<string>>(new Set());

  const handleIntent = useCallback(
    async (intent: Intent) => {
      if (intent.kind === "trigger") {
        if (triggerInflight.current.has(intent.key) || running.stateFor(intent.key).step) return;
        triggerInflight.current.add(intent.key);
        running.markStep(intent.key);
      }
      setBusyKeys((s) => new Set(s).add(intent.key));
      // Optimistic local update so the UI reacts before the next server push.
      // Delete removes the card outright; everything else patches in place.
      if (intent.kind === "delete") {
        removeLocal(intent.key);
        if (openKey === intent.key) setOpenKey(null);
      } else {
        patchLocal(intent.key, (f) => nowIsoLikeApply(f, intent));
      }
      try {
        await sendIntent(intent);
        pushToast(`${intent.kind} → ${intent.key}`, "ok");
        // Pull a fresh snapshot shortly after; the engine applies async.
        setTimeout(refresh, 600);
      } catch (e) {
        pushToast(`Failed: ${(e as Error).message}`, "err");
        refresh();
      } finally {
        if (intent.kind === "trigger") triggerInflight.current.delete(intent.key);
        if (["trigger", "ask", "instruct", "claim", "close"].includes(intent.kind)) {
          running.poke();
          setTimeout(running.poke, 1500);
        }
        setBusyKeys((s) => {
          const next = new Set(s);
          next.delete(intent.key);
          return next;
        });
      }
    },
    [patchLocal, removeLocal, openKey, pushToast, refresh, running],
  );

  // An outcome chosen in the inbox: an intent the engine applies, the resume of an interrupted step, or a place to go.
  const [inboxBusy, setInboxBusy] = useState<Set<string>>(new Set());
  const refreshInbox = inbox.refresh;
  const actOnInbox = useCallback(
    async (item: InboxItem, action: InboxAction, text: string) => {
      if (action.to && !action.intent && !action.recover) {
        navigate(action.to);
        return;
      }
      setInboxBusy((b) => new Set(b).add(item.id));
      try {
        if (action.automation) {
          const a = action.automation;
          if (a.op === "resume") await pauseRule(a.id, false);
          else {
            const res = await settleRecord(a.id, a.op === "run" ? "run" : "dismissed");
            if (a.op === "run") pushToast(res.started ? "Started" : `Not started: ${res.reason ?? "nothing to do"}`, res.started ? "ok" : "err");
          }
          running.poke();
        } else if (action.recover) {
          await resumeFeature(action.recover);
          pushToast(`Resuming the interrupted step of ${action.recover}`, "ok");
          running.poke();
        } else {
          const intent = actionIntent(action, text);
          if (intent) await handleIntent(intent as unknown as Intent);
        }
        // The item is settled: the address stops naming it, and the next one is shown.
        if (routeRef.current.section === "inbox" && routeRef.current.inboxItem === item.id) navigate({ section: "inbox", view: "inbox" }, { replace: true });
      } catch (e) {
        pushToast(`Failed: ${(e as Error).message}`, "err");
      } finally {
        setInboxBusy((b) => {
          const next = new Set(b);
          next.delete(item.id);
          return next;
        });
        refreshInbox();
        setTimeout(refreshInbox, 900);
      }
    },
    [handleIntent, pushToast, running, refreshInbox],
  );
  // The same outcomes on the step that stands for a request in a run's graph.
  const inboxActions = useMemo<InboxActions>(() => ({ items: inbox.items, busy: inboxBusy, onAct: (item, action, text) => void actOnInbox(item, action, text) }), [inbox.items, inboxBusy, actOnInbox]);

  // Close-task dialog: one key (card/drawer/row) or many (bulk selection).
  const [closeKeys, setCloseKeys] = useState<string[] | null>(null);
  const [selectionReset, setSelectionReset] = useState(0);
  const closeFeatures = useMemo(
    () => (closeKeys ? features.filter((f) => closeKeys.includes(f.key)) : []),
    [closeKeys, features],
  );
  const requestClose = useCallback((keys: string[]) => {
    if (keys.length > 0) setCloseKeys(keys);
  }, []);

  const confirmClose = useCallback(
    async (resolution: CloseResolution, note?: string) => {
      const keys = closeKeys ?? [];
      setCloseKeys(null);
      if (keys.length === 1) {
        await handleIntent({ kind: "close", key: keys[0], resolution, note });
        return;
      }
      // Bulk: one close intent per key, optimistic patch first, one summary toast.
      setBusyKeys((s) => new Set([...s, ...keys]));
      for (const key of keys) patchLocal(key, (f) => nowIsoLikeApply(f, { kind: "close", key, resolution, note }));
      const results = await Promise.allSettled(
        keys.map((key) => sendIntent({ kind: "close", key, resolution, note })),
      );
      const failed = keys.filter((_, i) => results[i].status === "rejected");
      const ok = keys.length - failed.length;
      pushToast(
        failed.length
          ? `Closed ${ok}/${keys.length} as ${resolution}; failed: ${failed.join(", ")}`
          : `Closed ${ok} task${ok === 1 ? "" : "s"} as ${resolution}`,
        failed.length ? "err" : "ok",
      );
      setBusyKeys((s) => {
        const next = new Set(s);
        keys.forEach((k) => next.delete(k));
        return next;
      });
      setSelectionReset((n) => n + 1);
      setTimeout(refresh, 600);
    },
    [closeKeys, handleIntent, patchLocal, pushToast, refresh],
  );

  const refreshAll = () => {
    refresh();
    if (tab === "ondemand") onDemand.refresh();
    if (tab === "inbox" || tab === "board") inbox.refresh();
    if (screen.kind === "module") setRefreshSignals((all) => ({ ...all, [tab]: (all[tab] ?? 0) + 1 }));
  };
  // A woken tab (sleep, background throttling) may hold a dead SSE stream:
  // pull fresh data for everything, not just the current tab.
  const refreshAllRef = useRef<() => void>(() => {});
  refreshAllRef.current = () => {
    refresh();
    onDemand.refresh();
    setResumeSignal((n) => n + 1);
  };
  useEffect(() => {
    const h = () => refreshAllRef.current();
    window.addEventListener(RESUME_EVENT, h);
    return () => window.removeEventListener(RESUME_EVENT, h);
  }, []);
  const codeHostLabel = useCodeHostLabel();
  // The navigation: five items and the Modules group; counts and status dots sit next to the labels.
  const navModel = useMemo(() => buildNav(moduleTabs), [moduleTabs]);
  const active = activeNav(route, moduleTabs);
  const meta = pageMeta(route, moduleTabs, navModel);
  const activePrimary = navModel.primary.find((p) => p.id === active.primary);
  // What waits on the person: the inbox's own count once it is read, the work items' until then.
  const pendingCount = inbox.loaded ? inbox.counts.total : attention.filter((i) => !i.parked).length;
  const onDemandBusy = onDemand.runs.filter((r) => r.status === "queued" || r.status === "analyzing" || r.status === "testing").length;
  const navDecor: Record<string, NavDecor> = {
    work: { badges: [{ value: boardFeatures.length, title: "tasks on the board" }] },
    runs: {
      badges: [{ value: runs.running.length, title: "agent runs in progress" }],
      dot: runs.running.length > 0 ? { kind: "running", title: `${runs.running.length} agent run${runs.running.length === 1 ? "" : "s"} in progress` } : undefined,
    },
    inbox: { badges: [{ value: pendingCount, tone: "attn", title: "waiting for you" }] },
  };
  for (const t of moduleTabs) navDecor[t.id] = { icon: t.icon, badges: moduleNav[t.id]?.badges ?? [], dot: moduleNav[t.id]?.dot };
  const viewCounts: Record<string, number> = { board: boardFeatures.length, runs: runs.running.length, ondemand: onDemandBusy };
  for (const t of moduleTabs) viewCounts[t.id] = (moduleNav[t.id]?.badges ?? []).reduce((n, b) => n + b.value, 0);
  const spend = useMemo(() => (runs.available ? spendToday([...runs.running, ...runs.recent], Date.now()) : null), [runs.available, runs.running, runs.recent]);
  const commands = useMemo(
    () => buildCommands({ nav: navModel, settings: SETTINGS_SECTIONS, features, runs: [...runs.running, ...runs.recent.filter((r) => !runs.running.some((x) => x.id === r.id))] }),
    [navModel, features, runs.running, runs.recent],
  );
  const runCommand = (c: Command) => {
    setPaletteOpen(false);
    if (c.to) navigate(c.to);
    else if (c.action === "new-task") setNewTaskOpen(true);
    else if (c.action === "refresh") refreshAll();
    else if (c.action === "theme") setThemeChoice(nextThemeChoice(themeChoice));
  };
  const moduleHost: ModuleHost = useMemo(() => ({ toast: pushToast, openRunForPr: openReviewRun, alert: pushAlert }), [pushToast, openReviewRun, pushAlert]);
  // The work items, for a module tab that lists or opens them.
  const workItems = useMemo<WorkItems>(
    () => ({ features, busyKeys, open: setOpenKey, intent: (intent) => void handleIntent(intent), requestClose, selectionReset }),
    [features, busyKeys, setOpenKey, handleIntent, requestClose, selectionReset],
  );

  const connLabel: Record<typeof conn, string> = {
    connecting: "Connecting…",
    live: "Live",
    polling: "Polling",
    error: "Offline",
  };

  return (
    <RunningContext.Provider value={running}>
    <div className={`app app-sb-${sbSide}`}>
      <a
        className="skip-link"
        href="#main"
        onClick={(e) => {
          // Move focus without changing the address.
          e.preventDefault();
          document.getElementById("main")?.focus();
        }}
      >
        Skip to content
      </a>
      <Nav
        appName={appConfig.app.name}
        // A tab about the code host says which one.
        model={{ ...navModel, modules: navModel.modules.map((m) => (moduleTabs.some((t) => t.id === m.id && t.group === "codeHost") ? { ...m, hint: `${m.hint} (${codeHostLabel})` } : m)) }}
        current={active.entry}
        decor={navDecor}
        side={sbSide}
        collapsed={sbCollapsed}
        onNewTask={() => setNewTaskOpen(true)}
        onToggleSide={() =>
          setSbSide((s) => {
            const next = s === "right" ? "left" : "right";
            savePref(SIDE_KEY, next);
            return next;
          })
        }
        onToggleCollapsed={() =>
          setSbCollapsed((c) => {
            savePref(COLLAPSED_KEY, c ? "0" : "1");
            return !c;
          })
        }
      />

      <main className="main" id="main" tabIndex={-1}>
      <StatusStrip
        title={meta.title}
        hint={meta.hint}
        running={runs.running.length}
        pending={pendingCount}
        spend={spend}
        conn={{ state: conn, label: connLabel[conn] }}
        lastUpdated={lastUpdated ? new Date(lastUpdated).getTime() : null}
        theme={themeChoice}
        onTheme={setThemeChoice}
        onRefresh={refreshAll}
        onOpenPalette={() => setPaletteOpen(true)}
      />
      {activePrimary && <ViewTabs label={activePrimary.label} views={activePrimary.views} current={active.view} counts={viewCounts} />}

      <div className="content">
        {offline && (
          <div className="banner banner-error" role="alert">
            <strong>Not connected to the server.</strong>
            <p>Approvals, posts and other actions are NOT reaching it right now. Retrying every 10s — if this stays, check that the server is running, then reload.</p>
          </div>
        )}
        {/* The tabs of the optional modules: mounted while their module is on (their badges stay live), drawn only when chosen. */}
        <WorkItemsContext.Provider value={workItems}>
        {moduleTabs.map((t) => {
          const View = lazyTab(t);
          return (
            <ErrorBoundary key={t.id} name={t.label || "This screen"} quiet={shownTab !== t.id}>
            <Suspense fallback={shownTab === t.id ? <p className="faint">Loading…</p> : null}>
              <View
                tab={t}
                sections={moduleSections.filter((sec) => sec.tab === t.id)}
                active={shownTab === t.id}
                host={moduleHost}
                setNav={navSetterFor(t.id)}
                refreshSignal={resumeSignal + (refreshSignals[t.id] ?? 0)}
                focusId={focusItem?.tab === t.id ? focusItem.id : null}
                onFocusConsumed={clearFocusItem}
              />
            </Suspense>
            </ErrorBoundary>
          );
        })}
        </WorkItemsContext.Provider>
        {/* Each routed screen in a boundary of its own: one that cannot be drawn says so and leaves the shell standing. */}
        <ErrorBoundary name={meta.title || "This screen"} resetKey={screenKey}>
        {screen.kind === "module" ? null : shownTab === "ondemand" ? (
          <OnDemand
            data={onDemand}
            features={features}
            onToast={pushToast}
            prefill={onDemandPrefill}
            onPrefillConsumed={clearOnDemandPrefill}
            onOpenFeature={setOpenKey}
          />
        ) : shownTab === "settings" ? (
          <Settings onToast={pushToast} onboarding={onboarding} onResumeSetup={resumeSetup} onChanged={settingsChanged} />
        ) : shownTab === "repos" ? (
          <Repos onOpen={setOpenKey} onToast={pushToast} />
        ) : shownTab === "agents" ? (
          <InboxContext.Provider value={inboxActions}>
            <Agents runs={runs} features={features} onOpenTarget={openTarget} onToast={pushToast} />
          </InboxContext.Provider>
        ) : shownTab === "insights" ? (
          <div className="view-scroll">{route.view === "cost" ? <CostExplorer onOpenRun={(id) => openRun(id)} /> : <UsageView />}</div>
        ) : shownTab === "inbox" ? (
          <div className="view-scroll">
            <Inbox items={inbox.items} counts={inbox.counts} selectedId={route.inboxItem} now={now} loaded={inbox.loaded} error={inbox.error} busy={inboxBusy} stageLabel={stageLabel} onAct={(item, action, text) => void actOnInbox(item, action, text)} renderDiff={(key) => <FeatureDiff key={key} featureKey={key} />}
              automation={inbox.automation}
              onPauseAutomation={(paused) =>
                void setPaused(paused)
                  .then(() => pushToast(paused ? "Automation paused: nothing is started or decided automatically" : "Automation resumed", "ok"))
                  .catch((e: Error) => pushToast(`Failed: ${e.message}`, "err"))
                  .finally(refreshInbox)
              }
              onUndo={(id) =>
                void undoRecord(id)
                  .then(() => pushToast("Undone", "ok"))
                  .catch((e: Error) => pushToast(`Could not undo: ${e.message}`, "err"))
                  .finally(() => {
                    refreshInbox();
                    void refresh();
                  })
              }
            />
          </div>
        ) : (
          <>
        {pendingCount > 0 && (
          <p className="wk-waiting" role="status">
            <strong>{pendingCount}</strong> waiting for you.{" "}
            <Link to="/inbox">Open the inbox</Link>
          </p>
        )}
        {onboarding && !showWizard && <SetupReminder status={onboarding} onResume={resumeSetup} />}
        {onboarding && showWizard ? (
          // Nothing can appear on the board until the essentials are set up: the wizard takes its place.
          <Onboarding status={onboarding} productName={appConfig.app.name} onToast={pushToast} onChanged={settingsChanged} onSkip={skipSetup} onFinish={skipSetup} />
        ) : boardFeatures.length === 0 ? (
          <div className="empty-state">
            <h2>No Features Yet</h2>
            <p>
              Once the discovery cron finds tracker issues assigned to you, cards will
              appear here.
            </p>
          </div>
        ) : (
          <>
          <ActivityStrip activity={activity} now={now} />
          <Board
            features={boardFeatures}
            running={runs.running}
            recent={runs.recent}
            inbox={inboxOfKey}
            columns={appConfig.lifecycle.board}
            stageOrder={lifecycleOrder}
            now={now}
            onOpen={setOpenKey}
            onIntent={handleIntent}
            onRequestClose={requestClose}
            selectionReset={selectionReset}
          />
          </>
        )}
          </>
        )}
        </ErrorBoundary>
      </div>
      </main>

      {paletteOpen && <CommandPalette commands={commands} onRun={runCommand} onClose={() => setPaletteOpen(false)} />}

      {openFeature && (
        <ErrorBoundary name="This work item" resetKey={openFeature.key}>
        <Drawer
          feature={openFeature}
          busy={busyKeys.has(openFeature.key)}
          onClose={() => setOpenKey(null)}
          onIntent={handleIntent}
          onRequestClose={requestClose}
          moduleActions={itemActionModules.map((m) => {
            const Actions = lazyWorkItemActions(m.module, m.pack);
            return (
              <Suspense key={`${m.pack ?? ""}/${m.module}`} fallback={null}>
                <Actions feature={openFeature} busy={busyKeys.has(openFeature.key)} intent={handleIntent} />
              </Suspense>
            );
          })}
          nav={
            navQueue && navIndex >= 0
              ? {
                  index: navIndex,
                  total: navQueue.length,
                  done: navQueue.filter((k) => !attentionKeys.has(k)).length,
                  resolved: !attentionKeys.has(openFeature.key),
                  onPrev: () => stepNav(-1),
                  onNext: () => stepNav(1),
                }
              : undefined
          }
        />
        </ErrorBoundary>
      )}

      {newTaskOpen && (
        <NewTaskDialog
          onCancel={() => setNewTaskOpen(false)}
          onCreated={(key, analyzing, agentName) => {
            setNewTaskOpen(false);
            pushToast(analyzing ? `${key} created — ${agentName || "an agent"} has started on it` : `${key} created in ${stageLabel("backlog")}`, "ok");
            refresh();
            setOpenKey(key);
          }}
        />
      )}

      {closeKeys && closeFeatures.length > 0 && (
        <CloseDialog features={closeFeatures} onConfirm={confirmClose} onCancel={() => setCloseKeys(null)} />
      )}

      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`}>
            {t.text}
            {t.link && (
              <a className="link toast-link" href={t.link.href} target="_blank" rel="noreferrer">
                {t.link.label} ↗
              </a>
            )}
          </div>
        ))}
      </div>
    </div>
    </RunningContext.Provider>
  );
}
