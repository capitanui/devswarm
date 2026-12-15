import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { AgentSettings } from "../components/AgentSettings";
import { getIndex, type OnboardingStatus, type SettingsIndex } from "./api";
import { RestartNotice, type Toast } from "./bits";
import { ConnectorsSection } from "./Connectors";
import { EnvironmentSection, HarnessesSection, ModulesSection, ProjectsSection, SchedulesSection, ServerSection, WorkflowSection } from "./sections";
import { dirtySections, leaveMessage, listedSections, restartSections, searchSettings, staysOnSection, useDirtySections, type SectionEntry } from "./settingsModel";
import { SlackSection } from "./Slack";
import { Link } from "../shell/Link";
import { buildPath } from "../shell/router";
import { setNavigationGuard, useRoute } from "../shell/useRoute";
import { DensitySwitch, ThemeSwitch } from "../shell/ThemeSwitch";
import { useDensity, useThemeChoice } from "../shell/theme";
import { StateMark } from "../work/marks";

/**
 * The Settings page: a left sub-navigation with a search box, and one
 * section at a time. The section is part of the address
 * (/settings/<section>), so it can be linked to and survives a reload.
 *
 * The navigation marks a section where setup is not complete, one that
 * holds unsaved changes, and one whose saved values need a restart. Leaving
 * a section with unsaved changes — by a link, the navigation, the command
 * palette or closing the page — asks first.
 */

interface SectionDef extends SectionEntry {
  render: (p: { onToast: Toast; onChanged: () => void }) => ReactNode;
  /** Fills the page itself (its own scrolling and layout). */
  bare?: boolean;
}

export const SETTINGS_NAV: SectionDef[] = [
  { id: "environment", label: "Environment", hint: "Product name, who you are, profile import and export", terms: ["product name", "description", "identity", "tracker user", "code host login", "profile", "import", "export"], render: (p) => <EnvironmentSection {...p} /> },
  { id: "harnesses", label: "Harnesses", hint: "The agent CLIs found on this machine, the default one, and the model for each tier", terms: ["default harness", "fallbacks", "model tiers", "prices", "sandbox", "capabilities", "evidence", "harness per agent", "version", "path"], render: (p) => <HarnessesSection {...p} /> },
  { id: "connectors", label: "Connectors", hint: "The MCP servers agents reach outside services through", terms: ["MCP", "url", "command", "secrets", "tokens", "capabilities", "coverage", "presets", "test", "tools", "status", "used by"], render: (p) => <ConnectorsSection {...p} /> },
  { id: "projects", label: "Projects", hint: "The repositories the swarm works in", terms: ["repositories", "path", "default branch", "worktree", "code host repository"], render: (p) => <ProjectsSection {...p} /> },
  { id: "workflow", label: "Workflow", hint: "Stages and their agents, gates, and the tracker status map", terms: ["stages", "agent per stage", "gates", "approval", "status map", "transitions", "concurrency", "issue key pattern", "tracker"], render: (p) => <WorkflowSection {...p} /> },
  { id: "agents", label: "Agents", hint: "Every agent's prompt, tools and launch policy — with cost and cache per prompt version", terms: ["prompt", "tool allowlist", "model", "effort", "budget", "version history", "cost per version"], render: (p) => <AgentSettings onToast={p.onToast} />, bare: true },
  { id: "schedules", label: "Schedules", hint: "Background jobs: how often, which model, run now", terms: ["jobs", "cadence", "interval", "last run", "next run", "run now", "model"], render: (p) => <SchedulesSection {...p} /> },
  { id: "modules", label: "Modules", hint: "Optional features and packs", terms: ["optional modules", "packs", "enable", "disable", "navigation entries"], render: (p) => <ModulesSection {...p} /> },
  { id: "slack", label: "Slack", module: "slack", hint: "The Slack bot: create the app, store its tokens, say who may use it, test it, and see whether it is connected", terms: ["Slack bot", "bot token", "app-level token", "manifest", "member id", "Socket Mode", "test", "status", "connected", "direct messages"], render: (p) => <SlackSection {...p} /> },
  { id: "server", label: "Server", hint: "Address, API token location, data directory, audit log", terms: ["host", "port", "client port", "API token", "data directory", "audit log", "restart"], render: (p) => <ServerSection {...p} /> },
  { id: "appearance", label: "Appearance", hint: "Light or dark theme, and how densely the screens are set", terms: ["theme", "light", "dark", "system", "density", "compact", "comfortable"], render: () => <AppearanceSection /> },
];

/** The theme and the density: kept in this browser, not in the swarm's config. */
export function AppearanceSection() {
  const [choice, setChoice] = useThemeChoice();
  const [density, setDensity] = useDensity();
  return (
    <>
      <div className="st-card">
        <div className="st-card-head">
          <strong>Theme</strong>
        </div>
        <div className="st-card-body">
          <p className="st-hint">"System" follows the light or dark setting of this device and changes with it. The choice is kept in this browser.</p>
          <ThemeSwitch choice={choice} onChange={setChoice} />
        </div>
      </div>
      <div className="st-card">
        <div className="st-card-head">
          <strong>Density</strong>
        </div>
        <div className="st-card-body">
          <p className="st-hint">"Compact" tightens the spacing and the type a step, so more rows fit on the board, in a run's timeline and in lists. The choice is kept in this browser.</p>
          <DensitySwitch density={density} onChange={setDensity} />
        </div>
      </div>
    </>
  );
}

/** The sections, for the command palette and the navigation. */
export const SETTINGS_SECTIONS: { id: string; label: string; hint: string }[] = SETTINGS_NAV.map(({ id, label, hint }) => ({ id, label, hint }));

/** The navigation and its search box. Draws what it is given, so it can be rendered without a server. */
export function SettingsNav({ current, query, onQuery, incomplete, unsaved, restart, modulesOn }: { current: string; query: string; onQuery(q: string): void; incomplete: ReadonlySet<string>; unsaved: readonly string[]; restart: ReadonlySet<string>; /** The modules that are switched on: a module's own section is listed only for these. */ modulesOn?: readonly string[] }) {
  // A section that is one module's settings (Slack) is there while that module is on — or while it is the page shown.
  const nav = useMemo(() => listedSections(SETTINGS_NAV, modulesOn, current), [modulesOn, current]);
  const hits = useMemo(() => searchSettings(nav, query), [nav, query]);
  const searching = query.trim().length > 0;
  const shown = searching ? hits.map((h) => ({ section: nav.find((s) => s.id === h.id) as SectionDef, terms: h.terms })) : nav.map((section) => ({ section, terms: [] as string[] }));
  return (
    <nav className="st-nav" aria-label="Settings sections">
      <label className="st-search">
        <span className="sr-only">Search the settings</span>
        <input type="search" className="input" placeholder="Search settings" value={query} onChange={(e) => onQuery(e.target.value)} />
      </label>
      {searching && (
        <p className="st-search-count" role="status">
          {hits.length === 0 ? "No section matches" : `${hits.length} ${hits.length === 1 ? "section" : "sections"}`}
        </p>
      )}
      <ul className="st-nav-list">
        {shown.map(({ section: s, terms }) => (
          <li key={s.id}>
            <Link to={buildPath({ section: "settings", view: s.id })} className={`st-nav-item${s.id === current ? " is-on" : ""}`} aria-current={s.id === current ? "page" : undefined} title={s.hint}>
              <span className="st-nav-label">{s.label}</span>
              {incomplete.has(s.id) && <StateMark icon="warn" tone="warn" label="Setup not complete" compact />}
              {unsaved.includes(s.id) && <StateMark icon="waiting" tone="info" label="Unsaved changes" compact />}
              {restart.has(s.id) && <StateMark icon="bounce" tone="warn" label="Restart needed" compact />}
              {terms.length > 0 && <span className="st-nav-terms">{terms.slice(0, 4).join(", ")}</span>}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function Settings({ onToast, onboarding, onResumeSetup, onChanged }: { onToast: Toast; onboarding: OnboardingStatus | null; onResumeSetup: () => void; onChanged: () => void }) {
  const route = useRoute();
  const section = route.section === "settings" && SETTINGS_NAV.some((s) => s.id === route.view) ? route.view : SETTINGS_NAV[0].id;
  const [index, setIndex] = useState<SettingsIndex | null>(null);

  const refresh = useCallback(() => {
    getIndex()
      .then(setIndex)
      .catch(() => undefined);
  }, []);
  useEffect(refresh, [refresh]);
  const changed = useCallback(() => {
    refresh();
    onChanged();
  }, [refresh, onChanged]);

  const current = SETTINGS_NAV.find((s) => s.id === section) ?? SETTINGS_NAV[0];
  // Which sections still lack something essential, from the onboarding status.
  const incomplete = new Set((onboarding?.steps ?? []).filter((s) => s.essential && !s.done).map((s) => s.section));
  const unsaved = useDirtySections();
  const restart = useMemo(() => restartSections(index?.restartNeeded ?? [], SETTINGS_NAV.map((s) => s.id)), [index]);
  const [query, setQuery] = useState("");

  // Unsaved changes: a move to another screen asks first; so does closing or reloading the page.
  const currentId = current.id;
  useEffect(
    () =>
      setNavigationGuard((to) => {
        const d = dirtySections();
        if (!d.length || staysOnSection(to, currentId)) return true;
        return window.confirm(leaveMessage(d.map((id) => SETTINGS_NAV.find((s) => s.id === id)?.label ?? id)));
      }),
    [currentId],
  );
  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => {
      if (!dirtySections().length) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, []);

  return (
    <div className="st-page">
      <SettingsNav current={current.id} query={query} onQuery={setQuery} incomplete={incomplete} unsaved={unsaved} restart={restart} modulesOn={index?.modulesOn} />
      <div className={`st-main${current.bare ? " st-main-bare" : ""}`}>
        {!current.bare && (
          <header className="st-head">
            <h2 className="st-title">{current.label}</h2>
            <p className="st-sub-head">{current.hint}</p>
            {unsaved.includes(current.id) && (
              <p className="st-unsaved" role="status">
                <StateMark icon="waiting" tone="info" label="Unsaved changes — save or discard them below" />
              </p>
            )}
          </header>
        )}
        {onboarding && !onboarding.complete && !current.bare && (
          <div className="banner banner-warn st-notice">
            Setup is not complete — missing: {onboarding.steps.filter((s) => s.essential && !s.done).map((s) => s.title.toLowerCase()).join(", ")}.{" "}
            <button type="button" className="link-btn" onClick={onResumeSetup}>
              Open the setup wizard
            </button>
          </div>
        )}
        {index && index.restartNeeded.length > 0 && !current.bare && current.id !== "modules" && current.id !== "server" && <RestartNotice paths={index.restartNeeded} />}
        {current.render({ onToast, onChanged: changed })}
      </div>
    </div>
  );
}
