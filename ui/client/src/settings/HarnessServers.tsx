import { useCallback, useEffect, useState } from "react";
import { discoverHarnessServers, type Connector, type ConnectorHarness, type ConnectorInfo, type ConnectorPreset, type HarnessServer, type HarnessServers, type TestResult } from "./api";
import { Dialog, Field, Text, toList } from "./bits";

/**
 * Connectors the harness provides: the user's harness already has the MCP
 * server (configured and signed in there), and the connector only names it.
 *
 *   - HarnessServerPicker: asks the chosen harness which servers it has and
 *     lists them; a harness that cannot say gets a field for the name.
 *   - ListedTools: on the card of such a connector — the tool list as it was
 *     last read, with its age and a Refresh, and what is still missing.
 *   - HarnessHeld: what a test answers when the harness holds the server's
 *     sign-in: it says so, shows what listing through the harness costs, and
 *     only its button starts that.
 *
 * Nothing here shows or sends a credential: the server answers with masked
 * addresses and command lines only.
 */

const STATE: Record<NonNullable<HarnessServer["state"]>, { cls: string; text: string }> = {
  connected: { cls: "vchip vchip-ok", text: "connected" },
  "needs-auth": { cls: "vchip vchip-warn", text: "needs sign-in" },
  failed: { cls: "vchip vchip-bad", text: "failed to connect" },
  "pending-approval": { cls: "vchip vchip-warn", text: "pending approval" },
  disabled: { cls: "vchip vchip-warn", text: "disabled" },
  "not-checked": { cls: "pill pill-label", text: "not checked" },
};

/** "3 minutes ago", "2 days ago". */
export function ageOf(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (!Number.isFinite(s)) return "at an unknown time";
  if (s < 60) return "just now";
  const units: Array<[number, string]> = [[86400, "day"], [3600, "hour"], [60, "minute"]];
  for (const [size, name] of units) {
    if (s >= size) {
      const n = Math.floor(s / size);
      return `${n} ${name}${n === 1 ? "" : "s"} ago`;
    }
  }
  return "just now";
}

/** A connector id made from a server's name. */
export const idFromServer = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);

/**
 * A new connector for a server the harness has: a preset's capability map, notes and aliases when one is chosen — never
 * its MCP entry or secrets. Enabled from the start: there is no address or secret to fill in first, it only waits for
 * its tools to be listed.
 */
export function harnessConnector(preset: ConnectorPreset | undefined, harness: string, server: string, kind: string): Connector {
  if (!preset) return { kind, provider: "", enabled: true, source: "harness", harness, server, capabilities: {} };
  const { mcp: _mcp, toolsConfirmed: _confirmed, ...rest } = structuredClone(preset.connector);
  return { ...rest, enabled: true, source: "harness", harness, server };
}

export function HarnessServerPicker({
  harnesses,
  presets,
  kinds,
  onPick,
  onClose,
}: {
  harnesses: ConnectorHarness[];
  presets: ConnectorPreset[];
  kinds?: string[];
  onPick: (choice: { harness: string; server: string; preset?: ConnectorPreset }) => void;
  onClose: () => void;
}) {
  const [harness, setHarness] = useState<string | undefined>(undefined);
  const [found, setFound] = useState<HarnessServers | null>(null);
  const [loading, setLoading] = useState<"files" | "probe" | null>("files");
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [presetId, setPresetId] = useState(presets.length === 1 && kinds ? presets[0].id : "");

  const load = useCallback((id: string | undefined, probe: boolean) => {
    setLoading(probe ? "probe" : "files");
    setError(null);
    discoverHarnessServers(id, probe)
      .then((r) => {
        setFound(r);
        setHarness(r.harness.id);
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setLoading(null));
  }, []);
  useEffect(() => load(undefined, false), [load]);

  const preset = presets.find((p) => p.id === presetId);
  const pick = (server: string) => harness && server.trim() && onPick({ harness, server: server.trim(), ...(preset ? { preset } : {}) });
  const info = found?.harness;

  return (
    <Dialog
      title="Use A Server My Harness Already Has"
      wide
      onClose={onClose}
      actions={
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          Cancel
        </button>
      }
    >
      <p className="modal-sub">
        The connector names an MCP server your harness has configured and is signed in to. The swarm keeps no address and no secret for it; runs on that harness are given the server, limited to the tools of the capabilities they need.
      </p>
      <div className="st-grid st-grid-3">
        <Field label="Harness" hint="The connector can only be used by runs on this harness.">
          <select className="select" value={harness ?? ""} disabled={loading !== null} onChange={(e) => load(e.target.value, false)}>
            {harnesses.map((h) => (
              <option key={h.id} value={h.id}>
                {h.displayName}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Capability map" hint="A preset gives the usual map for that kind of service. Its address and secrets are not used.">
          <select className="select" value={presetId} onChange={(e) => setPresetId(e.target.value)}>
            <option value="">Blank — map the tools yourself</option>
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
        </Field>
      </div>

      {error && <div className="banner banner-error">Could not ask the harness: {error}</div>}
      {loading && (
        <p className="faint">
          <span className="spinner" /> {loading === "probe" ? "Asking the harness for each server's connection state…" : "Reading the harness's configuration…"}
        </p>
      )}
      {found && !loading && (
        <>
          {found.ok && found.servers.length > 0 && (
            <div className="st-presets">
              {found.servers.map((s) => {
                const used = found.used[s.name] ?? [];
                return (
                  <button type="button" className="st-preset" key={s.name} disabled={!s.attachable} title={s.attachable ? `Add a connector for ${s.name}` : s.note} onClick={() => pick(s.name)}>
                    <strong>{s.name}</strong>
                    {s.transport && <span className="pill pill-label">{s.transport}</span>}
                    {s.scope && <span className="pill pill-label st-pill">{s.scope} scope</span>}
                    {s.state && <span className={`${STATE[s.state].cls} st-pill`} title={s.stateDetail}>{STATE[s.state].text}</span>}
                    {s.target && <code className="st-hint">{s.target}</code>}
                    <span className="st-hint">
                      {s.reach === "direct" ? "The swarm can list its tools itself." : s.reach === "harness" ? "Its sign-in is held by the harness: its tools are listed through the harness." : "Its tools are listed directly if the server allows it, otherwise through the harness."}
                      {used.length > 0 && ` Already used by ${used.join(", ")}.`}
                      {!s.attachable && s.note ? ` ${s.note}` : ""}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {found.ok && found.servers.length === 0 && <p className="faint">{info?.displayName ?? "The harness"} has no MCP server in its configuration.</p>}
          {!found.ok && <div className="banner banner-warn">{found.error}</div>}
          {found.note && <p className="st-hint">{found.note}</p>}
          {found.ok && (
            <p className="st-hint">
              Read from {found.sources.length ? found.sources.join(", ") : "the harness's configuration"} — no model involved.
              {!found.verified && " This harness's configuration is read as its documentation describes it; it was not checked against an installed CLI."}{" "}
              {info?.discover && !found.probed && (
                <button type="button" className="btn btn-ghost btn-sm" title="Runs the harness's own listing subcommand. It connects to every server the harness has to report its state, which can take a while." onClick={() => load(harness, true)}>
                  Check Connection State
                </button>
              )}
            </p>
          )}
          <h4 className="st-sub-title">{found.ok ? "Not in the list?" : "Server name"}</h4>
          <div className="st-grid st-grid-3">
            <Field label="Server name" hint="Exactly as the harness knows it.">
              <Text mono value={typed} onChange={setTyped} placeholder="my-server" />
            </Field>
            <div className="st-field">
              <span className="st-label">&nbsp;</span>
              <button type="button" className="btn" disabled={!typed.trim() || !harness} onClick={() => pick(typed)}>
                Use This Name
              </button>
            </div>
          </div>
        </>
      )}
    </Dialog>
  );
}

/** On the card of a harness-provided connector: where it comes from, the tools as last listed with their age, and what is missing. */
export function ListedTools({ c, harness, busy, onRefresh }: { c: ConnectorInfo; harness?: ConnectorHarness; busy: boolean; onRefresh: () => void }) {
  const listed = c.listed;
  const how = listed?.via === "harness" ? "through the harness" : listed?.via === "manual" ? "typed in by hand" : "directly, by the swarm";
  return (
    <>
      <div>
        <span className="st-k">Provided by</span> {harness?.displayName ?? c.harness} — server <code>{c.server}</code> <span className="faint">(no address or secret is kept here)</span>
      </div>
      <div>
        <span className="st-k">Tools</span>{" "}
        {listed ? (
          <>
            {listed.tools.length} listed {ageOf(listed.at)} ({how}){" "}
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} title="List the server's tools again" onClick={onRefresh}>
              Refresh
            </button>
            <details className="st-tools">
              <summary>Show the listed tools</summary>
              <p className="st-hint">{listed.tools.map((t) => <code key={t}>{t} </code>)}</p>
            </details>
          </>
        ) : (
          <span className="vchip vchip-warn" title="A connector the harness provides counts once its tools have been listed. Use Test.">
            not listed yet — use Test
          </span>
        )}
      </div>
      <ProvidedCapabilities c={c} />
      {c.readiness && !c.readiness.ready && listed && (
        <div className="banner banner-warn">
          {c.readiness.problems.map((p) => (
            <div key={p}>{p}</div>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * What a harness-provided connector provides now — the capabilities whose mapped tools are all among the listed ones
 * — and, apart from that, what it maps but does not provide (yet).
 */
function ProvidedCapabilities({ c }: { c: ConnectorInfo }) {
  const mapped = Object.keys(c.capabilities);
  const provides = c.readiness ? c.readiness.provides : c.listed ? mapped : [];
  const waiting = mapped.filter((cap) => !provides.includes(cap));
  return (
    <>
      <div>
        <span className="st-k">Provides</span>{" "}
        {provides.length ? (
          provides.map((cap) => <code key={cap}>{cap} </code>)
        ) : (
          <span className="faint">{!mapped.length ? "no capability mapped" : c.listed ? "nothing — no mapped capability fits the listed tools" : "nothing yet — its tools have not been listed"}</span>
        )}
      </div>
      {waiting.length > 0 && (
        <div>
          <span className="st-k" title="In the capability map, but not provided: a capability counts once every tool it is mapped to is among the listed ones.">
            Maps
          </span>{" "}
          {waiting.map((cap) => (
            <code key={cap}>{cap} </code>
          ))}
          <span className="faint">({c.listed ? "not provided: a mapped tool is not on the server" : "not provided until the tools are listed"})</span>
        </div>
      )}
    </>
  );
}

/**
 * What a test of a harness-provided connector answers when the swarm cannot
 * reach the server itself: why, and the two ways on — listing through the
 * harness (with what it costs; started only by this button) or typing the
 * tool names in.
 */
export function HarnessHeld({ result, busy, onListThroughHarness, onManual }: { result: TestResult; busy: boolean; onListThroughHarness: () => void; onManual: (tools: string[]) => void }) {
  const [manual, setManual] = useState<string | null>(null);
  const through = result.throughHarness;
  return (
    <div className="banner banner-warn st-test" role="status">
      <div>
        <strong>The swarm cannot list this server's tools itself.</strong> {result.error}
      </div>
      {through ? (
        <div>
          <p className="st-hint">
            <strong>What listing through the harness costs:</strong> {through.costNote}
            {!through.verified && " This path was written from the harness's documented output and has not been confirmed against it."}
          </p>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={onListThroughHarness}>
            {busy ? "Listing…" : "List Through The Harness"}
          </button>{" "}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setManual(manual === null ? "" : null)}>
            Enter Tool Names By Hand
          </button>
        </div>
      ) : (
        <div>
          <p className="st-hint">This harness cannot list a server's tools itself. Enter the tool names as the server lists them.</p>
          {manual === null && (
            <button type="button" className="btn btn-sm" onClick={() => setManual("")}>
              Enter Tool Names By Hand
            </button>
          )}
        </div>
      )}
      {manual !== null && (
        <div>
          <textarea className="textarea st-mono" rows={4} placeholder="one tool name per line, or comma-separated" value={manual} spellCheck={false} onChange={(e) => setManual(e.target.value)} />
          <button type="button" className="btn btn-sm" disabled={!toList(manual).length || busy} onClick={() => onManual(toList(manual))}>
            Use These Names
          </button>
        </div>
      )}
    </div>
  );
}
