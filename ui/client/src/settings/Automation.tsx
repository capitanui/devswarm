/**
 * Settings → Workflow, automation: what starts each agent and job, and
 * which decisions a policy makes instead of a person.
 *
 *   AutomationGroup   the "Automations" lane under the lifecycle diagram: the
 *                     agents and jobs that are not lifecycle stages and the
 *                     decisions that follow them, grouped by module, each
 *                     chain read left to right from what starts it to what it
 *                     ends in; with the global pause and the shared schedule.
 *   AutomationPanel   the side panel a node or a badge opens: the trigger,
 *                     the guards and the policy of one rule, checked by the
 *                     server as it is typed; what it will do without a person
 *                     has to be confirmed before it is saved.
 *
 * The lifecycle diagram itself shows a badge on each stage (WorkflowDiagram).
 * The model of the picture and of the form is in automationModel.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { Link } from "../shell/Link";
import { SettingsError } from "./api";
import { createHook, deleteHook, explainRule, getAutomation, pauseRule, resetRule, rotateHook, ruleLog, saveAutomationSettings, saveRule, setPaused, validateRule, type NewHook, type Validation } from "./automationApi";
import {
  POLICY_FIELDS,
  draftOf,
  alsoRules,
  laneGroups,
  sendable,
  ruleOf,
  ruleToSend,
  supportedKinds,
  triggerOfKind,
  type AutomationRecord,
  type AutomationView,
  type Explanation,
  type Guards,
  type LaneNode,
  type Policy,
  type Rule,
  type Trigger,
  type TriggerKind,
} from "./automationModel";
import { Check, Field, Group, Text, fromList, toList, type Toast } from "./bits";

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export interface AutomationState {
  view: AutomationView | null;
  error: string | null;
  reload: () => void;
}

export function useAutomation(): AutomationState {
  const [view, setView] = useState<AutomationView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    getAutomation()
      .then((v) => {
        setView(v);
        setError(null);
      })
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(reload, [reload]);
  return { view, error, reload };
}

const Arrow = (
  <svg className="wf-arrow" viewBox="0 0 24 12" width="24" height="12" aria-hidden="true" focusable="false">
    <path d="M1 6h19M15 1.5 20.5 6 15 10.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const when = (iso: string | undefined): string => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

/** The badge of a node: how it is started, or who decides. */
export function TriggerBadge({ badge, automatic, outward, paused }: { badge: string; automatic: boolean; outward?: boolean; paused?: boolean }) {
  return (
    <span className={`au-badge${automatic ? " is-auto" : ""}${outward ? " is-outward" : ""}${paused ? " is-paused" : ""}`}>
      {paused ? "paused" : badge}
      {outward && !paused ? " · acts outside" : ""}
    </span>
  );
}

// ---------------------------------------------------------------------------
// The lane
// ---------------------------------------------------------------------------

function Node({ node, onOpen }: { node: LaneNode; onOpen: (target: string) => void }) {
  return (
    <button type="button" className={`au-node au-${node.kind}${node.quiet ? " is-quiet" : ""}${node.problem ? " is-problem" : ""}`} data-node={node.id} aria-label={`${node.title}: ${node.words}. Edit.`} onClick={() => onOpen(node.id)}>
      <span className="au-node-top">
        <span className="au-kicker">{node.kicker}</span>
        <TriggerBadge badge={node.badge} automatic={!node.quiet} outward={node.outward} paused={node.paused} />
      </span>
      <span className="au-title">{node.title}</span>
      <span className="au-words">{node.problem ?? node.words}</span>
    </button>
  );
}

export function AutomationLane({ view, onOpen }: { view: AutomationView; onOpen: (target: string) => void }) {
  const groups = useMemo(() => laneGroups(view), [view]);
  return (
    <div className="au-lane" aria-label="Automations, by module">
      {groups.map((g) => (
        <section key={g.id} className="au-group" aria-label={g.title} data-group={g.id}>
          <h4 className="au-group-title">{g.title}</h4>
          {g.rows.map((row, i) => (
            <ol key={`${g.id}:${i}`} className="au-row">
              {row.from && (
                <li className="au-step au-ref">
                  <span className="au-ref-text">after {row.from}</span>
                </li>
              )}
              {row.nodes.map((n, j) => (
                <li key={n.id} className="au-step">
                  {(j > 0 || row.from) && Arrow}
                  <Node node={n} onOpen={onOpen} />
                </li>
              ))}
              {row.to && (
                <li className="au-step au-ref">
                  {Arrow}
                  <span className="au-ref-text">{row.to}</span>
                </li>
              )}
            </ol>
          ))}
        </section>
      ))}
    </div>
  );
}

/** The global switch and the shared schedule. */
export function AutomationBar({ view, reload, onToast }: { view: AutomationView; reload: () => void; onToast: Toast }) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [every, setEvery] = useState(view.schedule.every);
  const [days, setDays] = useState<string[]>(view.schedule.days);
  const [timezone, setTimezone] = useState(view.schedule.timezone ?? "");
  const [keepDone, setKeepDone] = useState(view.keepDone);
  const [failures, setFailures] = useState(String(view.failuresToPause));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setEvery(view.schedule.every);
    setDays(view.schedule.days);
    setTimezone(view.schedule.timezone ?? "");
    setKeepDone(view.keepDone);
    setFailures(String(view.failuresToPause));
  }, [view]);
  const toggle = async () => {
    setBusy(true);
    try {
      await setPaused(!view.paused);
      onToast(view.paused ? "Automation resumed" : "Automation paused: nothing is started or decided automatically", "ok");
      reload();
    } catch (e) {
      onToast((e as Error).message, "err");
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await saveAutomationSettings({ schedule: { every, days, ...(timezone.trim() ? { timezone: timezone.trim() } : {}) }, keepDone, failuresToPause: Number(failures) });
      onToast("Saved", "ok");
      setOpen(false);
      reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={`au-bar${view.paused ? " is-paused" : ""}`}>
      <div className="au-bar-main">
        <span className="au-bar-state" role="status">
          {view.paused ? "Automation is paused: nothing is started or decided automatically. What you start yourself still runs." : "Automation is running."}
        </span>
        <span className="st-spacer" />
        <button type="button" className={`btn btn-sm${view.paused ? " btn-primary" : ""}`} disabled={busy} onClick={() => void toggle()}>
          {view.paused ? "Resume Automation" : "Pause Automation"}
        </button>
        <button type="button" className="btn btn-sm btn-ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
          Shared Schedule
        </button>
      </div>
      {open && (
        <div className="au-bar-form">
          <div className="st-grid st-grid-3">
            <Field label="Shared cadence" hint='What a schedule without a cadence of its own runs at, e.g. "1h".'>
              <Text mono value={every} onChange={setEvery} />
            </Field>
            <Field label="Time zone" hint='The zone days and hours are read in, e.g. "Europe/Oslo". Empty = this machine&apos;s.'>
              <Text mono value={timezone} onChange={setTimezone} placeholder="this machine's" />
            </Field>
            <Field label="Keep “Done automatically” for" hint="How long an automatic action is listed in the Inbox.">
              <Text mono value={keepDone} onChange={setKeepDone} />
            </Field>
            <Field label="Failures before a rule pauses itself">
              <Text type="number" value={failures} onChange={setFailures} />
            </Field>
          </div>
          <DayPicker label="Shared days" all={view.days} value={days} onChange={setDays} />
          {error && (
            <p className="st-error" role="alert">
              {error}
            </p>
          )}
          <div className="au-actions">
            <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void save()}>
              Save Schedule
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function DayPicker({ label, all, value, onChange }: { label: string; all: string[]; value: string[]; onChange: (v: string[]) => void }) {
  return (
    <fieldset className="au-days">
      <legend className="st-label">{label}</legend>
      {all.map((d) => (
        <label key={d} className={`au-day${value.includes(d) ? " is-on" : ""}`}>
          <input type="checkbox" checked={value.includes(d)} onChange={(e) => onChange(e.target.checked ? all.filter((x) => x === d || value.includes(x)) : value.filter((x) => x !== d))} />
          <span>{d}</span>
        </label>
      ))}
    </fieldset>
  );
}

/** The "Automations" group of Settings → Workflow. */
export function AutomationGroup({ state, onOpen, onToast }: { state: AutomationState; onOpen: (target: string) => void; onToast: Toast }) {
  const { view, error, reload } = state;
  return (
    <Group
      title="Automations"
      hint="The agents and jobs that are not lifecycle stages, and the decisions that follow them, by module. A badge says what starts each: a schedule, another job finishing, an event, a webhook, a Slack message — or you. Read a row left to right: from what starts it to what it ends in. Click a node to change its trigger, its limits or its policy. Modules that are off are not shown."
    >
      {error && (
        <p className="st-error" role="alert">
          Automation could not be loaded: {error}
        </p>
      )}
      {view && (
        <>
          <AutomationBar view={view} reload={reload} onToast={onToast} />
          <AutomationLane view={view} onOpen={onOpen} />
        </>
      )}
    </Group>
  );
}

// ---------------------------------------------------------------------------
// The panel
// ---------------------------------------------------------------------------

const num = (v: string): number | undefined => (v.trim() === "" || Number.isNaN(Number(v)) ? undefined : Number(v));

function Num({ label, hint, value, onChange, step }: { label: string; hint?: string; value: number | undefined; onChange: (v: number | undefined) => void; step?: string }) {
  return (
    <Field label={label} hint={hint}>
      <input className="input st-input" type="number" min={0} step={step ?? "1"} value={value ?? ""} onChange={(e) => onChange(num(e.target.value))} />
    </Field>
  );
}

function ListField({ label, hint, value, onChange, placeholder }: { label: string; hint?: string; value: string[] | undefined; onChange: (v: string[]) => void; placeholder?: string }) {
  // The text as typed is kept, so a comma can be typed before the next entry.
  const [text, setText] = useState(fromList(value));
  const last = useRef(fromList(value));
  useEffect(() => {
    const incoming = fromList(value);
    if (incoming !== last.current && incoming !== fromList(toList(text))) setText(incoming);
    last.current = incoming;
  }, [value, text]);
  return (
    <Field label={label} hint={hint}>
      <Text
        mono
        value={text}
        placeholder={placeholder}
        onChange={(v) => {
          setText(v);
          onChange(toList(v));
        }}
      />
    </Field>
  );
}

function Hours({ label, hint, value, onChange }: { label: string; hint: string; value: { from: string; to: string } | undefined; onChange: (v: { from: string; to: string } | undefined) => void }) {
  const set = (k: "from" | "to", v: string) => {
    const next = { from: value?.from ?? "", to: value?.to ?? "", [k]: v };
    onChange(next.from || next.to ? next : undefined);
  };
  return (
    <fieldset className="au-hours">
      <legend className="st-label">{label}</legend>
      <input className="input st-input st-mono" type="time" aria-label={`${label}: from`} value={value?.from ?? ""} onChange={(e) => set("from", e.target.value)} />
      <span aria-hidden="true">to</span>
      <input className="input st-input st-mono" type="time" aria-label={`${label}: to`} value={value?.to ?? ""} onChange={(e) => set("to", e.target.value)} />
      <span className="st-hint">{hint}</span>
    </fieldset>
  );
}

function TriggerForm({ view, target, trigger, onChange }: { view: AutomationView; target: string; trigger: Trigger; onChange: (t: Trigger) => void }) {
  const patch = (p: Record<string, unknown>) => onChange({ ...trigger, ...p } as Trigger);
  switch (trigger.kind) {
    case "schedule":
      return (
        <>
          <div className="st-grid">
            <Field label="Every" hint={`A number and a unit, e.g. "10m". Empty = the shared cadence (${view.schedule.every}).`}>
              <Text mono value={trigger.every} onChange={(v) => patch({ every: v || undefined })} placeholder={view.schedule.every} />
            </Field>
            <Field label="Time zone" hint="Empty = the shared one.">
              <Text mono value={trigger.timezone} onChange={(v) => patch({ timezone: v || undefined })} placeholder={view.schedule.timezone ?? "this machine's"} />
            </Field>
          </div>
          <DayPicker label={`Days (none ticked = the shared days: ${view.schedule.days.join(", ")})`} all={view.days} value={trigger.days ?? []} onChange={(d) => patch({ days: d.length ? d : undefined })} />
          <Hours label="Only between" hint="Empty = all day." value={trigger.hours} onChange={(h) => patch({ hours: h })} />
        </>
      );
    case "after": {
      const options = view.startables.filter((s) => s.id !== target);
      return (
        <>
          <Field label="After" hint="It starts when one of these finishes successfully.">
            <select className="select au-multi" multiple size={Math.min(6, options.length)} value={trigger.of} onChange={(e) => patch({ of: [...e.target.selectedOptions].map((o) => o.value) })}>
              {options.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title} ({s.id})
                </option>
              ))}
            </select>
          </Field>
          <Field label="For" hint="A sync lists what it found: start once, or once for each item it lists.">
            <select className="select" value={trigger.items ?? ""} onChange={(e) => patch({ items: e.target.value || undefined })}>
              <option value="">One run, after it finishes</option>
              <option value="new">Each item that is new</option>
              <option value="changed">Each item that is new or changed</option>
              <option value="all">Every item it lists</option>
            </select>
          </Field>
        </>
      );
    }
    case "event": {
      const f = trigger.filter ?? {};
      const setF = (p: Record<string, unknown>) => patch({ filter: { ...f, ...p } });
      return (
        <>
          <Field label="Event">
            <select className="select" value={trigger.event} onChange={(e) => patch({ event: e.target.value })}>
              {view.events.map((ev) => (
                <option key={ev.id} value={ev.id}>
                  {ev.text}
                </option>
              ))}
            </select>
          </Field>
          <details className="au-more" open={Object.keys(f).length > 0}>
            <summary>Only when… (filters)</summary>
            <div className="st-grid">
              {trigger.event === "item.stage" && <ListField label="Stage is one of" value={f.stages} onChange={(v) => setF({ stages: v })} />}
              <ListField label="Repository or project is one of" value={f.repos} onChange={(v) => setF({ repos: v })} placeholder="owner/repo" />
              <ListField label="Author is one of" value={f.authors} onChange={(v) => setF({ authors: v })} />
              <ListField label="Has a label of" value={f.labels} onChange={(v) => setF({ labels: v })} />
              <ListField label="Tracker status category is one of" value={f.statusCategories} onChange={(v) => setF({ statusCategories: v })} placeholder="started, unstarted" />
              <ListField label="Asked of" hint="me, team" value={f.requestedFrom} onChange={(v) => setF({ requestedFrom: v })} />
              <Num label="At most this many changed lines" value={f.maxChangedLines} onChange={(v) => setF({ maxChangedLines: v })} />
              <Num label="At most this many changed files" value={f.maxChangedFiles} onChange={(v) => setF({ maxChangedFiles: v })} />
            </div>
          </details>
        </>
      );
    }
    case "webhook":
      return <HookForm view={view} hook={trigger.hook} onChange={(hook) => patch({ hook })} />;
    case "slack": {
      const scope = view.slack.scopes;
      return (
        <>
          <div className="st-grid">
            <Field label="Message matches" hint="A regular expression. Its first group, when it has one, names the item (a key, or owner/repo#number).">
              <Text mono value={trigger.pattern} onChange={(v) => patch({ pattern: v || undefined })} placeholder="^review (\S+)" />
            </Field>
            <Field label="Or the slash command's argument" hint='The first word after the command, e.g. "sync" for "/swarm sync".'>
              <Text mono value={trigger.command} onChange={(v) => patch({ command: v || undefined })} />
            </Field>
            <Field label="Channel" hint="A channel id, or empty for direct messages to the bot.">
              <Text mono value={trigger.channel} onChange={(v) => patch({ channel: v || undefined })} placeholder="direct messages" />
            </Field>
          </div>
          <p className="st-hint">
            Only messages from the member the bot answers to are read. {scope === null ? "The Slack bot is not connected: nothing will arrive until the Slack module is on and the bot runs." : "A channel needs the bot's optional channel scopes (see slack/README.md)."}
          </p>
        </>
      );
    }
    default:
      return null;
  }
}

function HookForm({ view, hook, onChange }: { view: AutomationView; hook: string; onChange: (id: string) => void }) {
  const [id, setId] = useState("");
  const [auth, setAuth] = useState<"hmac" | "bearer">("hmac");
  const [map, setMap] = useState<{ key?: string; repo?: string; pr?: string }>({});
  const [made, setMade] = useState<NewHook | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hooks, setHooks] = useState(view.hooks);
  useEffect(() => setHooks(view.hooks), [view.hooks]);
  const current = hooks.find((h) => h.id === hook);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const create = () =>
    run(async () => {
      const res = await createHook({ id: id.trim(), auth, map });
      setMade(res);
      setHooks((h) => [...h, { id: res.id, auth, map, url: res.url ?? "", usedBy: [] }]);
      onChange(res.id);
      setId("");
    });
  return (
    <div className="au-hook">
      <Field label="Webhook" hint="A call to its address starts this. Off until a webhook exists.">
        <select className="select" value={hook} onChange={(e) => onChange(e.target.value)}>
          <option value="">Choose a webhook…</option>
          {hooks.map((h) => (
            <option key={h.id} value={h.id}>
              {h.id} ({h.auth})
            </option>
          ))}
        </select>
      </Field>
      {current && (
        <div className="au-hook-info">
          <div>
            <span className="st-label">Address</span>
            <code className="au-code">POST {current.url}</code>
          </div>
          <p className="st-hint">
            {current.auth === "hmac" ? (
              <>
                Sign each call: header <code>{view.hookHeaders.timestamp}</code> with the time in seconds, header <code>{view.hookHeaders.signature}</code> with <code>sha256=</code> and the hex HMAC-SHA256 of <code>&lt;timestamp&gt;.&lt;body&gt;</code> under the secret. Send <code>{view.hookHeaders.delivery}</code> with an id of the call: an id is accepted once.
              </>
            ) : (
              <>
                Send the secret as <code>Authorization: Bearer …</code>, and <code>{view.hookHeaders.delivery}</code> with an id of the call: an id is accepted once.
              </>
            )}{" "}
            The server listens on this machine only; README.md says how to let just this path through.
          </p>
          <div className="au-actions">
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run(async () => setMade(await rotateHook(current.id)))}>
              Rotate Secret
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost btn-danger"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await deleteHook(current.id);
                  setHooks((h) => h.filter((x) => x.id !== current.id));
                  onChange("");
                })
              }
            >
              Delete Webhook
            </button>
          </div>
        </div>
      )}
      {made && (
        <div className="au-secret" role="status">
          <strong>The secret of “{made.id}” — shown once</strong>
          <code className="au-code" data-testid="hook-secret">
            {made.secret}
          </code>
          <span className="st-hint">Copy it now: it is stored on this machine and never shown again. Rotate it to get a new one.</span>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setMade(null)}>
            I Copied It
          </button>
        </div>
      )}
      <details className="au-more">
        <summary>New webhook</summary>
        <div className="st-grid">
          <Field label="Id" hint='Lowercase letters, digits and "-". It is the last part of the address.'>
            <Text mono value={id} onChange={setId} placeholder="ci-failed" />
          </Field>
          <Field label="Authentication">
            <select className="select" value={auth} onChange={(e) => setAuth(e.target.value as "hmac" | "bearer")}>
              <option value="hmac">HMAC signature (recommended)</option>
              <option value="bearer">Bearer secret</option>
            </select>
          </Field>
          <Field label="Work item key is at" hint='A path into the JSON body, e.g. "issue.key".'>
            <Text mono value={map.key} onChange={(v) => setMap({ ...map, key: v })} />
          </Field>
          <Field label="Repository is at" hint='e.g. "repository.full_name"'>
            <Text mono value={map.repo} onChange={(v) => setMap({ ...map, repo: v })} />
          </Field>
          <Field label="Pull request number is at" hint='e.g. "pull_request.number"'>
            <Text mono value={map.pr} onChange={(v) => setMap({ ...map, pr: v })} />
          </Field>
        </div>
        <button type="button" className="btn btn-sm" disabled={busy || !id.trim()} onClick={() => void create()}>
          Create Webhook
        </button>
      </details>
      {error && (
        <p className="st-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function GuardsForm({ guards, onChange }: { guards: Guards; onChange: (g: Guards) => void }) {
  const patch = (p: Partial<Guards>) => onChange({ ...guards, ...p });
  return (
    <details className="au-more" open={Object.keys(guards).length > 0}>
      <summary>Limits</summary>
      <div className="st-grid">
        <Num label="At most per hour" value={guards.maxPerHour} onChange={(v) => patch({ maxPerHour: v })} />
        <Num label="At most per day" value={guards.maxPerDay} onChange={(v) => patch({ maxPerDay: v })} />
        <Num label="Daily budget (USD)" hint="What the runs it started may cost in a day." step="0.5" value={guards.dailyBudgetUsd} onChange={(v) => patch({ dailyBudgetUsd: v })} />
        <Field label="One at a time, under the key" hint="Nothing is started while a run started under the same key is going.">
          <Text mono value={guards.singleFlight} onChange={(v) => patch({ singleFlight: v || undefined })} />
        </Field>
      </div>
      <Hours label="Quiet hours" hint="Nothing is started or decided in this window." value={guards.quietHours} onChange={(h) => patch({ quietHours: h })} />
    </details>
  );
}

function PolicyForm({ fields, policy, onChange }: { fields: string[]; policy: Policy; onChange: (p: Policy) => void }) {
  const p = policy as Record<string, unknown>;
  const patch = (k: string, v: unknown) => onChange({ ...policy, [k]: v } as Policy);
  return (
    <div className="st-grid">
      {fields.map((k) => {
        const f = POLICY_FIELDS[k];
        if (!f) return null;
        if (f.input === "bool")
          return (
            <div key={k} className="st-field st-field-wide">
              <Check checked={p[k] === true} onChange={(v) => patch(k, v || undefined)}>
                {f.label}
              </Check>
            </div>
          );
        if (f.input === "select")
          return (
            <Field key={k} label={f.label} hint={f.hint}>
              <select className="select" value={(p[k] as string) ?? (k === "post" ? "approve" : "")} onChange={(e) => patch(k, e.target.value || undefined)}>
                {k !== "post" && <option value="">Any</option>}
                {(f.options ?? []).map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </Field>
          );
        if (f.input === "number") return <Num key={k} label={f.label} hint={f.hint} value={p[k] as number | undefined} onChange={(v) => patch(k, v)} />;
        return <ListField key={k} label={f.label} hint={f.hint} value={p[k] as string[] | undefined} onChange={(v) => patch(k, v)} />;
      })}
    </div>
  );
}

const OUTCOME_TEXT: Record<AutomationRecord["outcome"], string> = { started: "started", decided: "decided", "dry-run": "dry run", skipped: "did nothing", failed: "failed", asked: "asked you" };

function Records({ records }: { records: AutomationRecord[] }) {
  if (!records.length) return <p className="st-hint">Nothing yet.</p>;
  return (
    <ul className="au-records">
      {records.map((r) => (
        <li key={r.id} className={`au-record is-${r.outcome}`}>
          <span className="au-record-when">{when(r.at)}</span>
          <span className="au-record-outcome">{OUTCOME_TEXT[r.outcome]}</span>
          <span className="au-record-what">
            {r.what}
            {r.reason ? ` — ${r.reason}` : ""}
            {r.runId && (
              <>
                {" "}
                <Link to={`/runs/${r.runId}`}>run {r.runId}</Link>
              </>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Conditions({ list }: { list: Explanation["conditions"] }) {
  return (
    <ul className="au-conditions">
      {list.map((c) => (
        <li key={c.id} className={c.ok ? "is-ok" : "is-no"}>
          <span className="au-cond-mark" aria-label={c.ok ? "holds" : "does not hold"}>
            {c.ok ? "✓" : "✕"}
          </span>
          <span>
            {c.label} — <em>{String(c.value)}</em>
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * `inline`: the rule's form as a part of another panel (the workflow canvas's side panel) instead of a dialog over the
 * page — the same form, the same checks, the same confirmation before it may act outside without a person.
 */
export function AutomationPanel({ view, target, onClose, reload, onToast, inline }: { view: AutomationView; target: string; onClose: () => void; reload: () => void; onToast: Toast; inline?: boolean }) {
  const startable = view.startables.find((s) => s.id === target);
  const point = view.decisions.find((d) => d.id === target);
  const stageId = target.startsWith("stage:") ? target.slice(6) : undefined;
  const existing = ruleOf(view, target);
  const ruleId = existing?.id ?? target;
  const [draft, setDraft] = useState<Rule>(() => draftOf(view, target));
  const [check, setCheck] = useState<Validation | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [records, setRecords] = useState<AutomationRecord[] | null>(null);
  const [why, setWhy] = useState<Explanation | null>(null);
  const initial = useRef(JSON.stringify(ruleToSend(draftOf(view, target))));
  const sent = useMemo(() => ruleToSend(draft), [draft]);
  const dirty = JSON.stringify(sent) !== initial.current;

  useEffect(() => {
    if (inline) return;
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose, inline]);

  // The server checks the rule as it stands in the form.
  const key = JSON.stringify(sent);
  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      validateRule(ruleId, sent)
        .then((v) => alive && setCheck(v))
        .catch((e: Error) => alive && setCheck({ ok: false, problems: [e.message] }));
    }, 250);
    setConfirmed(false);
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ruleId]);

  const loadRecords = useCallback(() => {
    ruleLog(ruleId)
      .then((r) => setRecords(r.records))
      .catch(() => setRecords([]));
  }, [ruleId]);
  useEffect(loadRecords, [loadRecords]);

  const kinds = supportedKinds(view, target);
  const also = point ? [] : alsoRules(view, target);
  const kindText = (k: TriggerKind) => view.kinds.find((x) => x.id === k)?.text ?? k;
  const automatic = draft.trigger ? draft.trigger.kind !== "manual" && draft.trigger.kind !== "stage" : false;
  const needsConfirm = !!check?.needsConfirm;
  const title = point?.title ?? startable?.title ?? (stageId ? `Stage ${stageId}` : target);

  const act = async (fn: () => Promise<string>) => {
    setBusy(true);
    setError(null);
    try {
      onToast(await fn(), "ok");
      reload();
    } catch (e) {
      setError(e instanceof SettingsError && e.body.needsConfirm ? "Tick the box that says what will happen first." : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    act(async () => {
      await saveRule(ruleId, sent, confirmed);
      initial.current = JSON.stringify(sent);
      loadRecords();
      return "Rule saved";
    });

  const body = (
    <div className="au-panel-body">
      {point && <p className="st-hint">{point.what}</p>}
      {startable?.why && <p className="st-hint">{startable.why}</p>}
      {existing?.state.pausedAt && (
        <div className="au-callout is-warn" role="status">
          <strong>This rule is paused.</strong> {existing.state.pauseReason}
          <div className="au-actions">
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void act(async () => ((await pauseRule(ruleId, false)), "Rule resumed"))}>
              Resume Rule
            </button>
          </div>
        </div>
      )}

      {point ? (
        <section className="au-section">
          <h4 className="au-section-title">Who decides</h4>
          <div className="au-choice" role="radiogroup" aria-label="Who decides">
            <label className={`au-option${!draft.enabled ? " is-on" : ""}`}>
              <input type="radio" name={`au-who-${ruleId}`} checked={!draft.enabled} onChange={() => setDraft({ ...draft, enabled: false })} />
              <span>
                <strong>You</strong>
                <span className="st-hint">It waits in the Inbox, as today.</span>
              </span>
            </label>
            <label className={`au-option${draft.enabled ? " is-on" : ""}`}>
              <input type="radio" name={`au-who-${ruleId}`} checked={draft.enabled} onChange={() => setDraft({ ...draft, enabled: true, policy: draft.policy ?? {} })} />
              <span>
                <strong>A policy</strong>
                <span className="st-hint">It is decided when every condition below holds; otherwise it waits for you.</span>
              </span>
            </label>
          </div>
          {draft.enabled && (
            <>
              <h4 className="au-section-title">Conditions</h4>
              <PolicyForm fields={point.fields as string[]} policy={draft.policy ?? {}} onChange={(p) => setDraft({ ...draft, policy: p })} />
            </>
          )}
        </section>
      ) : (
        <section className="au-section">
          <h4 className="au-section-title">What starts it</h4>
          <Field label="Trigger" hint={kinds.length === 1 ? "The only way this can be started." : undefined}>
            <select
              className="select"
              aria-label="Trigger kind"
              value={draft.trigger?.kind ?? "manual"}
              onChange={(e) => {
                const kind = e.target.value as TriggerKind;
                const auto = kind !== "manual" && kind !== "stage";
                setDraft({ ...draft, trigger: triggerOfKind(kind, view, target), enabled: stageId ? true : auto ? draft.enabled || !automatic : draft.enabled });
              }}
            >
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {kindText(k)}
                </option>
              ))}
            </select>
          </Field>
          {draft.trigger && <TriggerForm view={view} target={target} trigger={draft.trigger} onChange={(t) => setDraft({ ...draft, trigger: t })} />}
          {automatic && (
            <Check checked={draft.enabled} onChange={(v) => setDraft({ ...draft, enabled: v })}>
              Switched on
            </Check>
          )}
        </section>
      )}

      {(point ? draft.enabled : automatic) && (
        <section className="au-section">
          <GuardsForm guards={draft.guards ?? {}} onChange={(g) => setDraft({ ...draft, guards: g })} />
          <Check checked={draft.dryRun === true} onChange={(v) => setDraft({ ...draft, dryRun: v || undefined })}>
            Dry run: record what it would have {point ? "decided" : "started"}, without doing it
          </Check>
          <Check checked={draft.ask === true} onChange={(v) => setDraft({ ...draft, ask: v || undefined })}>
            {point ? "Ask first: when the policy holds, put it in the Inbox for you to say yes, instead of doing it" : "Ask first: put it in the Inbox instead of starting it"}
          </Check>
        </section>
      )}

      {!point && also.length > 0 && (
        <section className="au-section">
          <h4 className="au-section-title">It is also started</h4>
          {also.map((r) => (
            <Check key={r.id} checked={r.enabled} onChange={(v) => void act(async () => ((await saveRule(r.id, sendable(r, { enabled: v }), false)), v ? "Switched on" : "Switched off"))}>
              {r.words} <code className="au-id">{r.id}</code>
            </Check>
          ))}
        </section>
      )}

      <section className="au-section" aria-live="polite">
        <h4 className="au-section-title">In words</h4>
        <p className="au-words-full">{check?.words ?? existing?.words ?? "…"}</p>
        {check && check.problems.length > 0 && (
          <ul className="wfe-errors" role="alert">
            {check.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
        {check?.outwardStatement && (draft.enabled || !point) && (
          <div className={`au-callout${needsConfirm ? " is-outward" : ""}`}>
            <strong>Without a person in the loop:</strong> {check.outwardStatement}
            {draft.dryRun && " (Not while it is a dry run.)"}
            {needsConfirm && (
              <Check checked={confirmed} onChange={setConfirmed}>
                I understand, and I want this to happen without me
              </Check>
            )}
          </div>
        )}
        {error && (
          <p className="st-error" role="alert">
            {error}
          </p>
        )}
        <div className="au-actions">
          <button type="button" className="btn btn-primary" disabled={busy || !dirty || !check?.ok || (needsConfirm && !confirmed)} onClick={() => void save()}>
            Save Rule
          </button>
          {existing?.source === "config" && (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await resetRule(ruleId);
                  onClose();
                  return "Back to the default";
                })
              }
            >
              Reset to Default
            </button>
          )}
          {existing && !existing.state.pausedAt && (point ? existing.enabled : existing.enabled && existing.trigger?.kind !== "manual") && (
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void act(async () => ((await pauseRule(ruleId, true)), "Rule paused"))}>
              Pause Rule
            </button>
          )}
          {dirty && <span className="st-dirty">Unsaved changes</span>}
        </div>
      </section>

      <section className="au-section">
        <h4 className="au-section-title">Last time</h4>
        {records ? <Records records={records} /> : <p className="st-hint">Loading…</p>}
      </section>

      <section className="au-section">
        <div className="au-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() =>
              void explainRule(ruleId)
                .then(setWhy)
                .catch((e: Error) => setError(e.message))
            }
          >
            Why Didn’t It Run?
          </button>
        </div>
        {why && (
          <div className="au-why" data-testid="automation-why">
            <p>
              <strong>{why.ready ? "It acts when its trigger fires." : "It does not act now."}</strong> {why.nextDueAt ? `Next due ${when(why.nextDueAt)}.` : ""}
            </p>
            {why.reasons.length > 0 && (
              <ul className="st-list">
                {why.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            )}
            <Conditions list={why.conditions} />
            {why.items?.map((it) => (
              <div key={it.key ?? it.what} className="au-why-item">
                <strong>{it.key}</strong>: {it.already ? `already decided ${when(it.already)}` : it.pass ? `passes — would ${it.what}` : "does not pass"}
                <Conditions list={it.conditions} />
              </div>
            ))}
            {why.items && why.items.length === 0 && <p className="st-hint">Nothing is waiting for this decision.</p>}
          </div>
        )}
      </section>
    </div>
  );
  if (inline)
    return (
      <section className="au-inline" aria-label={`Automation of ${title}`} data-rule={ruleId}>
        <code className="au-id">{ruleId}</code>
        {body}
      </section>
    );
  return (
    <div className="au-overlay" onClick={onClose}>
      <aside className="au-panel" role="dialog" aria-modal="true" aria-label={`Automation of ${title}`} onClick={(e) => e.stopPropagation()}>
        <header className="au-panel-head">
          <div>
            <span className="au-kicker">{point ? "decision" : stageId ? "lifecycle stage" : (startable?.kind ?? "rule")}</span>
            <h3 className="au-panel-title">{title}</h3>
            <code className="au-id">{ruleId}</code>
          </div>
          <button type="button" className="btn btn-sm btn-ghost" aria-label="Close" onClick={onClose}>
            Close
          </button>
        </header>
        {body}
      </aside>
    </div>
  );
}

/** Wraps children that open the panel: holds which target is open. */
export function useAutomationPanel(state: AutomationState, onToast: Toast): { open: (target: string) => void; panel: ReactNode } {
  const [target, setTarget] = useState<string | null>(null);
  const close = useCallback(() => setTarget(null), []);
  const panel = target && state.view ? <AutomationPanel key={target} view={state.view} target={target} onClose={close} reload={state.reload} onToast={onToast} /> : null;
  return { open: setTarget, panel };
}
