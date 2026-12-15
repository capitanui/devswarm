import { useCallback, useEffect, useMemo, useState } from "react";
import {
  SettingsError,
  confirmationOf,
  createConnector,
  deleteConnector,
  discoverHarnessServers,
  getConnectorsMeta,
  getSection,
  listConnectors,
  listPresets,
  listThroughHarness,
  putSection,
  setListedTools,
  setSecret,
  testConnector,
  testDraftConnector,
  updateConnector,
  type Connector,
  type ConnectorInfo,
  type ConnectorList,
  type ConnectorPreset,
  type ConnectorsMeta,
  type FieldError,
  type HarnessServers,
  type McpEntry,
  type TestResult,
} from "./api";
import { HarnessHeld, HarnessServerPicker, ListedTools, harnessConnector, idFromServer } from "./HarnessServers";
import { Check, ConfirmCommand, Dialog, Field, Group, KeyValues, Notices, Text, errorAt, toList, type SectionProps } from "./bits";
import { ConnectorOverview } from "./Overview";
import { discardMessage, useUnsaved } from "./settingsModel";
import { applySuggestions, planTrackerSettings, reconcileTools, replaceTool, settingText, toolStatus, type ToolReconciliation, type ToolStatus, type TrackerSettingsPlan } from "./toolMatch";

/**
 * Connectors: the MCP servers through which agents reach the tracker, the
 * code host and everything else. A connector is added from a preset or
 * blank, edited (MCP entry + capability map), tested, enabled, deleted.
 *
 * Tool names in a capability map are shown with how they are known: named
 * by the server's documentation, still to be confirmed, or — after a test —
 * on the server or not. A name the server does not have comes with the
 * closest discovered tool, and one click puts it in.
 *
 * A connector can also name a server the harness already has ("Use a server
 * my harness already has", ./HarnessServers.tsx): it has no MCP entry and no
 * secret here, and counts once its tools have been listed.
 *
 * A stdio connector is a program the server starts: the server answers 409
 * with the exact argv, which is shown and has to be confirmed before the
 * request is repeated with that argv echoed back.
 */

interface Props extends SectionProps {
  /** Only connectors of these kinds, and only presets of these kinds (the setup wizard asks for one kind at a time). */
  kinds?: string[];
}

const c0IsHarness = (c: Connector): boolean => c.source === "harness";
const BLANK: Connector = { kind: "generic", provider: "", enabled: false, mcp: { transport: "http", url: "" }, capabilities: {} };
const SECRET_REF = /\$\{secret:([A-Za-z0-9_.-]+)\}/g;

/** Names of the secrets a connector refers to. */
function secretsOf(c: Connector): string[] {
  const found = new Set<string>();
  const mcp = c.mcp ?? { transport: "http" as const };
  for (const v of [...Object.values(mcp.headers ?? {}), ...Object.values(mcp.env ?? {}), ...(mcp.args ?? []), mcp.url ?? ""]) for (const m of v.matchAll(SECRET_REF)) found.add(m[1]);
  return [...found];
}

export function ConnectorsSection({ onToast, onChanged, kinds, embedded }: Props) {
  const [list, setList] = useState<ConnectorList | null>(null);
  const [meta, setMeta] = useState<ConnectorsMeta | null>(null);
  const [presets, setPresets] = useState<ConnectorPreset[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; connector: Connector; preset?: ConnectorPreset; suggestId?: string } | null>(null);
  const [adding, setAdding] = useState(false);
  /** Choosing a server the harness already has. */
  const [picking, setPicking] = useState(false);
  /** In the setup wizard: what the default harness has, so "use what my harness already has" can be offered first. */
  const [offer, setOffer] = useState<HarnessServers | null>(null);
  /** A harness-provided stdio server: the command line to confirm before its tools are listed. */
  const [confirmTest, setConfirmTest] = useState<{ c: ConnectorInfo; argv: string[]; env: string[] } | null>(null);
  const [results, setResults] = useState<Record<string, TestResult | "running">>({});
  const [removing, setRemoving] = useState<ConnectorInfo | null>(null);

  const load = useCallback(() => {
    Promise.all([listConnectors(), getConnectorsMeta()])
      .then(([l, m]) => {
        setList(l);
        setMeta(m);
        setError(null);
      })
      .catch((e) => setError((e as Error).message));
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    listPresets()
      .then((r) => setPresets(r.presets))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!kinds) return;
    // Reads the harness's configuration files only: no model, no connection.
    discoverHarnessServers()
      .then((r) => setOffer(r.ok && r.servers.some((s) => s.attachable) ? r : null))
      .catch(() => undefined);
  }, [kinds]);

  const changed = () => {
    load();
    onChanged?.();
  };

  const shown = useMemo(() => (list?.connectors ?? []).filter((c) => !kinds || kinds.includes(c.kind)), [list, kinds]);
  const shownPresets = useMemo(() => presets.filter((p) => !kinds || kinds.includes(p.connector.kind)), [presets, kinds]);

  const test = async (c: ConnectorInfo, confirmArgv?: string[]) => {
    setResults((r) => ({ ...r, [c.id]: "running" }));
    try {
      const res = await testConnector(c.id, true, confirmArgv);
      setResults((r) => ({ ...r, [c.id]: res }));
      // A harness-provided connector's tool list was stored: the card shows it and what the connector provides now.
      if (res.toolsConfirmed || res.listed) changed();
    } catch (e) {
      const ask = confirmationOf(e);
      if (ask) {
        setResults((r) => {
          const { [c.id]: _gone, ...rest } = r;
          return rest;
        });
        setConfirmTest({ c, ...ask });
      } else setResults((r) => ({ ...r, [c.id]: { ok: false, latencyMs: 0, error: (e as Error).message } }));
    }
  };

  /** A listing that stores the tools of a harness-provided connector: through the harness (the user's explicit click), or typed in by hand. */
  const listTools = async (c: ConnectorInfo, run: () => Promise<TestResult>) => {
    setResults((r) => ({ ...r, [c.id]: "running" }));
    try {
      const res = await run();
      setResults((r) => ({ ...r, [c.id]: res }));
      if (res.listed) changed();
    } catch (e) {
      setResults((r) => ({ ...r, [c.id]: { ok: false, latencyMs: 0, error: (e as Error).message } }));
    }
  };

  /** Take a preset's capability map (in the server's own tool names) for a connector that maps nothing yet. */
  const applySuggestion = async (c: ConnectorInfo, s: NonNullable<ConnectorInfo["mapSuggestions"]>[number]) => {
    const { id, needs: _needs, readiness: _readiness, mapSuggestions: _suggestions, ...connector } = c;
    try {
      await updateConnector(id, { ...connector, capabilities: s.capabilities, notes: s.notes, preset: s.preset });
      onToast(`${id}: ${s.matched} capabilities mapped from the ${s.title} preset`, "ok");
      changed();
    } catch (e) {
      onToast(`Could not change ${id}: ${(e as Error).message}`, "err");
    }
  };

  /** Save a corrected capability map and test again, so the card shows whether it now matches the server. */
  const applyMap = async (c: ConnectorInfo, capabilities: Record<string, string[]>) => {
    const { id, needs: _needs, readiness: _readiness, mapSuggestions: _suggested, ...connector } = c;
    const notes = connector.notes ? Object.fromEntries(Object.entries(connector.notes).filter(([cap]) => cap in capabilities)) : undefined;
    try {
      await updateConnector(id, { ...connector, capabilities, ...(notes ? { notes } : {}), toolsConfirmed: false });
      onToast(`${id}: capability map corrected`, "ok");
      changed();
      await test(c);
    } catch (e) {
      onToast(`Could not change ${id}: ${(e as Error).message}`, "err");
    }
  };

  const toggle = async (c: ConnectorInfo) => {
    const { id, needs: _needs, readiness: _readiness, mapSuggestions: _suggested, ...connector } = c;
    try {
      await updateConnector(id, { ...connector, enabled: !c.enabled });
      onToast(c.enabled ? `${id} disabled` : `${id} enabled`, "ok");
      changed();
    } catch (e) {
      onToast(`Could not change ${id}: ${(e as Error).message}`, "err");
    }
  };

  const remove = async (c: ConnectorInfo) => {
    try {
      await deleteConnector(c.id);
      onToast(`${c.id} deleted`, "ok");
      setRemoving(null);
      changed();
    } catch (e) {
      onToast(`Could not delete ${c.id}: ${(e as Error).message}`, "err");
    }
  };

  if (error) return <div className="banner banner-error">Could not load the connectors: {error}</div>;
  if (!list)
    return (
      <p className="faint">
        <span className="spinner" /> Loading…
      </p>
    );

  return (
    <>
      {!embedded && !kinds && (
        <Group title="At a glance" hint="Every connector's state, and which capabilities agents can use right now.">
          <ConnectorOverview list={list} meta={meta} results={results} />
        </Group>
      )}
      <Group
        title={embedded ? "Connector" : "Connectors"}
        hint="A connector is an MCP server the agents may use, with a map from what agents ask for (capabilities) to the server's tools. The swarm itself never calls an outside service; agents do, through these."
        actions={
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setAdding(true)}>
            Add Connector
          </button>
        }
      >
        {kinds && offer && (
          <div className="banner banner-warn">
            <div>
              <strong>Your harness already has MCP servers.</strong> {offer.harness.displayName} has {offer.servers.filter((s) => s.attachable).map((s) => s.name).slice(0, 6).join(", ")}
              {offer.servers.filter((s) => s.attachable).length > 6 ? " and more" : ""} configured. If one of them is this service, use it as it is: nothing to declare again, and no secret to store here.
            </div>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setPicking(true)}>
              Use What My Harness Already Has
            </button>
          </div>
        )}
        {shown.length === 0 && <p className="faint">{kinds ? "None of this kind yet." : "No connector yet. Add one for your tracker and one for your code host to begin."}</p>}
        {shown.map((c) => {
          const users = meta?.usedBy[c.id] ?? [];
          const result = results[c.id];
          const missing = [...c.needs.secrets.filter((s) => !s.available).map((s) => `secret ${s.name}`), ...c.needs.env.filter((e) => !e.set).map((e) => `variable ${e.name}`)];
          const provenance = presets.find((p) => p.id === c.preset)?.tools;
          const guessed = c.toolsConfirmed === false ? [...new Set(Object.values(c.capabilities).flat())].filter((t) => toolStatus(t, provenance) !== "confirmed-from-docs") : [];
          return (
            <div className="st-card" key={c.id}>
              <div className="st-card-head">
                <strong>{c.id}</strong>
                <span className="pill pill-label">{c.kind}</span>
                {c.provider && <span className="faint">{c.provider}</span>}
                <span className={`vchip vchip-${c.enabled ? "ok" : "warn"}`}>{c.enabled ? "enabled" : "disabled"}</span>
                {c.source === "harness" && <span className="pill pill-label" title={`The MCP server '${c.server}' is the harness's own (${c.harness}): the swarm keeps no address and no secret for it`}>from {c.harness}</span>}
                {c.source === "harness" && c.enabled && c.readiness && !c.readiness.ready && (
                  <span className="vchip vchip-warn" title={c.readiness.problems.join(" ")}>
                    {c.listed ? `${Object.keys(c.readiness.missingTools).length} capabilit${Object.keys(c.readiness.missingTools).length === 1 ? "y" : "ies"} not provided` : "tools not listed"}
                  </span>
                )}
                {c.toolsConfirmed === false && c.source !== "harness" && (
                  <span
                    className="vchip vchip-warn"
                    title={`The capability map has not been checked against the server's real tools. Test the connector.${guessed.length ? ` Not named by the server's documentation: ${guessed.join(", ")}.` : " Every name is taken from the server's documentation."}`}
                  >
                    {guessed.length ? `${guessed.length} tool name${guessed.length === 1 ? "" : "s"} to confirm` : "tools unconfirmed"}
                  </span>
                )}
                {missing.length > 0 && <span className="vchip vchip-bad">missing: {missing.join(", ")}</span>}
                <span className="st-spacer" />
                <button type="button" className="btn btn-sm" disabled={result === "running"} onClick={() => void test(c)}>
                  {result === "running" ? "Testing…" : "Test"}
                </button>
                <button type="button" className="btn btn-sm" onClick={() => { const { id, needs: _n, readiness: _r, mapSuggestions: _m, ...connector } = c; setEditing({ id, connector }); }}>
                  Edit
                </button>
                <button type="button" className="btn btn-sm" onClick={() => void toggle(c)}>
                  {c.enabled ? "Disable" : "Enable"}
                </button>
                <button type="button" className="btn btn-ghost btn-sm btn-danger" onClick={() => setRemoving(c)}>
                  Delete
                </button>
              </div>
              <div className="st-card-body">
                {c.description && <p className="st-hint">{c.description}</p>}
                {c.source === "harness" || !c.mcp ? (
                  <ListedTools c={c} harness={list.harnesses?.find((h) => h.id === c.harness)} busy={result === "running"} onRefresh={() => void test(c)} />
                ) : (
                  <div>
                    <span className="st-k">{c.mcp.transport}</span> <code>{c.mcp.transport === "stdio" ? [c.mcp.command, ...(c.mcp.args ?? [])].join(" ") : c.mcp.url}</code>
                  </div>
                )}
                {/* A harness-provided connector says what it provides now with its listed tools (ListedTools above). */}
                {c.source !== "harness" && c.mcp && (
                  <div>
                    <span className="st-k">Provides</span>{" "}
                    {Object.keys(c.capabilities).length ? Object.keys(c.capabilities).map((cap) => <code key={cap}>{cap} </code>) : <span className="faint">no capability mapped</span>}
                  </div>
                )}
                {c.mapSuggestions?.map((s) => (
                  <div key={s.preset}>
                    <span className="st-k">Suggested</span>{" "}
                    The <strong>{s.title}</strong> preset fits {s.matched} of its {s.total} capabilities to this server's tools{s.prefix ? <> (named <code>{s.prefix}…</code>)</> : null}
                    {s.missing.length ? <span className="faint"> — no tool for {s.missing.join(", ")}</span> : null}.{" "}
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => void applySuggestion(c, s)}>
                      Apply This Map
                    </button>
                  </div>
                ))}
                <div>
                  <span className="st-k">Used by</span>{" "}
                  {users.length ? (
                    users.map((u) => (
                      <span key={u.agent} className={`pill pill-label st-pill${u.active ? "" : " st-dim"}`} title={`${u.capabilities.join(", ")}${u.active ? "" : " — not in use while the connector is disabled"}`}>
                        {u.agent}
                      </span>
                    ))
                  ) : (
                    <span className="faint">no agent</span>
                  )}
                </div>
                {result && result !== "running" && result.needsHarness && (
                  <HarnessHeld result={result} busy={false} onListThroughHarness={() => void listTools(c, () => listThroughHarness(c.id))} onManual={(tools) => void listTools(c, () => setListedTools(c.id, tools))} />
                )}
                {result && result !== "running" && !result.needsHarness && <TestOutcome result={result} capabilities={c.capabilities} aliases={c.toolAliases} onApply={(capabilities) => void applyMap(c, capabilities)} />}
              </div>
            </div>
          );
        })}
      </Group>

      {adding && (
        <Dialog
          title="Add A Connector"
          wide
          onClose={() => setAdding(false)}
          actions={
            <button type="button" className="btn btn-ghost" onClick={() => setAdding(false)}>
              Cancel
            </button>
          }
        >
          <p className="modal-sub">Start from a preset — a template with the usual capability map for that kind of service — or from a blank entry.</p>
          <div className="st-presets">
            <button type="button" className="st-preset" onClick={() => { setAdding(false); setPicking(true); }}>
              <strong>Use a server my harness already has</strong>
              <span className="pill pill-label">no secret here</span>
              <span className="st-hint">An MCP server your harness is already configured for and signed in to: pick it from the harness's own list instead of declaring it again.</span>
            </button>
            {shownPresets.map((p) => (
              <button type="button" className="st-preset" key={p.id} onClick={() => { setAdding(false); setEditing({ id: null, connector: structuredClone(p.connector), preset: p }); }}>
                <strong>{p.title}</strong>
                <span className="pill pill-label">{p.connector.kind}</span>
                <span className="st-hint">{p.description}</span>
              </button>
            ))}
            {!shownPresets.some((p) => p.connector.kind === "generic") && (
              <button type="button" className="st-preset" onClick={() => { setAdding(false); setEditing({ id: null, connector: { ...structuredClone(BLANK), kind: kinds?.[0] ?? "generic" } }); }}>
                <strong>Blank</strong>
                <span className="st-hint">Any MCP server: give its address or command, then map its tools.</span>
              </button>
            )}
          </div>
        </Dialog>
      )}

      {picking && (
        <HarnessServerPicker
          harnesses={list.harnesses ?? []}
          presets={shownPresets}
          kinds={kinds}
          onClose={() => setPicking(false)}
          onPick={({ harness, server, preset }) => {
            setPicking(false);
            setEditing({ id: null, connector: harnessConnector(preset, harness, server, preset?.connector.kind ?? kinds?.[0] ?? "generic"), preset, suggestId: idFromServer(server) });
          }}
        />
      )}

      {confirmTest && (
        <ConfirmCommand
          what={`Listing the tools of ${confirmTest.c.id} starts the command the harness has configured for '${confirmTest.c.server}'.`}
          commands={[{ id: confirmTest.c.id, argv: confirmTest.argv, env: confirmTest.env }]}
          onCancel={() => setConfirmTest(null)}
          onConfirm={() => {
            const { c, argv } = confirmTest;
            setConfirmTest(null);
            void test(c, argv);
          }}
        />
      )}

      {editing && (
        <ConnectorEditor
          id={editing.id}
          suggestId={editing.suggestId}
          initial={editing.connector}
          preset={editing.preset ?? presets.find((p) => p.id === editing.connector.preset)}
          list={list}
          secretStatus={meta?.secrets ?? {}}
          onToast={onToast}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            changed();
          }}
        />
      )}

      {removing && (
        <Dialog
          title={`Delete ${removing.id}?`}
          onClose={() => setRemoving(null)}
          actions={
            <>
              <button type="button" className="btn btn-ghost" onClick={() => setRemoving(null)}>
                Cancel
              </button>
              <button type="button" className="btn btn-danger-solid" onClick={() => void remove(removing)}>
                Delete Connector
              </button>
            </>
          }
        >
          <p className="modal-sub">
            {(meta?.usedBy[removing.id] ?? []).filter((u) => u.active).length > 0
              ? `These agents lose the tools it provides: ${(meta?.usedBy[removing.id] ?? []).filter((u) => u.active).map((u) => u.agent).join(", ")}.`
              : "No agent is using it."}{" "}
            Its secrets are kept; remove them separately if they are no longer needed.
          </p>
        </Dialog>
      )}
    </>
  );
}

const STATUS_CHIP: Record<ToolStatus, { cls: string; text: string; title: string }> = {
  "on-server": { cls: "vchip vchip-ok", text: "on the server", title: "The server listed this tool in the test." },
  "not-on-server": { cls: "vchip vchip-bad", text: "not on the server", title: "The server was tested and has no tool of this name." },
  "confirmed-from-docs": { cls: "pill pill-label", text: "from the docs", title: "The server's documentation names this tool. A test confirms it for your server." },
  "to-be-confirmed": { cls: "vchip vchip-warn", text: "to be confirmed", title: "A best guess of the preset: the server's documentation does not name it. Test the connector to see the real name." },
  unverified: { cls: "vchip vchip-warn", text: "not checked", title: "Not from a preset and not tested yet." },
};

/** One mapped tool name the server does not have, with the buttons that fix it. */
function ToolFix({ r, onUse, onRemove }: { r: ToolReconciliation; onUse: (tool: string) => void; onRemove: () => void }) {
  const choices = [...(r.suggestion ? [r.suggestion] : []), ...(r.alternatives ?? [])];
  return (
    <span className="st-fix">
      {r.match === "closest" ? "closest:" : choices.length ? "nearest:" : "no tool on the server does the same under a similar name — pick one from the list below, or"}
      {choices.map((t, i) => (
        <button type="button" key={t} className={`btn btn-sm${i === 0 && r.match === "closest" ? " btn-primary" : ""}`} title={`Replace ${r.tool} with ${t} for ${r.capability}`} onClick={() => onUse(t)}>
          Use {t}
        </button>
      ))}
      <button type="button" className="btn btn-ghost btn-sm" title={`Take ${r.tool} out of ${r.capability}`} onClick={onRemove}>
        Remove
      </button>
    </span>
  );
}

/**
 * The confirmation for a preset's tracker settings: every setting that would
 * change with its value before and after, what stays as it is although the
 * preset suggests something else, and what is left to set by hand.
 */
export function TrackerPlanView({ plan, onApply, onCancel }: { plan: TrackerSettingsPlan; onApply: () => void; onCancel: () => void }) {
  return (
    <div className="banner banner-warn" role="group" aria-label="Tracker settings to apply">
      {plan.changes.length ? (
        <>
          <div>
            Applying changes {plan.changes.length} tracker setting{plan.changes.length === 1 ? "" : "s"}:
          </div>
          <ul className="st-list">
            {plan.changes.map((ch) => (
              <li key={ch.path}>
                <code>tracker.{ch.path}</code>: {ch.from === undefined ? <span className="faint">(not set)</span> : <code>{settingText(ch.from)}</code>} → {ch.to === undefined ? <strong>removed</strong> : <code>{settingText(ch.to)}</code>}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <div>Nothing to change: the tracker settings already have what this template suggests, or values of their own.</div>
      )}
      {plan.kept.length > 0 && (
        <>
          <div>Kept as they are:</div>
          <ul className="st-list">
            {plan.kept.map((k) => (
              <li key={k.path}>
                <code>tracker.{k.path}</code>: <code>{settingText(k.value)}</code> <span className="st-hint">— {k.reason} (the template suggests {settingText(k.suggested)})</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {plan.todo.length > 0 && (
        <ul className="st-list">
          {plan.todo.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
      )}
      <div>
        {plan.changes.length > 0 && (
          <button type="button" className="btn btn-sm btn-primary" onClick={onApply}>
            Apply {plan.changes.length === 1 ? "This Change" : `These ${plan.changes.length} Changes`}
          </button>
        )}
        <button type="button" className="btn btn-ghost btn-sm st-pill" onClick={onCancel}>
          {plan.changes.length ? "Cancel" : "Close"}
        </button>
      </div>
    </div>
  );
}

/**
 * What a test found: the server, its tools and how they compare with the
 * capability map — or the error. With `capabilities` the comparison is redone
 * here against the map as it is now, and with `onApply` each mismatch has the
 * buttons that correct it.
 */
export function TestOutcome({ result, capabilities, aliases, onApply, onPick }: { result: TestResult; capabilities?: Record<string, string[]>; aliases?: Record<string, string>; onApply?: (capabilities: Record<string, string[]>) => void; onPick?: (tool: string) => void }) {
  if (!result.ok)
    return (
      <div className="banner banner-error st-test" role="alert">
        <strong>Connection failed</strong>
        {result.latencyMs > 0 ? ` after ${result.latencyMs} ms` : ""}: {result.error ?? "no reason given"}
      </div>
    );
  const names = (result.tools ?? []).map((t) => t.name);
  const reconcile: ToolReconciliation[] = capabilities ? reconcileTools(capabilities, names, { aliases }) : (result.capabilityCheck?.reconcile ?? []);
  const off = reconcile.filter((r) => r.match !== "exact");
  const suggested = off.filter((r) => r.match === "closest");
  const mapped = new Set(Object.values(capabilities ?? {}).flat());
  const unmapped = capabilities ? names.filter((t) => !mapped.has(t)) : (result.capabilityCheck?.unmappedTools ?? []);
  return (
    <div className="st-test">
      <div>
        <span className="vchip vchip-ok">connected</span> in {result.latencyMs} ms
        {result.server?.name && (
          <>
            {" "}
            — {result.server.name} {result.server.version}
          </>
        )}
        {(result.toolsConfirmed || (reconcile.length > 0 && off.length === 0)) && <span className="vchip vchip-ok st-pill">{result.toolsConfirmed ? "capability map confirmed" : "every mapped tool is on the server"}</span>}
      </div>
      {off.length > 0 && (
        <div className="banner banner-warn">
          <div>
            The capability map names {off.length} tool{off.length === 1 ? "" : "s"} this server does not have.
            {onApply && capabilities && suggested.length > 0 && (
              <button type="button" className="btn btn-sm btn-primary st-pill" onClick={() => onApply(applySuggestions(capabilities, reconcile))}>
                Use the {suggested.length === 1 ? "closest match" : `${suggested.length} closest matches`}
              </button>
            )}
          </div>
          <ul className="st-list">
            {off.map((r) => (
              <li key={`${r.capability}:${r.tool}`}>
                <code>{r.capability}</code> → <code>{r.tool}</code>{" "}
                {onApply && capabilities ? (
                  <ToolFix r={r} onUse={(t) => onApply(replaceTool(capabilities, r.capability, r.tool, t))} onRemove={() => onApply(replaceTool(capabilities, r.capability, r.tool))} />
                ) : r.suggestion ? (
                  <span className="st-hint">closest: {r.suggestion}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      )}
      <details className="st-tools" open={names.length <= 12 || !!onPick}>
        <summary>
          {names.length} tool{names.length === 1 ? "" : "s"} discovered
          {unmapped.length > 0 ? ` — ${unmapped.length} not mapped to a capability` : ""}
        </summary>
        <ul className="st-list">
          {(result.tools ?? []).map((t) => (
            <li key={t.name}>
              {onPick ? (
                <button type="button" className="btn btn-ghost btn-sm st-mono" title="Add this tool to the capability whose field you used last" onClick={() => onPick(t.name)}>
                  {t.name}
                </button>
              ) : (
                <code>{t.name}</code>
              )}
              {unmapped.includes(t.name) && <span className="faint"> (unmapped)</span>}
              {t.description && <span className="st-hint"> — {t.description.slice(0, 140)}</span>}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function ConnectorEditor({ id, suggestId, initial, preset, list, secretStatus, onToast, onClose, onSaved }: { id: string | null; suggestId?: string; initial: Connector; preset?: ConnectorPreset; list: ConnectorList; secretStatus: ConnectorsMeta["secrets"]; onToast: SectionProps["onToast"]; onClose: () => void; onSaved: () => void }) {
  const isNew = id === null;
  const [newId, setNewId] = useState(suggestId ?? preset?.id ?? "");
  /** The harness provides the server: there is no MCP entry and no secret to edit. */
  const held = c0IsHarness(initial);
  const [c, setC] = useState<Connector>(() => structuredClone(initial));
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [savedSecrets, setSavedSecrets] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<FieldError[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TestResult | "running" | null>(null);
  const [confirm, setConfirm] = useState<{ argv: string[]; env: string[]; then: "save" | "test" } | null>(null);
  /** What applying the preset's tracker settings would change, while the person is asked to confirm it. */
  const [trackerPlan, setTrackerPlan] = useState<TrackerSettingsPlan | null>(null);
  /** Bumped when the map is changed by a button, so the uncontrolled fields show the new value. */
  const [rev, setRev] = useState(0);
  /** The capability whose field was used last: a click on a discovered tool adds to it. */
  const [activeCap, setActiveCap] = useState<string | null>(null);

  // Changed and not saved: the Settings page marks the section and asks before a move away discards it; so does closing this dialog.
  const edited = useMemo(() => JSON.stringify(c) !== JSON.stringify(initial) || newId !== (suggestId ?? preset?.id ?? "") || Object.values(secrets).some(Boolean), [c, initial, newId, preset, secrets]);
  useUnsaved("connectors", "connector-editor", edited);
  const close = () => {
    if (!edited || window.confirm(discardMessage(isNew ? "The new connector" : `The connector ${id}`))) onClose();
  };

  const theId = isNew ? newId.trim() : id;
  const at = `connectors.${theId}`;
  const err = (path: string) => errorAt(errors, `${at}.${path}`);
  const mcp: McpEntry = c.mcp ?? { transport: "http" };
  const setMcp = (patch: Partial<McpEntry>) => setC((x) => ({ ...x, mcp: { ...(x.mcp ?? { transport: "http" as const }), ...patch } }));
  const needed = secretsOf(c);
  const capsOfKind = Object.entries(list.capabilities).filter(([, info]) => c.kind === "generic" || info.kind === c.kind);
  const otherCaps = Object.keys(c.capabilities).filter((cap) => !capsOfKind.some(([k]) => k === cap));
  /** The server's tools once a test has listed them; undefined before. */
  const discovered = result && result !== "running" && result.ok ? (result.tools ?? []).map((t) => t.name) : undefined;
  const reconciled = discovered ? reconcileTools(c.capabilities, discovered, { aliases: c.toolAliases }) : [];
  const provenance = c.preset === preset?.id || isNew ? preset?.tools : undefined;
  const toConfirm = discovered ? 0 : [...new Set(Object.values(c.capabilities).flat())].filter((t) => toolStatus(t, provenance) !== "confirmed-from-docs").length;

  /** Replace the capability map (a fix, a pick from the discovered list). An edited map has to be checked against the server again. */
  const setCapabilities = (capabilities: Record<string, string[]>) => {
    setC((x) => ({ ...x, capabilities, ...(x.toolsConfirmed !== undefined ? { toolsConfirmed: false } : {}) }));
    setRev((r) => r + 1);
  };
  const addTool = (cap: string, tool: string) => setCapabilities({ ...c.capabilities, [cap]: [...new Set([...(c.capabilities[cap] ?? []), tool])] });
  const setNote = (cap: string, text: string) =>
    setC((x) => {
      const notes = { ...(x.notes ?? {}) };
      if (text.trim()) notes[cap] = text;
      else delete notes[cap];
      return { ...x, notes };
    });
  /** The connector as it is saved and tested: a usage note is kept only for a capability that is mapped. */
  const draft = (): Connector => {
    const notes = Object.fromEntries(Object.entries(c.notes ?? {}).filter(([cap, text]) => cap in c.capabilities && text.trim()));
    const { notes: _notes, ...rest } = c;
    return { ...rest, ...(Object.keys(notes).length ? { notes } : {}) };
  };
  /** Work out what the preset's tracker settings would change; nothing is saved until the person confirms the list. */
  const planTracker = async () => {
    const suggested = preset?.settings?.tracker;
    if (!suggested) return;
    try {
      const current = (await getSection<{ tracker: Record<string, unknown> }>("workflow")).value.tracker;
      setTrackerPlan(planTrackerSettings(current, suggested));
    } catch (e) {
      onToast(`Could not read the tracker settings: ${(e as Error).message}`, "err");
    }
  };
  const applyTracker = async () => {
    if (!trackerPlan?.changes.length) return;
    try {
      await putSection("workflow", { tracker: trackerPlan.tracker });
      setTrackerPlan(null);
      onToast("Tracker settings applied — review them under Workflow", "ok");
    } catch (e) {
      onToast(`Could not apply the tracker settings: ${(e as Error).message}`, "err");
    }
  };

  const fail = (e: unknown) => {
    const se = e as SettingsError;
    setErrors(se.errors ?? []);
    setMessage(se.message);
  };

  /** Store the secret values typed in this dialog. They go to the server and are not read back. */
  const storeSecrets = async () => {
    for (const [name, value] of Object.entries(secrets)) {
      if (!value) continue;
      await setSecret(name, value);
      setSavedSecrets((s) => ({ ...s, [name]: true }));
    }
    setSecrets({});
  };

  const save = async (confirmArgv?: string[]) => {
    if (!theId) return setMessage("Give the connector an id.");
    setBusy(true);
    setMessage(null);
    setErrors([]);
    try {
      await storeSecrets();
      if (isNew) await createConnector(theId, { ...draft(), ...(preset ? { preset: preset.id } : {}) }, confirmArgv);
      else await updateConnector(theId, draft(), confirmArgv);
      onToast(`${theId} saved`, "ok");
      onSaved();
    } catch (e) {
      const ask = confirmationOf(e);
      if (ask) setConfirm({ ...ask, then: "save" });
      else fail(e);
    } finally {
      setBusy(false);
    }
  };

  const test = async (confirmArgv?: string[]) => {
    setResult("running");
    setMessage(null);
    setErrors([]);
    try {
      await storeSecrets();
      setResult(await testDraftConnector(theId || "draft", draft(), confirmArgv));
    } catch (e) {
      setResult(null);
      const ask = confirmationOf(e);
      if (ask) setConfirm({ ...ask, then: "test" });
      else fail(e);
    }
  };

  if (confirm)
    return (
      <ConfirmCommand
        what={confirm.then === "test" ? "Testing this connector starts its program." : "Saving this connector lets agent runs start its program."}
        commands={[{ id: theId || undefined, argv: confirm.argv, env: confirm.env }]}
        busy={busy}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          const { argv, then } = confirm;
          setConfirm(null);
          void (then === "save" ? save(argv) : test(argv));
        }}
      />
    );

  return (
    <Dialog
      title={isNew ? (preset ? `Add ${preset.title}` : "Add A Connector") : `Edit ${id}`}
      wide
      onClose={close}
      actions={
        <>
          <button type="button" className="btn btn-ghost" onClick={close}>
            Cancel
          </button>
          <button type="button" className="btn" disabled={result === "running" || busy} onClick={() => void test()}>
            {result === "running" ? "Testing…" : "Test"}
          </button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()}>
            {busy ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      <div className="st-editor">
        {held && preset && (
          <div className="banner banner-warn">
            The capability map comes from the {preset.title} preset; its address and secrets are not used. Use Test: every tool name is compared with the tools the harness's server really lists, and a name that differs gets a button that corrects it.
          </div>
        )}
        {!held && preset && !preset.toolsConfirmed && c.toolsConfirmed !== true && (
          <div className="banner banner-warn">
            This connector comes from a template. Fill in what is marked REPLACE-ME, then use Test: every tool name is compared with the tools the server really lists, and a name that differs gets a button that corrects it.
          </div>
        )}
        {preset && (preset.server || (preset.setup ?? []).length > 0) && (
          <details className="st-tools" open={isNew}>
            <summary>About this preset{preset.server ? ` — written for ${preset.server.name}` : ""}</summary>
            {preset.server && preset.server.docs.length > 0 && (
              <p className="st-hint">
                {held ? "The tool names of the capability map" : "Tool names and the server entry"} were taken from its documentation{preset.server.checked ? ` (read ${preset.server.checked})` : ""}:{" "}
                {preset.server.docs.map((d) => (
                  <a key={d} href={d} target="_blank" rel="noreferrer noopener" className="st-pill">
                    {d.replace(/^https:\/\//, "")}
                  </a>
                ))}
              </p>
            )}
            {held && (preset.setup ?? []).length > 0 && (
              <p className="st-hint">The preset's setup steps (installing its server, creating a token, storing a secret) do not apply: your harness already has the server and its sign-in.</p>
            )}
            {!held && (preset.setup ?? []).length > 0 && (
              <ol className="st-list">
                {(preset.setup ?? []).map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            )}
            {preset.settings?.tracker && (
              <div>
                <p className="st-hint">
                  Tracker settings that usually go with it (key pattern, issue address, status categories, stage → status map): <code>{JSON.stringify(preset.settings.tracker)}</code>
                </p>
                {trackerPlan ? (
                  <TrackerPlanView plan={trackerPlan} onApply={() => void applyTracker()} onCancel={() => setTrackerPlan(null)} />
                ) : (
                  <button type="button" className="btn btn-sm" title="Shows what would change first; nothing is saved until you confirm" onClick={() => void planTracker()}>
                    Apply These Tracker Settings…
                  </button>
                )}
              </div>
            )}
          </details>
        )}
        <Notices message={message} errors={errors.filter((e) => !e.path.startsWith(`${at}.`))} />
        <div className="st-grid st-grid-3">
          <Field label="Id" hint="Becomes the MCP server name in every run." error={isNew ? errorAt(errors, "id") : undefined}>
            <Text mono value={theId} disabled={!isNew} onChange={setNewId} />
          </Field>
          <Field label="Kind" error={err("kind")}>
            <select className="select" value={c.kind} onChange={(e) => setC({ ...c, kind: e.target.value })}>
              {list.kinds.map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </Field>
          <Field label="Provider" hint="A free label." error={err("provider")}>
            <Text mono value={c.provider} onChange={(provider) => setC({ ...c, provider })} />
          </Field>
          <Field label="Description" error={err("description")} wide>
            <Text value={c.description} onChange={(description) => setC({ ...c, description })} />
          </Field>
        </div>
        <Check checked={c.enabled} onChange={(enabled) => setC({ ...c, enabled })}>
          Enabled — agents may use it
        </Check>

        {held ? (
          <>
            <h4 className="st-sub-title">Server of the harness</h4>
            <div className="st-grid st-grid-3">
              <Field label="Harness" hint="Only runs on this harness can use the connector." error={err("harness")}>
                <select className="select" value={c.harness ?? ""} onChange={(e) => setC({ ...c, harness: e.target.value })}>
                  {(list.harnesses ?? []).map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.displayName}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Server name" hint="Exactly as the harness knows it." error={err("server")} wide>
                <Text mono value={c.server} onChange={(server) => setC({ ...c, server })} />
              </Field>
            </div>
            <p className="st-hint">
              The harness has this server configured and holds its sign-in. Nothing of that is kept here: no address, no command, no secret. Test lists the server's tools — directly when the harness's configuration is enough to reach it, otherwise it says so and
              offers listing through the harness once the connector is saved. The connector counts once its tools are listed and the capability map fits them.
            </p>
          </>
        ) : (
          <>
        <h4 className="st-sub-title">MCP server</h4>
        <div className="st-grid st-grid-3">
          <Field label="Transport" error={err("mcp.transport")}>
            <select
              className="select"
              value={mcp.transport}
              onChange={(e) => {
                const transport = e.target.value as McpEntry["transport"];
                setC({ ...c, mcp: transport === "stdio" ? { transport, command: mcp.command ?? "", args: mcp.args ?? [], env: mcp.env ?? {} } : { transport, url: mcp.url ?? "", headers: mcp.headers ?? {} } });
              }}
            >
              <option value="http">http — a server at an address</option>
              <option value="sse">sse — a server at an address (event stream)</option>
              <option value="stdio">stdio — a program on this machine</option>
            </select>
          </Field>
          {mcp.transport !== "stdio" ? (
            <Field label="Address" error={err("mcp.url")} wide>
              <Text mono value={mcp.url} placeholder="https://mcp.example.com/mcp" onChange={(url) => setMcp({ url })} />
            </Field>
          ) : (
            <Field label="Program" hint="The executable: a name on PATH. It is started directly, not through a shell." error={err("mcp.command")} wide>
              <Text mono value={mcp.command} onChange={(command) => setMcp({ command })} />
            </Field>
          )}
        </div>
        {mcp.transport !== "stdio" ? (
          <Field label="Headers" hint="Refer to a secret as ${secret:NAME}; never paste a token here." error={err("mcp.headers")} wide>
            <KeyValues value={mcp.headers ?? {}} onChange={(headers) => setMcp({ headers })} keyLabel="Header" valueLabel="Value" keyPlaceholder="Authorization" valuePlaceholder="Bearer ${secret:NAME}" addLabel="Add Header" />
          </Field>
        ) : (
          <>
            <Field label="Arguments" hint="One per line, exactly as the program receives them. No quoting, no shell expansion." error={err("mcp.args")} wide>
              <textarea className="textarea st-mono" rows={Math.max(2, (mcp.args ?? []).length + 1)} value={(mcp.args ?? []).join("\n")} spellCheck={false} onChange={(e) => setMcp({ args: e.target.value === "" ? [] : e.target.value.split("\n") })} />
            </Field>
            <Field label="Environment" hint="Refer to a secret as ${secret:NAME}; never paste a token here." error={err("mcp.env")} wide>
              <KeyValues value={mcp.env ?? {}} onChange={(env) => setMcp({ env })} keyLabel="Variable" valueLabel="Value" valuePlaceholder="${secret:NAME}" addLabel="Add Variable" />
            </Field>
            <div className="banner banner-warn">
              This connector runs <code>{[mcp.command || "(no program)", ...(mcp.args ?? [])].join(" ")}</code> on this machine. You will be shown the exact command line and asked to confirm before it is saved or tested.
            </div>
          </>
        )}

          </>
        )}

        {needed.length > 0 && (
          <>
            <h4 className="st-sub-title">Secrets</h4>
            <p className="st-hint">Stored on this machine in a file only your user can read. A stored value is never shown again: leave a field empty to keep what is stored, type to replace it.</p>
            <div className="st-grid">
              {needed.map((name) => {
                const stored = savedSecrets[name] || secretStatus[name]?.available === true;
                return (
                  <Field key={name} label={name} hint={stored ? "A value is stored." : "No value stored yet."}>
                    <input className="input st-input st-mono" type="password" autoComplete="new-password" placeholder={stored ? "•••••••• (stored — type to replace)" : "paste the value"} value={secrets[name] ?? ""} onChange={(e) => setSecrets({ ...secrets, [name]: e.target.value })} />
                  </Field>
                );
              })}
            </div>
          </>
        )}

        <h4 className="st-sub-title">Capability map</h4>
        <p className="st-hint">For each thing agents may ask for, the tools of this server that do it (comma-separated tool names, without the server prefix). An agent gets exactly the tools of the capabilities it asks for, and reads the usage note of each in its prompt.</p>
        {!discovered && toConfirm > 0 && (
          <div className="banner banner-warn">
            {toConfirm} tool name{toConfirm === 1 ? " is" : "s are"} not confirmed by the server's documentation. Use Test to compare the map with the server's tool list.
          </div>
        )}
        {discovered && (
          <p className="st-hint">
            {activeCap ? (
              <>
                A click on a discovered tool (below the map) adds it to <code>{activeCap}</code>.
              </>
            ) : (
              "Click into a capability's field, then on a discovered tool (below the map) to add it."
            )}
          </p>
        )}
        <table className="st-table">
          <tbody>
            {[...capsOfKind.map(([k]) => k), ...otherCaps].map((cap) => {
              const tools = c.capabilities[cap] ?? [];
              return (
                <tr key={cap} className={activeCap === cap ? "is-active" : undefined}>
                  <td>
                    <code>{cap}</code>
                    {list.capabilities[cap]?.write && <span className="vchip vchip-warn st-pill">writes</span>}
                    <div className="st-hint">{list.capabilities[cap]?.description}</div>
                  </td>
                  <td>
                    <input
                      className="input st-input st-mono"
                      aria-label={`Tools for ${cap}`}
                      defaultValue={tools.join(", ")}
                      key={`${cap}:${rev}`}
                      onFocus={() => setActiveCap(cap)}
                      onChange={(e) => {
                        const next = toList(e.target.value);
                        setC((x) => {
                          const capabilities = { ...x.capabilities };
                          if (next.length) capabilities[cap] = next;
                          else delete capabilities[cap];
                          // An edited map has to be checked against the server again.
                          return { ...x, capabilities, ...(x.toolsConfirmed !== undefined ? { toolsConfirmed: false } : {}) };
                        });
                      }}
                    />
                    {err(`capabilities.${cap}`) && <span className="st-error">{err(`capabilities.${cap}`)}</span>}
                    {tools.length > 0 && (
                      <div className="st-toolchips">
                        {tools.map((t) => {
                          const status = toolStatus(t, provenance, discovered);
                          const chip = STATUS_CHIP[status];
                          const r = reconciled.find((x) => x.capability === cap && x.tool === t);
                          const source = status === "confirmed-from-docs" ? provenance?.[t]?.source : undefined;
                          return (
                            <div key={t}>
                              <code>{t}</code>{" "}
                              <span className={chip.cls} title={source ? `${chip.title} ${source}` : chip.title}>
                                {chip.text}
                              </span>{" "}
                              {r && r.match !== "exact" && <ToolFix r={r} onUse={(use) => setCapabilities(replaceTool(c.capabilities, cap, t, use))} onRemove={() => setCapabilities(replaceTool(c.capabilities, cap, t))} />}
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {tools.length > 0 && (
                      <details className="st-note">
                        <summary>{c.notes?.[cap] ? "Usage note" : "Add a usage note"}</summary>
                        <textarea
                          className="textarea"
                          rows={4}
                          aria-label={`Usage note for ${cap}`}
                          placeholder="How to do this on this server: the query language, field names, how results page. Agents read it in their prompt."
                          value={c.notes?.[cap] ?? ""}
                          onChange={(e) => setNote(cap, e.target.value)}
                        />
                      </details>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {result && result !== "running" && (
          result.needsHarness ? (
            <div className="banner banner-warn st-test" role="status">
              <strong>The swarm cannot list this server's tools itself.</strong> {result.error}. This is expected for a server that signs in with OAuth. Save the connector, then press Test on its card and choose List Through The Harness: it runs the harness once to read the tool names, and shows what that costs first.
            </div>
          ) : (
            <>
              {held && result.ok && <p className="st-hint">These tools are kept for a few minutes: Save now and the connector is stored with this list, without testing again.</p>}
              <TestOutcome result={result} capabilities={c.capabilities} aliases={c.toolAliases} onApply={setCapabilities} onPick={activeCap ? (tool) => addTool(activeCap, tool) : undefined} />
            </>
          )
        )}
      </div>
    </Dialog>
  );
}
