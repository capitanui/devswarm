import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { RestartButton } from "./Restart";
import {
  SettingsError,
  checkWorkflow,
  exportProfile,
  getAudit,
  getHarnesses,
  probeHarness,
  getSchedules,
  importProfile,
  getModuleProcesses,
  type ModuleProcessInfo,
  runJob,
  type AuditEntry,
  type FieldError,
  type HarnessProbe,
  type HarnessReport,
  type ImportResult,
  type JobInfo,
  type StdioCommand,
} from "./api";
import { Check, ConfirmCommand, Dialog, Field, Group, KeyValues, LayerTag, Notices, SaveBar, SectionState, Text, fromList, toList, useSectionForm, type SectionProps } from "./bits";
import { HarnessCapabilityTable } from "./Overview";
import { AutomationBar, AutomationGroup, useAutomation, useAutomationPanel } from "./Automation";
import { stageMark } from "./automationModel";
import { PacksGroup, packBrings } from "./Packs";
import { WorkflowDiagram, diagramNodes } from "./WorkflowDiagram";
import { WorkflowEditor, type WorkflowEditorMeta } from "./WorkflowEditor";
import { TemplateConfirm, WorkflowBar, WorkflowCanvasView, readViewMode, storeViewMode, type WorkflowViewMode } from "./WorkflowStudio";
import { canRedo, canUndo, followStatusMap, fromTemplate, historyOf, problemsOf, record, redo, templateOf, undo, type History, type StageDraft, type StatusTarget, type TemplateInfo, type WorkflowDraft } from "./workflowModel";
import { lifecycleFrom, type Lifecycle } from "../work/workflow";
import { agentNameOf, useAppConfig } from "../appConfig";
import { StateMark } from "../work/marks";
import { Link } from "../shell/Link";
import { buildPath } from "../shell/router";

/**
 * The Settings sections that are plain forms over one config section each
 * (engine/settings.ts). Connectors has its own file; Agents is the existing
 * agent settings view.
 */

const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

interface EnvironmentValue {
  app: { name: string; description: string };
  identity: { trackerUser?: string; codeHostLogin?: string };
}

export function EnvironmentSection({ onToast, onChanged, embedded }: SectionProps) {
  const form = useSectionForm<EnvironmentValue>("environment", onToast, onChanged);
  const d = form.draft;
  return (
    <SectionState form={form}>
      {d && (
        <>
          <Notices message={form.message} errors={form.errors.filter((e) => !/^(app|identity)\./.test(e.path))} warnings={form.warnings} restart={form.restart} />
          {!embedded && (
            <Group title="Product" hint="What this swarm is called in the UI, in agent prompts and in what agents write." actions={<LayerTag layer={form.view?.layers.app} />}>
              <div className="st-grid">
                <Field label="Name" error={form.err("app.name")}>
                  <Text value={d.app.name} onChange={(name) => form.edit((x) => void (x.app.name = name))} />
                </Field>
                <Field label="Description" hint="One line; shown under the name." error={form.err("app.description")} wide>
                  <Text value={d.app.description} onChange={(description) => form.edit((x) => void (x.app.description = description))} />
                </Field>
              </div>
            </Group>
          )}
          <Group title="Identity" hint="Who you are on the tracker and on the code host. Agents use these to find your issues and your pull requests." actions={<LayerTag layer={form.view?.layers.identity} />}>
            <div className="st-grid">
              <Field label="Tracker user" hint="Your e-mail address or user name on the tracker." error={form.err("identity.trackerUser")}>
                <Text value={d.identity.trackerUser} onChange={(v) => form.edit((x) => void (x.identity.trackerUser = v))} placeholder="you@example.com" />
              </Field>
              <Field label="Code host login" hint="Your user name on the code host." error={form.err("identity.codeHostLogin")}>
                <Text value={d.identity.codeHostLogin} onChange={(v) => form.edit((x) => void (x.identity.codeHostLogin = v))} />
              </Field>
            </div>
          </Group>
          <SaveBar dirty={form.dirty} busy={form.busy} onSave={() => void form.save()} onReset={form.reset} />
          {!embedded && <ProfileTransfer onToast={onToast} onChanged={() => { form.reload(); onChanged?.(); }} />}
        </>
      )}
    </SectionState>
  );
}

/** Export the committable profile as a file; import one, after a preview. */
function ProfileTransfer({ onToast, onChanged }: SectionProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<{ profile: unknown; preview: ImportResult } | null>(null);
  const [confirm, setConfirm] = useState<StdioCommand[] | null>(null);
  const [error, setError] = useState<SettingsError | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const download = async () => {
    try {
      const out = await exportProfile();
      const url = URL.createObjectURL(new Blob([`${JSON.stringify(out, null, 2)}\n`], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = "swarm-profile.json";
      a.click();
      URL.revokeObjectURL(url);
      setNotes([
        ...out.notes,
        ...(out.secretsNeeded.length ? [`Secrets to set on the other machine: ${out.secretsNeeded.join(", ")}`] : []),
        ...(out.envNeeded.length ? [`Environment variables it expects: ${out.envNeeded.join(", ")}`] : []),
      ]);
      onToast("Profile exported", "ok");
    } catch (e) {
      onToast(`Export failed: ${(e as Error).message}`, "err");
    }
  };

  const chosen = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    try {
      const profile = JSON.parse(await file.text());
      setPending({ profile, preview: await importProfile(profile, { dryRun: true }) });
    } catch (e) {
      setError(e instanceof SettingsError ? e : new SettingsError(400, { error: `Not a profile file: ${(e as Error).message}` }));
    } finally {
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const apply = async (confirmed: boolean) => {
    if (!pending) return;
    const stdio = pending.preview.stdio;
    if (stdio.length && !confirmed) return setConfirm(stdio);
    setBusy(true);
    try {
      const res = await importProfile(pending.profile, { confirmArgv: Object.fromEntries(stdio.map((s) => [s.id, s.argv])) });
      onToast(`Profile imported — ${res.changed.length} setting${res.changed.length === 1 ? "" : "s"} changed`, "ok");
      setPending(null);
      setConfirm(null);
      onChanged?.();
    } catch (e) {
      setError(e as SettingsError);
      setConfirm(null);
      setPending(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Group title="Profile" hint="The profile is everything about this swarm that can be shared: product, tracker, projects, workflow, schedules, connectors. It holds no secret, no identity and no path of this machine.">
      <div className="st-row">
        <button type="button" className="btn" onClick={() => void download()}>
          Export Profile
        </button>
        <button type="button" className="btn" onClick={() => fileRef.current?.click()}>
          Import Profile…
        </button>
        <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => void chosen(e.target.files?.[0])} />
      </div>
      {notes.length > 0 && <Notices warnings={notes} />}
      {error && <Notices message={error.message} errors={error.errors} />}
      {pending && !confirm && (
        <Dialog
          title="Import This Profile?"
          wide
          onClose={() => setPending(null)}
          actions={
            <>
              <button type="button" className="btn btn-ghost" onClick={() => setPending(null)}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void apply(false)}>
                {busy ? "Importing…" : "Import"}
              </button>
            </>
          }
        >
          <p className="modal-sub">It replaces the shared profile of this swarm: what the file does not have is removed. Your identity, secrets, checkout paths and server address stay as they are.</p>
          {pending.preview.removed.length > 0 && (
            <div className="banner banner-warn st-notice" role="alert">
              <strong>The import removes {pending.preview.removed.length === 1 ? "this" : `these ${pending.preview.removed.length}`} from the config:</strong>
              <ul className="st-list st-paths">
                {pending.preview.removed.map((c) => (
                  <li key={c}>
                    <code>{c}</code>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {pending.preview.kept.length > 0 && <Notices warnings={pending.preview.kept.map((k) => `Kept as it is here (the file left it out as machine-specific): ${k}`)} />}
          {pending.preview.changed.length === 0 ? (
            <p className="st-hint">Nothing would change.</p>
          ) : (
            <>
              <p className="st-hint">Settings that would change ({pending.preview.changed.length}):</p>
              <ul className="st-list st-paths">
                {pending.preview.changed.map((c) => (
                  <li key={c}>
                    <code>{c}</code>
                  </li>
                ))}
              </ul>
            </>
          )}
          {pending.preview.ignored.length > 0 && <Notices warnings={pending.preview.ignored.map((i) => `Ignored: ${i}`)} />}
          {pending.preview.warnings.length > 0 && <Notices warnings={pending.preview.warnings} />}
        </Dialog>
      )}
      {confirm && <ConfirmCommand what="This profile contains connectors that run a program." commands={confirm} busy={busy} onCancel={() => setConfirm(null)} onConfirm={() => void apply(true)} />}
    </Group>
  );
}

// ---------------------------------------------------------------------------
// Harnesses
// ---------------------------------------------------------------------------

interface PriceValue {
  input: number;
  cachedInput?: number;
  output: number;
  cacheWrite?: number;
}

interface HarnessesValue {
  harness: { default: string; fallbacks?: string[]; agents?: Record<string, { harness?: string; fallbacks?: string[] }> };
  harnesses: Record<string, { tiers?: Record<string, string>; prices?: Record<string, PriceValue>; sandbox?: string; networkAccess?: boolean }>;
}

/** "harness, fallback, fallback": the first runs the agent, the rest are tried after it. */
const agentRow = (o: { harness?: string; fallbacks?: string[] }): string => [o.harness ?? "", ...(o.fallbacks ?? [])].join(", ");
const agentOf = (text: string): { harness?: string; fallbacks?: string[] } => {
  const [first, ...rest] = text.split(",").map((x) => x.trim());
  const fallbacks = rest.filter(Boolean);
  return { ...(first ? { harness: first } : {}), ...(fallbacks.length ? { fallbacks } : {}) };
};

/** "input, cached input, output" in USD per million tokens; with two numbers the cached price is the input price. */
const priceRow = (p: PriceValue): string => (p.cachedInput === undefined ? [p.input, p.output] : [p.input, p.cachedInput, p.output]).join(", ");
const priceOf = (text: string): PriceValue => {
  const parts = text.split(",").map((x) => x.trim());
  // What is not a number goes to the server as typed, which says what is wrong with it.
  const num = (raw: string | undefined) => (raw !== undefined && raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : ((raw ?? "") as unknown as number));
  return parts.length >= 3 ? { input: num(parts[0]), cachedInput: num(parts[1]), output: num(parts[2]) } : { input: num(parts[0]), output: num(parts[1]) };
};

/** What each capability flag means, for the Detected cards. */
const CAPABILITY_LABELS: Record<string, string> = {
  subagents: "native sub-agents",
  agentTeams: "agents message each other",
  resume: "session resume",
  forkOnResume: "resume into a new session",
  callerSessionId: "session id chosen at launch",
  agentDefinitions: "agent definitions",
  hooks: "pre-tool-use hooks",
  budgetCap: "own cost cap",
  reportsCost: "reports cost",
  toolAllowlist: "allowlist for all tools",
  mcpToolAllowlist: "allowlist for connector tools",
  strictMcp: "explicit connector set per run",
  settingsIsolation: "ignores user settings",
  effort: "reasoning effort",
  fallbackModel: "fallback model",
};

/** The "Run probe" button of a harness and what the last probe found. A probe asks the CLI for its version; it starts no run. */
export function HarnessProbeResult({ name, state, onRun }: { name: string; state: HarnessProbe | "running" | { error: string } | undefined; onRun(): void }) {
  const done = state && state !== "running" && !("error" in state) ? state : null;
  return (
    <div className="st-probe-wrap">
      <div className="st-probe-head">
        <button type="button" className="btn btn-sm" disabled={state === "running"} onClick={onRun} aria-label={`Run probe of ${name}`}>
          {state === "running" ? "Probing…" : "Run probe"}
        </button>
        <span role="status">
          {done && <StateMark icon={done.ok ? "ok" : "error"} tone={done.ok ? "ok" : "error"} label={`Probe ${done.ok ? "passed" : "failed"} · ${done.ms} ms`} />}
          {state && state !== "running" && "error" in state && <StateMark icon="error" tone="error" label={`Probe could not run: ${state.error}`} />}
        </span>
      </div>
      {done && (
        <ul className="st-probe">
          {done.checks.map((c) => (
            <li key={c.name}>
              <StateMark icon={c.ok ? "ok" : "error"} tone={c.ok ? "ok" : "error"} label={c.ok ? "Passed" : "Failed"} compact />
              <span>
                {c.name}
                {c.detail ? <span className="faint"> — {c.detail}</span> : null}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function HarnessesSection({ onToast, onChanged, embedded }: SectionProps) {
  const form = useSectionForm<HarnessesValue>("harnesses", onToast, onChanged);
  const [report, setReport] = useState<HarnessReport | null>(null);
  const [checking, setChecking] = useState(false);
  const detect = useCallback(() => {
    setChecking(true);
    getHarnesses()
      .then(setReport)
      .catch(() => setReport(null))
      .finally(() => setChecking(false));
  }, []);
  useEffect(detect, [detect]);
  // A probe of one harness, run when asked for: what it found, by harness.
  const [probes, setProbes] = useState<Record<string, HarnessProbe | "running" | { error: string }>>({});
  const probe = useCallback((id: string) => {
    setProbes((p) => ({ ...p, [id]: "running" }));
    probeHarness(id)
      .then((r) => {
        setProbes((p) => ({ ...p, [id]: r }));
        detect();
      })
      .catch((e) => setProbes((p) => ({ ...p, [id]: { error: (e as Error).message } })));
  }, [detect]);
  const d = form.draft;
  return (
    <SectionState form={form}>
      {d && (
        <>
          <Notices message={form.message} errors={form.errors} warnings={form.warnings} restart={form.restart} />
          <Group
            title="Detected"
            hint="A harness is the agent CLI that runs each agent. Detection looks for the CLI on PATH and asks it for its version; it never starts a run."
            actions={
              <button type="button" className="btn btn-sm" disabled={checking} onClick={detect}>
                {checking ? "Checking…" : "Check Again"}
              </button>
            }
          >
            {!report ? (
              <p className="faint">{checking ? "Looking for harness CLIs…" : "Could not check."}</p>
            ) : (
              <div className="st-cards">
                {report.harnesses.map((h) => (
                  <div className="st-card" key={h.id}>
                    <div className="st-card-head">
                      <strong>{h.displayName}</strong>
                      <span className={`vchip vchip-${h.available ? "ok" : "bad"}`}>{h.available ? "installed" : "not found"}</span>
                      {d.harness.default === h.id && <span className="pill pill-label">default</span>}
                    </div>
                    <div className="st-card-body">
                      {h.available ? (
                        <>
                          <div>
                            <span className="st-k">Version</span> {h.version ?? <span className="faint">unknown{h.versionError ? ` — ${h.versionError}` : ""}</span>}
                          </div>
                          <div>
                            <span className="st-k">Path</span> <code>{h.path}</code>
                          </div>
                        </>
                      ) : (
                        <p className="st-hint">Its CLI is not on the PATH of the swarm server. Install it, make sure the server's PATH includes it, then check again.</p>
                      )}
                      <HarnessProbeResult name={h.displayName} state={probes[h.id]} onRun={() => probe(h.id)} />
                      {!h.capabilities.budgetCap && <p className="st-hint">No cost cap of its own: the swarm stops a run when the cost computed from its price table passes the budget, and at its wall-clock limit.</p>}
                      {!h.capabilities.toolAllowlist && <p className="st-hint">No allowlist for built-in tools: runs are limited by connector tools and the sandbox — weaker isolation than a per-tool allowlist.</p>}
                    </div>
                  </div>
                ))}
                {!report.defaultRegistered && <div className="banner banner-error">The default harness "{report.default}" is not one this build can run. Choose another below.</div>}
              </div>
            )}
          </Group>
          {report && report.harnesses.length > 0 && (
            <Group title="Capabilities" hint="What each harness can do, and how that is known: read from the CLI's help, taken from its documentation, or seen in use. A capability that is not established counts as absent, and the engine does the job another way or refuses the run.">
              <HarnessCapabilityTable harnesses={report.harnesses} labels={CAPABILITY_LABELS} />
            </Group>
          )}
          <Group title="Default harness" hint="Runs every agent that does not name another." actions={<LayerTag layer={form.view?.layers.harness} />}>
            <Field label="Harness" error={form.err("harness.default")}>
              <select className="select" value={d.harness.default} onChange={(e) => form.edit((x) => void (x.harness.default = e.target.value))}>
                {[...new Set([...(report?.harnesses.map((h) => h.id) ?? []), d.harness.default])].map((id) => (
                  <option key={id} value={id}>
                    {report?.harnesses.find((h) => h.id === id)?.displayName ?? id}
                  </option>
                ))}
              </select>
            </Field>
            {!embedded && (
              <Field
                label="Fallbacks"
                hint="Tried in this order when the chosen harness is not installed, lacks something the agent needs, or its run ends on a transient failure (rate limit, outage). A fallback is a fresh run: a session is never continued on another harness."
                error={form.err("harness.fallbacks")}
              >
                <Text mono value={fromList(d.harness.fallbacks)} placeholder="none" onChange={(v) => form.edit((x) => void (x.harness.fallbacks = toList(v)))} />
              </Field>
            )}
          </Group>
          {!embedded && (
            <Group title="Per agent" hint="The harness an agent runs on, then its fallbacks, comma-separated — e.g. “codex, claude-code”. Wins over the agent definition's own harness. An agent that hands work to sub-agents is only run on a harness that has native sub-agents." actions={<LayerTag layer={form.view?.layers.harness} />}>
              <KeyValues
                value={Object.fromEntries(Object.entries(d.harness.agents ?? {}).map(([agent, o]) => [agent, agentRow(o)]))}
                onChange={(v) => form.edit((x) => void (x.harness.agents = Object.fromEntries(Object.entries(v).map(([agent, text]) => [agent, agentOf(text)]))))}
                keyLabel="Agent id"
                valueLabel="Harness, fallbacks"
                keyPlaceholder="agent-id"
                valuePlaceholder="harness, fallback, …"
                addLabel="Add Agent"
              />
            </Group>
          )}
          {!embedded && (
            <Group title="Prices" hint="For a harness that reports tokens but not cost: USD per million tokens as “input, cached input, output” (or “input, output”), per model. The entry “default” prices any other model, including the CLI's own default. Without a price the cost reads as 0 and a budget cannot be enforced.">
              {(report?.harnesses ?? []).filter((h) => !h.capabilities.reportsCost).map((h) => (
                <div className="st-sub" key={h.id}>
                  <h4 className="st-sub-title">{h.displayName}</h4>
                  <KeyValues
                    value={Object.fromEntries(Object.entries(d.harnesses[h.id]?.prices ?? {}).map(([model, price]) => [model, priceRow(price)]))}
                    onChange={(v) => form.edit((x) => void ((x.harnesses[h.id] ??= {}).prices = Object.fromEntries(Object.entries(v).map(([model, text]) => [model, priceOf(text)]))))}
                    keyLabel="Model"
                    valueLabel="Prices"
                    keyPlaceholder="model name or default"
                    valuePlaceholder="input, cached input, output"
                    addLabel="Add Price"
                  />
                  <Field label="Sandbox" hint="Default: by the agent's abilities — read-only for an agent that only reads, workspace-write otherwise. Full access switches the sandbox off." error={form.err(`harnesses.${h.id}.sandbox`)}>
                    <select className="select" value={d.harnesses[h.id]?.sandbox ?? ""} onChange={(e) => form.edit((x) => void ((x.harnesses[h.id] ??= {}).sandbox = e.target.value))}>
                      <option value="">by the agent's abilities</option>
                      <option value="read-only">read-only</option>
                      <option value="workspace-write">workspace-write</option>
                      <option value="danger-full-access">danger-full-access (no sandbox)</option>
                    </select>
                  </Field>
                </div>
              ))}
            </Group>
          )}
          {!embedded && (
            <Group title="Model per tier" hint="Agents ask for a tier, not a model. This maps each tier to the model name the harness is given. Leave a field empty for the built-in model." actions={<LayerTag layer={form.view?.layers.harnesses} />}>
              {[...new Set([...(report?.harnesses.map((x) => x.id) ?? []), ...Object.keys(d.harnesses)])].map((id) => (
                <div className="st-sub" key={id}>
                  <h4 className="st-sub-title">{report?.harnesses.find((x) => x.id === id)?.displayName ?? id}</h4>
                  <div className="st-grid st-grid-3">
                    {(report?.tiers ?? Object.keys(d.harnesses[id]?.tiers ?? {})).map((tier) => (
                      <Field key={tier} label={tier} error={form.err(`harnesses.${id}.tiers.${tier}`)}>
                        <Text mono value={d.harnesses[id]?.tiers?.[tier]} onChange={(v) => form.edit((x) => void (((x.harnesses[id] ??= {}).tiers ??= {})[tier] = v))} />
                      </Field>
                    ))}
                  </div>
                </div>
              ))}
            </Group>
          )}
          <SaveBar dirty={form.dirty} busy={form.busy} onSave={() => void form.save()} onReset={form.reset} />
        </>
      )}
    </SectionState>
  );
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

interface Project {
  name: string;
  repo?: string;
  path?: string;
  defaultBranch?: string;
  build?: string;
  test?: string;
  lint?: string;
  description?: string;
}

interface ProjectsValue {
  codeHost: { provider: string; host?: string; org?: string };
  projects: Project[];
}

interface ProjectsMeta {
  codeHostProviders: Array<{ id: string; label: string; defaultHost: string }>;
  checkouts: Record<string, { resolved?: string; exists: boolean; problem?: string }>;
}

export function ProjectsSection({ onToast, onChanged, embedded }: SectionProps) {
  const form = useSectionForm<ProjectsValue, ProjectsMeta>("projects", onToast, onChanged);
  const d = form.draft;
  const meta = form.view?.meta;
  const setProject = (i: number, patch: Partial<Project>) => form.edit((x) => void (x.projects[i] = { ...x.projects[i], ...patch }));
  return (
    <SectionState form={form}>
      {d && (
        <>
          <Notices message={form.message} errors={form.errors.filter((e) => !/^(projects\[|codeHost\.)/.test(e.path))} warnings={form.warnings} restart={form.restart} />
          {!embedded && (
            <Group title="Code host" hint="Where the repositories live. A bare repository name is looked up under the default owner." actions={<LayerTag layer={form.view?.layers.codeHost} />}>
              <div className="st-grid st-grid-3">
                <Field label="Provider" error={form.err("codeHost.provider")}>
                  <select className="select" value={d.codeHost.provider} onChange={(e) => form.edit((x) => void (x.codeHost.provider = e.target.value))}>
                    {(meta?.codeHostProviders ?? [{ id: d.codeHost.provider, label: d.codeHost.provider, defaultHost: "" }]).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Host" hint="Only for a self-hosted instance." error={form.err("codeHost.host")}>
                  <Text mono value={d.codeHost.host} placeholder={meta?.codeHostProviders.find((p) => p.id === d.codeHost.provider)?.defaultHost} onChange={(v) => form.edit((x) => void (x.codeHost.host = v))} />
                </Field>
                <Field label="Default owner" hint="Organisation or user." error={form.err("codeHost.org")}>
                  <Text mono value={d.codeHost.org} onChange={(v) => form.edit((x) => void (x.codeHost.org = v))} />
                </Field>
              </div>
            </Group>
          )}
          <Group
            title="Projects"
            hint="The repositories agents may work in. The local path is where the checkout is on this machine; everything else is shared."
            actions={<LayerTag layer={form.view?.layers.projects} />}
          >
            {d.projects.length === 0 && <p className="faint">No project yet. Add the first repository the swarm should work in.</p>}
            {d.projects.map((p, i) => {
              const at = `projects[${i}]`;
              const checkout = meta?.checkouts[p.name];
              return (
                <div className="st-card" key={i}>
                  <div className="st-card-head">
                    <strong>{p.name || "New project"}</strong>
                    {p.path && checkout && p.path === form.view?.value.projects.find((x) => x.name === p.name)?.path && (
                      <span className={`vchip vchip-${checkout.exists ? "ok" : "warn"}`}>{checkout.exists ? "checkout found" : "no folder at this path"}</span>
                    )}
                    <span className="st-spacer" />
                    <button type="button" className="btn btn-ghost btn-sm btn-danger" onClick={() => form.edit((x) => void x.projects.splice(i, 1))}>
                      Remove
                    </button>
                  </div>
                  <div className="st-grid st-grid-3">
                    <Field label="Name" hint="Short id used in prompts and on cards." error={form.err(`${at}.name`)}>
                      <Text mono value={p.name} onChange={(name) => setProject(i, { name })} />
                    </Field>
                    <Field label="Remote" hint="owner/repo on the code host." error={form.err(`${at}.repo`)}>
                      <Text mono value={p.repo} placeholder="owner/repo" onChange={(repo) => setProject(i, { repo })} />
                    </Field>
                    <Field label="Default branch" error={form.err(`${at}.defaultBranch`)}>
                      <Text mono value={p.defaultBranch} placeholder="main" onChange={(defaultBranch) => setProject(i, { defaultBranch })} />
                    </Field>
                    <Field label="Local path" hint="Checkout on this machine. Not shared." error={form.err(`${at}.path`)} wide>
                      <Text mono value={p.path} placeholder="~/work/repo" onChange={(path) => setProject(i, { path })} />
                    </Field>
                    <Field label="Build command" error={form.err(`${at}.build`)}>
                      <Text mono value={p.build} onChange={(build) => setProject(i, { build })} />
                    </Field>
                    <Field label="Test command" error={form.err(`${at}.test`)}>
                      <Text mono value={p.test} onChange={(test) => setProject(i, { test })} />
                    </Field>
                    <Field label="Lint command" error={form.err(`${at}.lint`)}>
                      <Text mono value={p.lint} onChange={(lint) => setProject(i, { lint })} />
                    </Field>
                    {!embedded && (
                      <Field label="Description" hint="What this repository is, for the agents." error={form.err(`${at}.description`)} wide>
                        <Text value={p.description} onChange={(description) => setProject(i, { description })} />
                      </Field>
                    )}
                  </div>
                </div>
              );
            })}
            <button type="button" className="btn btn-sm st-add" onClick={() => form.edit((x) => void x.projects.push({ name: "" }))}>
              Add Project
            </button>
          </Group>
          <SaveBar dirty={form.dirty} busy={form.busy} onSave={() => void form.save()} onReset={form.reset} />
        </>
      )}
    </SectionState>
  );
}

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------


interface WorkflowValue {
  workflow: WorkflowDraft;
  tracker: {
    provider: string;
    label?: string;
    team: string;
    project?: string;
    issueUrlTemplate: string;
    keyPattern: string;
    statusMap?: Record<string, StatusTarget>;
    [k: string]: unknown;
  };
}

interface WorkflowMeta extends WorkflowEditorMeta {
  stages: string[];
  mappableStages: string[];
  effectiveStatusMap: Record<string, StatusTarget>;
  statusMapIsDefault: boolean;
}

const stageName = (id: string) => id.replace(/_/g, " ");
const targetStatus = (t: StatusTarget | undefined) => (typeof t === "string" ? t : t?.status ?? "");
const targetTransition = (t: StatusTarget | undefined) => (typeof t === "string" ? "" : t?.transition ?? "");
const makeTarget = (status: string, transition: string): StatusTarget => (transition.trim() ? { transition: transition.trim(), ...(status.trim() ? { status: status.trim() } : {}) } : status);

/** The server's check of the workflow in the form: its problems, and the lifecycle it would make (drawn by the diagram). */
function useWorkflowCheck(workflow: WorkflowDraft | undefined): { errors: FieldError[]; warnings: string[]; lifecycle: Lifecycle | null; checking: boolean } {
  const [state, setState] = useState<{ of: string; errors: FieldError[]; warnings: string[]; lifecycle: Lifecycle | null }>({ of: "", errors: [], warnings: [], lifecycle: null });
  const key = workflow ? JSON.stringify(workflow.stages) : "";
  useEffect(() => {
    if (!key) return;
    let alive = true;
    // A pause, so a word being typed is not checked letter by letter.
    const timer = setTimeout(() => {
      checkWorkflow({ stages: JSON.parse(key) })
        .then((r) => alive && setState({ of: key, errors: r.errors, warnings: r.warnings, lifecycle: lifecycleFrom(r.lifecycle) }))
        .catch(() => alive && setState((s) => ({ ...s, of: key })));
    }, 250);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [key]);
  return { errors: state.errors, warnings: state.warnings, lifecycle: state.lifecycle, checking: state.of !== key };
}

/** What undo and redo walk: the stages and the tracker status map, which follows them. */
interface WorkflowSnap {
  stages: StageDraft[];
  statusMap?: Record<string, StatusTarget>;
}

export function WorkflowSection({ onToast, onChanged, embedded }: SectionProps) {
  const form = useSectionForm<WorkflowValue, WorkflowMeta>("workflow", onToast, onChanged);
  const app = useAppConfig();
  const d = form.draft;
  const meta = form.view?.meta;
  const check = useWorkflowCheck(embedded ? undefined : d?.workflow);
  // Automation on the same picture: a badge on each stage, and the lane of what is not a stage.
  const automation = useAutomation();
  const autoPanel = useAutomationPanel(automation, onToast);
  const drawn = check.lifecycle ?? app.lifecycle;
  const marks = Object.fromEntries(drawn.stages.map((st) => [st.id, stageMark(automation.view, st)]));
  // The problems of the definition as it stands in the form; those of a refused save until the form is checked again.
  const workflowErrors = check.checking && form.errors.some((e) => e.path.startsWith("workflow")) ? form.errors : check.errors;
  // "Nothing was saved" is about the form as it was refused: once what was wrong with the definition is corrected (the check of the form as it stands finds nothing, and no other field was refused), it no longer applies.
  const refusalSettled = form.editedSinceRefusal && !check.checking && check.errors.length === 0 && form.errors.every((e) => /^workflow(\.|$)/.test(e.path));
  // The stages a status can be mapped for follow the form: a stage added here can be mapped before it is saved.
  const mappable = d && meta ? [...new Set([...d.workflow.stages.filter((s) => s.kind !== "terminal" && s.id).map((s) => s.id), "done", "canceled"])] : [];
  // The map being edited: the stored one, or the one the stages give until the first edit.
  const map = d?.tracker.statusMap ?? meta?.effectiveStatusMap ?? {};

  // Two views of one draft: the canvas and the list. Which is shown is kept in this browser; a narrow screen opens the list.
  const [mode, setMode] = useState<WorkflowViewMode>(readViewMode);
  const chooseMode = (m: WorkflowViewMode) => {
    setMode(m);
    storeViewMode(m);
  };
  // The editing session's history: every edit of the stages (in either view) and of the status map is a step; a save, a discard and a reload start it again.
  const [history, setHistory] = useState<History<WorkflowSnap> | null>(null);
  const stored = form.view?.value;
  const storedKey = stored ? JSON.stringify([stored.workflow.stages, stored.tracker.statusMap ?? null]) : "";
  useEffect(() => {
    if (stored) setHistory(historyOf<WorkflowSnap>({ stages: stored.workflow.stages, ...(stored.tracker.statusMap ? { statusMap: stored.tracker.statusMap } : {}) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storedKey]);
  const put = (snap: WorkflowSnap) =>
    form.edit((x) => {
      x.workflow.stages = structuredClone(snap.stages);
      x.workflow.template = templateOf(snap.stages, meta?.templates ?? []);
      if (snap.statusMap === undefined) delete x.tracker.statusMap;
      else x.tracker.statusMap = structuredClone(snap.statusMap);
    });
  const commit = (snap: WorkflowSnap, tag?: string) => {
    const now: WorkflowSnap = { stages: d?.workflow.stages ?? [], ...(d?.tracker.statusMap ? { statusMap: d.tracker.statusMap } : {}) };
    setHistory((h) => record(h ?? historyOf(now), snap, tag));
    put(snap);
  };
  const setStages = (stages: StageDraft[], tag?: string) => {
    const statusMap = followStatusMap(d?.tracker.statusMap, d?.workflow.stages ?? [], stages);
    commit({ stages, ...(statusMap ? { statusMap } : {}) }, tag);
  };
  const setTarget = (stage: string, status: string, transition: string) => commit({ stages: d?.workflow.stages ?? [], statusMap: { ...(d?.tracker.statusMap ?? meta?.effectiveStatusMap ?? {}), [stage]: makeTarget(status, transition) } }, `status:${stage}`);
  const step = (to: (h: History<WorkflowSnap>) => History<WorkflowSnap>) => {
    if (!history) return;
    const next = to(history);
    if (next === history) return;
    setHistory(next);
    put(next.present);
  };
  const discard = () => {
    form.reset();
    if (stored) setHistory(historyOf<WorkflowSnap>({ stages: stored.workflow.stages, ...(stored.tracker.statusMap ? { statusMap: stored.tracker.statusMap } : {}) }));
  };
  // A template replaces the stages: asked first when they hold edits that are not saved.
  const [asking, setAsking] = useState<TemplateInfo | null>(null);
  const stagesDirty = !!stored && !!d && JSON.stringify(stored.workflow.stages) !== JSON.stringify(d.workflow.stages);
  // How many templates were loaded: the canvas opens again on each (its view is the earlier definition's).
  const [loads, setLoads] = useState(0);
  const loadTemplate = (t: TemplateInfo) => {
    setStages(fromTemplate(t));
    setLoads((n) => n + 1);
  };
  const chooseTemplate = (t: TemplateInfo) => {
    if (stagesDirty) setAsking(t);
    else loadTemplate(t);
  };
  const problems = d ? problemsOf(workflowErrors, check.warnings, d.workflow.stages) : [];
  const blocking = embedded ? 0 : workflowErrors.filter((e) => /^workflow(\.|$)/.test(e.path)).length;
  // Undo and redo from the keyboard, anywhere in the editor but in a field (which undoes its own typing).
  const onKeys = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    const t = e.target as HTMLElement;
    if (t.closest("input, textarea, select, [contenteditable]")) return;
    const k = e.key.toLowerCase();
    if (k === "z") {
      e.preventDefault();
      step(e.shiftKey ? redo : undo);
    } else if (k === "y" && e.ctrlKey) {
      e.preventDefault();
      step(redo);
    }
  };
  return (
    <SectionState form={form}>
      {d && meta && (
        <>
          <Notices message={refusalSettled ? null : form.message} errors={form.errors.filter((e) => !/^(workflow|tracker)(\.|$)/.test(e.path))} warnings={[...new Set([...form.warnings, ...check.warnings])]} restart={form.restart} />
          {!embedded && (
            <>
              <div className="wfs-root" onKeyDown={onKeys}>
                <WorkflowBar
                  mode={mode}
                  onMode={chooseMode}
                  template={templateOf(d.workflow.stages, meta.templates)}
                  templates={meta.templates}
                  onTemplate={chooseTemplate}
                  canUndo={!!history && canUndo(history)}
                  canRedo={!!history && canRedo(history)}
                  onUndo={() => step(undo)}
                  onRedo={() => step(redo)}
                  checking={check.checking}
                  errors={blocking}
                  dirty={form.dirty}
                />
                {mode === "canvas" ? (
                  <WorkflowCanvasView
                    stages={d.workflow.stages}
                    meta={meta}
                    problems={problems}
                    checking={check.checking}
                    saved={stored?.workflow.stages ?? []}
                    automation={automation}
                    statusMap={map}
                    mappable={mappable}
                    agentName={(id) => agentNameOf(app, id, id)}
                    onStages={setStages}
                    onStatus={setTarget}
                    onToast={onToast}
                    busy={form.busy}
                    resetKey={loads}
                  />
                ) : (
                  <>
                    <WorkflowEditor value={d.workflow} meta={meta} errors={workflowErrors} checking={check.checking} onChange={(stages) => setStages(stages)} onTemplate={chooseTemplate} />
                    <Group title="Diagram" hint="The flow these stages make. It follows the form, so an edit shows here before it is saved; the board's columns, the stage labels and the agents' prompts follow once it is, without a restart. The badge on a stage says how its agent is started, or whether you or a policy decides there: click it to change that.">
                      <WorkflowDiagram nodes={diagramNodes(drawn, (id) => agentNameOf(app, id, id))} marks={marks} onOpen={autoPanel.open} />
                    </Group>
                  </>
                )}
              </div>
              {mode === "canvas" ? (
                <Group title="Automation" hint="The switch for everything that starts or decides without you, and the schedule the rules share. What starts each agent and job is on the canvas above: select its box.">
                  {automation.error && (
                    <p className="st-error" role="alert">
                      Automation could not be loaded: {automation.error}
                    </p>
                  )}
                  {automation.view && <AutomationBar view={automation.view} reload={automation.reload} onToast={onToast} />}
                </Group>
              ) : (
                <AutomationGroup state={automation} onOpen={autoPanel.open} onToast={onToast} />
              )}
              {autoPanel.panel}
              {asking && (
                <TemplateConfirm
                  template={asking}
                  onCancel={() => setAsking(null)}
                  onConfirm={() => {
                    loadTemplate(asking);
                    setAsking(null);
                  }}
                />
              )}
              <Group title="Tracker" hint="How issues are named and where they are found. The tracker itself is reached through its connector." actions={<LayerTag layer={form.view?.layers.tracker} />}>
                <div className="st-grid st-grid-3">
                  <Field label="Provider" hint="A free label, used in prompts." error={form.err("tracker.provider")}>
                    <Text mono value={d.tracker.provider} onChange={(v) => form.edit((x) => void (x.tracker.provider = v))} />
                  </Field>
                  <Field label="Display name" hint="What to call it in the UI." error={form.err("tracker.label")}>
                    <Text value={d.tracker.label} onChange={(v) => form.edit((x) => void (x.tracker.label = v))} />
                  </Field>
                  <Field label="Team" hint="Default team or project key for new issues." error={form.err("tracker.team")}>
                    <Text value={d.tracker.team} onChange={(v) => form.edit((x) => void (x.tracker.team = v))} />
                  </Field>
                  <Field label="Issue page address" hint="With {key} where the issue key goes." error={form.err("tracker.issueUrlTemplate")} wide>
                    <Text mono value={d.tracker.issueUrlTemplate} placeholder="https://tracker.example/browse/{key}" onChange={(v) => form.edit((x) => void (x.tracker.issueUrlTemplate = v))} />
                  </Field>
                  <Field label="Issue key pattern" hint="A regular expression, without anchors." error={form.err("tracker.keyPattern")}>
                    <Text mono value={d.tracker.keyPattern} onChange={(v) => form.edit((x) => void (x.tracker.keyPattern = v))} />
                  </Field>
                </div>
              </Group>
            </>
          )}
          <Group
            title="Status map"
            hint="When a feature enters a stage, its issue is moved on the tracker. Give the status to set — or, for a tracker that moves issues by named transitions, the transition to run. Leave a row empty to leave the issue alone."
            actions={
              d.tracker.statusMap !== undefined && !embedded ? (
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => commit({ stages: d.workflow.stages })}>
                  Use Built-In Map
                </button>
              ) : undefined
            }
          >
            {d.tracker.statusMap === undefined && <p className="st-hint">This is the map the stages give (each stage's own status). Check that each name is a status of your tracker, correct what differs, and save.</p>}
            <table className="st-table">
              <thead>
                <tr>
                  <th>When a feature is</th>
                  <th>Set status</th>
                  <th>Or run transition</th>
                </tr>
              </thead>
              <tbody>
                {mappable.map((stage) => (
                  <tr key={stage}>
                    <td>{d.workflow.stages.find((x) => x.id === stage)?.label || stageName(stage)}</td>
                    <td>
                      <input className="input st-input" aria-label={`Status for ${stageName(stage)}`} value={targetStatus(map[stage])} onChange={(e) => setTarget(stage, e.target.value, targetTransition(map[stage]))} />
                    </td>
                    <td>
                      <input className="input st-input" aria-label={`Transition for ${stageName(stage)}`} value={targetTransition(map[stage])} onChange={(e) => setTarget(stage, targetStatus(map[stage]), e.target.value)} />
                      {form.err(`tracker.statusMap.${stage}`) && <span className="st-error">{form.err(`tracker.statusMap.${stage}`)}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Group>
          <div className="st-savebar">
            <button
              type="button"
              className="btn btn-primary"
              disabled={form.busy || blocking > 0 || (!form.dirty && d.tracker.statusMap !== undefined)}
              aria-describedby={blocking > 0 ? "wf-save-blocked" : undefined}
              onClick={() => {
                // Saving the built-in map as it stands is how it is confirmed.
                void form.save(d.tracker.statusMap === undefined ? { ...d, tracker: { ...d.tracker, statusMap: { ...meta.effectiveStatusMap } } } : undefined);
              }}
            >
              {form.busy ? "Saving…" : d.tracker.statusMap === undefined ? "Confirm And Save" : "Save"}
            </button>
            <button type="button" className="btn btn-ghost" disabled={!form.dirty || form.busy} onClick={discard}>
              Discard Changes
            </button>
            {form.dirty && <span className="st-dirty">Unsaved changes</span>}
            {blocking > 0 && (
              <span className="st-error wfs-blocked" id="wf-save-blocked" role="status">
                Save is off while the definition has {blocking === 1 ? "a problem" : `${blocking} problems`}: {mode === "canvas" ? "they are listed above the canvas" : "each is shown at its stage"}.
              </span>
            )}
          </div>
        </>
      )}
    </SectionState>
  );
}

/** The setup wizard's lifecycle step: choose a template, see the flow it makes, save. The stages are edited in Settings → Workflow. */
export function WorkflowTemplateSection({ onToast, onChanged }: SectionProps) {
  const form = useSectionForm<WorkflowValue, WorkflowMeta>("workflow", onToast, onChanged);
  const app = useAppConfig();
  const d = form.draft;
  const meta = form.view?.meta;
  const check = useWorkflowCheck(d?.workflow);
  return (
    <SectionState form={form}>
      {d && meta && (
        <>
          <Notices message={form.message} errors={form.errors} warnings={form.warnings} restart={form.restart} />
          <WorkflowEditor
            templatesOnly
            value={d.workflow}
            meta={meta}
            errors={check.errors}
            checking={check.checking}
            onChange={(stages) =>
              form.edit((x) => {
                x.workflow.stages = stages;
                x.workflow.template = templateOf(stages, meta.templates);
              })
            }
          />
          <Group title="The flow" hint="What a work item goes through with this choice.">
            <WorkflowDiagram nodes={diagramNodes(check.lifecycle ?? app.lifecycle, (id) => agentNameOf(app, id, id))} />
          </Group>
          <SaveBar dirty={form.dirty} busy={form.busy} onSave={() => void form.save({ workflow: d.workflow } as WorkflowValue)} onReset={form.reset} />
        </>
      )}
    </SectionState>
  );
}

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

interface SchedulesValue {
  schedules: Record<string, { model?: string }>;
  prs: { notifyReady: boolean };
}

const every = (ms: number | null) => {
  if (ms === null) return "with the sync jobs";
  if (ms === 0) return "off";
  const m = Math.round(ms / 60000);
  return m >= 60 && m % 60 === 0 ? `every ${m / 60} h` : m >= 1 ? `every ${m} min` : `every ${Math.round(ms / 1000)} s`;
};

export function SchedulesSection({ onToast, onChanged }: SectionProps) {
  const [jobs, setJobs] = useState<JobInfo[]>([]);
  const loadJobs = useCallback(() => {
    getSchedules()
      .then((r) => setJobs(r.jobs))
      .catch(() => undefined);
  }, []);
  const form = useSectionForm<SchedulesValue, { pullRequests?: boolean }>("schedules", onToast, () => {
    loadJobs();
    onChanged?.();
  });
  useEffect(loadJobs, [loadJobs]);
  const [starting, setStarting] = useState<string | null>(null);
  const d = form.draft;

  const start = async (job: string) => {
    setStarting(job);
    try {
      const r = await runJob(job);
      onToast(r.alreadyRunning ? "Already running" : "Started", "ok");
      loadJobs();
    } catch (e) {
      onToast(`Could not start: ${(e as Error).message}`, "err");
    } finally {
      setStarting(null);
    }
  };

  return (
    <SectionState form={form}>
      {d && (
        <>
          <Notices message={form.message} errors={form.errors.filter((e) => !/^schedules\./.test(e.path))} warnings={form.warnings} restart={form.restart} />
          <Group
            title="Jobs"
            hint="The background jobs, the model each runs on, and when each runs. What starts a job — its cadence, days and hours, or another trigger — is its automation rule: change it under Workflow → Automations (click the job's node). The jobs and options of an optional module are listed while the swarm runs it: once it is switched on in Modules and the swarm has been restarted."
            actions={<LayerTag layer={form.view?.layers.schedules} />}
          >
            <table className="st-table">
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Runs</th>
                  <th>Model</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {jobs.map((j) => {
                  const s = d.schedules[j.job] ?? {};
                  return (
                    <tr key={j.job}>
                      <td>
                        <strong>{j.job}</strong>
                        <div className="st-hint">{j.title}</div>
                      </td>
                      <td>
                        {j.rule ? every(j.effectiveMs) : <span className="faint">on demand</span>}
                        {j.rule && (
                          <div className="st-hint">
                            rule <code>{j.rule}</code>
                          </div>
                        )}
                        {j.overriddenBy.length > 0 && (
                          <div className="st-hint">
                            set by <code>{j.overriddenBy.join(", ")}</code>
                          </div>
                        )}
                      </td>
                      <td>
                        <input className="input st-input st-narrow st-mono" aria-label={`Model of ${j.job}`} placeholder="default" value={s.model ?? ""} onChange={(e) => form.edit((x) => void (x.schedules[j.job] = { ...x.schedules[j.job], model: e.target.value }))} />
                        {form.err(`schedules.${j.job}.model`) && <div className="st-error">{form.err(`schedules.${j.job}.model`)}</div>}
                      </td>
                      <td>
                        {j.runnable && (
                          <button type="button" className="btn btn-sm" disabled={starting === j.job || j.running} onClick={() => void start(j.job)}>
                            {j.running ? "Running…" : "Run Now"}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </Group>
          {/* The options of the "My pull requests" module: there only while it is on. */}
          {form.view?.meta?.pullRequests === true && (
            <Group title="My pull requests" hint="Options of the My pull requests module. Updating a branch that fell behind automatically is the rule “Update a branch that is only behind” under Workflow → Automations." actions={<LayerTag layer={form.view?.layers.prs} />}>
              <Check checked={d.prs.notifyReady} onChange={(v) => form.edit((x) => void (x.prs.notifyReady = v))}>
                Notify me on the desktop when a pull request becomes ready to merge
              </Check>
            </Group>
          )}
          <SaveBar dirty={form.dirty} busy={form.busy} onSave={() => void form.save()} onReset={form.reset} />
        </>
      )}
    </SectionState>
  );
}

// ---------------------------------------------------------------------------
// Modules
// ---------------------------------------------------------------------------

interface ModulesValue {
  modules: Record<string, { enabled: boolean }>;
  packs: string[];
}

interface ModulesMeta {
  installed: Array<{ id: string; title: string; description: string; pack?: string; /** Only a process of its own: switching it needs no restart. */ standalone?: boolean }>;
  /** Every pack found under packs/ when the server started, enabled or not: what it brings, and where it came from. */
  packs: Array<{ name: string; modules: string[]; moduleTitles?: string[]; agents?: string[]; description?: string; /** "shipped with the swarm" or "installed on this machine". */ origin?: string }>;
  running: Record<string, boolean>;
  /** Modules the config has a switch or settings for that nothing installed brings. */
  notInstalled?: Array<{ id: string; message: string }>;
}

export function ModulesSection({ onToast, onChanged, embedded }: SectionProps) {
  const form = useSectionForm<ModulesValue, ModulesMeta>("modules", onToast, onChanged);
  const d = form.draft;
  const meta = form.view?.meta;
  // How the own process of a module is doing (the Slack bot reports: running, connected), asked again every few seconds.
  const [processes, setProcesses] = useState<Record<string, ModuleProcessInfo>>({});
  useEffect(() => {
    let alive = true;
    const load = () =>
      void getModuleProcesses()
        .then((p) => alive && setProcesses(p))
        .catch(() => undefined);
    load();
    const t = window.setInterval(load, 5000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, []);
  return (
    <SectionState form={form}>
      {d && meta && (
        <>
          <Notices message={form.message} errors={form.errors} warnings={[...new Set([...(meta.notInstalled ?? []).map((m) => m.message), ...form.warnings.filter((w) => !(meta.notInstalled ?? []).some((m) => w.endsWith(m.message)))])]} restart={form.restart} />
          <Group title="Modules" hint="Optional features: the team backlog, your pull requests, review requests, the Slack bot, and what a pack adds. The lifecycle — an issue assigned to you, through to done — needs none of them. A module that is off has no screen, no routes, no agents, no background job and no settings of its own. Switching one on or off takes effect when the swarm is restarted — except one that is only a process of its own (the Slack bot), which is started and stopped while the swarm runs." actions={<LayerTag layer={form.view?.layers.modules} />}>
            {meta.installed.length === 0 && <p className="faint">This build has no optional modules.</p>}
            {meta.installed.map((m) => {
              const on = d.modules[m.id]?.enabled === true;
              /** What is saved, as against the box as it is ticked now. */
              const stored = (id: string): boolean => form.view?.value.modules[id]?.enabled === true;
              const running = meta.running[m.id] === true;
              const packOff = !!m.pack && !d.packs.includes(m.pack);
              return (
                <div className="st-module" key={m.id}>
                  <Check
                    checked={on}
                    onChange={(v) =>
                      form.edit((x) => {
                        x.modules[m.id] = { enabled: v };
                        // A module of a pack needs its pack.
                        if (v && m.pack && !x.packs.includes(m.pack)) x.packs.push(m.pack);
                      })
                    }
                  >
                    <strong>{m.title}</strong>
                    {m.pack && <span className="pill pill-label st-pill">pack: {m.pack}</span>}
                    {!m.standalone && on !== running && <span className="vchip vchip-warn st-pill">{on ? "starts after a restart" : "stops after a restart"}</span>}
                    {m.standalone && <span className="pill pill-label st-pill">no restart needed</span>}
                    {processes[m.id]?.summary && (stored(m.id) || processes[m.id].running) && <span className={`vchip vchip-${processes[m.id].connected ? "ok" : "warn"} st-pill`}>{processes[m.id].summary}</span>}
                  </Check>
                  <p className="st-hint st-module-desc">
                    {m.description}
                    {on && packOff ? " Its pack is not enabled, so it stays off." : ""}
                    {m.id === "slack" && stored(m.id) && !embedded && (
                      <>
                        {" "}
                        <Link to={buildPath({ section: "settings", view: "slack" })}>Slack settings</Link>
                      </>
                    )}
                  </p>
                </div>
              );
            })}
          </Group>
          {!embedded && meta.packs.length > 0 && (
            <Group title="Packs" hint="A pack is a set of agents, commands, presets and modules that lives in the packs folder beside the core. Every pack in that folder is found by itself and listed here; it does nothing until you tick it and save. Its agents are used only while it is enabled." actions={<LayerTag layer={form.view?.layers.packs} />}>
              {meta.packs.map((p) => {
                const on = d.packs.includes(p.name);
                const brings = packBrings(p);
                return (
                  <div className="st-module" key={p.name}>
                    <Check checked={on} onChange={(v) => form.edit((x) => void (x.packs = v ? [...x.packs, p.name] : x.packs.filter((n) => n !== p.name)))}>
                      <strong>{p.name}</strong>
                      <span className="pill pill-label st-pill">{on ? "enabled" : "available, not enabled"}</span>
                      {p.origin && <span className="pill pill-label st-pill">{p.origin}</span>}
                    </Check>
                    <p className="st-hint st-module-desc">
                      {p.description ? `${p.description} ` : ""}
                      {brings}
                    </p>
                  </div>
                );
              })}
            </Group>
          )}
          <SaveBar dirty={form.dirty} busy={form.busy} onSave={() => void form.save()} onReset={form.reset} />
          {!embedded && <PacksGroup onToast={onToast} loaded={meta.packs.map((p) => p.name)} onChanged={onChanged} />}
        </>
      )}
    </SectionState>
  );
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

interface ServerValue {
  server: { host: string; port: number; clientPort?: number };
}

interface ServerMeta {
  bound?: { host: string; port: number };
  url?: string;
  /** Which of HOST and PORT the running server took from its environment. */
  envOverrides?: Record<string, boolean>;
  tokenFile?: string;
  auditLog?: string;
  dataDir?: string;
  appDir?: string;
  clientUrl?: string;
  platform?: string;
  /** Whether Restart can work: only the start script can start the swarm again. */
  restartable?: boolean;
}

export function ServerSection({ onToast, onChanged }: SectionProps) {
  const form = useSectionForm<ServerValue, ServerMeta>("server", onToast, onChanged);
  const [audit, setAudit] = useState<AuditEntry[] | null>(null);
  const d = form.draft;
  const meta = form.view?.meta ?? {};
  const overridden = Object.entries(meta.envOverrides ?? {}).filter(([, on]) => on).map(([name]) => name);
  const loopback = !d || ["127.0.0.1", "localhost", "::1"].includes(d.server.host.trim());
  return (
    <SectionState form={form}>
      {d && (
        <>
          <Notices message={form.message} errors={form.errors.filter((e) => !/^server\./.test(e.path))} warnings={form.warnings} restart={form.restart} />
          <Group title="Address" hint="Where the swarm server listens. A change takes effect when the swarm is restarted." actions={<LayerTag layer={form.view?.layers.server} />}>
            <div className="st-grid st-grid-3">
              <Field label="Host" hint="The interface to bind." error={form.err("server.host")}>
                <Text mono value={d.server.host} onChange={(host) => form.edit((x) => void (x.server.host = host))} />
              </Field>
              <Field label="Port" error={form.err("server.port")}>
                <input className="input st-input st-mono" type="number" min={1} max={65535} value={Number.isFinite(d.server.port) ? d.server.port : ""} onChange={(e) => form.edit((x) => void (x.server.port = e.target.value === "" ? Number.NaN : Number(e.target.value)))} />
              </Field>
              <Field label="Dev client port" hint="The port scripts/start.sh starts the control panel on. Empty = 5173." error={form.err("server.clientPort")}>
                <input
                  className="input st-input st-mono"
                  type="number"
                  min={1}
                  max={65535}
                  placeholder="5173"
                  value={d.server.clientPort !== undefined && Number.isFinite(d.server.clientPort) ? d.server.clientPort : ""}
                  onChange={(e) =>
                    form.edit((x) => {
                      if (e.target.value === "") delete x.server.clientPort;
                      else x.server.clientPort = Number(e.target.value);
                    })
                  }
                />
              </Field>
            </div>
            {!loopback && <div className="banner banner-warn">This address is reachable from other machines. Every request still needs the API token, but anyone who has it can start agent runs here. Bind 127.0.0.1 unless you need otherwise.</div>}
            {overridden.length > 0 && (
              <p className="st-hint">
                The running swarm takes these from the environment (<code>{overridden.join(", ")}</code>), which wins over the fields here.
              </p>
            )}
            <SaveBar dirty={form.dirty} busy={form.busy} onSave={() => void form.save()} onReset={form.reset} />
          </Group>
          <Group title="Restart" hint="Stop the server, this control panel and the module processes, and start them again with what is saved now. Agent runs keep running.">
            <RestartButton primary restartable={meta.restartable} />
          </Group>
          <Group title="This server" hint="Read-only.">
            <dl className="st-facts">
              {meta.bound && (
                <>
                  <dt>Listening on</dt>
                  <dd>
                    <code>
                      {meta.bound.host}:{meta.bound.port}
                    </code>
                  </dd>
                </>
              )}
              {meta.tokenFile && (
                <>
                  <dt>API token</dt>
                  <dd>
                    <code>{meta.tokenFile}</code>
                    <div className="st-hint">The token is kept in this file, readable by your user only. It is never shown here. Delete the file and restart the swarm to issue a new one.</div>
                  </dd>
                </>
              )}
              {meta.dataDir && (
                <>
                  <dt>Data directory</dt>
                  <dd>
                    <code>{meta.dataDir}</code>
                    <div className="st-hint">
                      Config, state, logs and secrets. Set with <code>SWARM_DATA_DIR</code>.
                    </div>
                  </dd>
                </>
              )}
              {meta.appDir && (
                <>
                  <dt>Application</dt>
                  <dd>
                    <code>{meta.appDir}</code>
                  </dd>
                </>
              )}
              {meta.auditLog && (
                <>
                  <dt>Audit log</dt>
                  <dd>
                    <code>{meta.auditLog}</code>
                  </dd>
                </>
              )}
            </dl>
          </Group>
          <Group
            title="Settings changes"
            hint="Every change to settings is recorded: who, when, what — never a value."
            actions={
              <button type="button" className="btn btn-sm" onClick={() => void getAudit(50).then((r) => setAudit(r.entries)).catch((e) => onToast((e as Error).message, "err"))}>
                {audit ? "Refresh" : "Show Recent Changes"}
              </button>
            }
          >
            {audit &&
              (audit.length === 0 ? (
                <p className="faint">No settings change recorded yet.</p>
              ) : (
                <table className="st-table st-audit">
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>Who</th>
                      <th>What</th>
                      <th>Changed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {audit.map((e, i) => (
                      <tr key={i}>
                        <td>{when(e.at)}</td>
                        <td>{e.actor}</td>
                        <td>
                          <code>{e.action}</code>{" "}
                          {Object.entries(e.target)
                            .map(([k, v]) => `${k}: ${v}`)
                            .join(", ")}
                          {(e.commands ?? []).map((c, n) => (
                            <div key={n} className="st-hint">
                              {c.id ? `${c.id} runs ` : "runs "}
                              <code>{c.argv.join(" ")}</code>
                              {c.env.length > 0 && ` (env: ${c.env.join(", ")})`}
                            </div>
                          ))}
                          {!e.ok && <span className="vchip vchip-bad st-pill">refused ({e.status})</span>}
                        </td>
                        <td>{e.changed.length ? e.changed.map((c) => <code key={c}>{c} </code>) : <span className="faint">—</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ))}
          </Group>
        </>
      )}
    </SectionState>
  );
}
