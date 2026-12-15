/**
 * What the Connectors and Harnesses sections show before their lists: every
 * connector's state and the capabilities that are covered, and every
 * harness's capability flags with how each was established. Draws what
 * coverage.ts worked out.
 */
import { StateMark, type MarkName, type Tone } from "../work/marks";
import { capabilityCoverage, connectorStatus, harnessCapabilityRows, providedCapabilities, type ConnectorState, type CoverageState } from "./coverage";
import type { ConnectorList, ConnectorsMeta, HarnessInfo, TestResult } from "./api";

const CONNECTOR_MARK: Record<ConnectorState, [MarkName, Tone]> = {
  ready: ["ok", "ok"],
  disabled: ["stop", "neutral"],
  missing: ["error", "error"],
  unconfirmed: ["warn", "warn"],
  failing: ["error", "error"],
  testing: ["waiting", "info"],
};
const COVERAGE_MARK: Record<CoverageState, [MarkName, Tone, string]> = {
  covered: ["ok", "ok", "Covered"],
  disabled: ["warn", "warn", "Only by a disabled connector"],
  none: ["stop", "neutral", "No connector"],
};

export function ConnectorOverview({ list, meta, results }: { list: ConnectorList; meta: ConnectorsMeta | null; results?: Record<string, TestResult | "running"> }) {
  const coverage = capabilityCoverage(list, meta);
  return (
    <div className="st-overview">
      <section className="st-ov" aria-label="Connectors at a glance">
        <h3 className="st-ov-title">Status</h3>
        {list.connectors.length === 0 ? (
          <p className="st-hint">No connector yet.</p>
        ) : (
          <table className="st-table">
            <thead>
              <tr>
                <th scope="col">Connector</th>
                <th scope="col">State</th>
                <th scope="col">Provides</th>
                <th scope="col">Used by</th>
              </tr>
            </thead>
            <tbody>
              {list.connectors.map((c) => {
                const st = connectorStatus(c, results?.[c.id]);
                const [icon, tone] = CONNECTOR_MARK[st.state];
                const users = (meta?.usedBy[c.id] ?? []).filter((u) => u.active).length;
                const mapped = Object.keys(c.capabilities).length;
                const provided = providedCapabilities(c).length;
                return (
                  <tr key={c.id}>
                    <th scope="row">
                      {c.id} <span className="st-dim">{c.kind}</span>
                    </th>
                    <td title={st.detail}>
                      <StateMark icon={icon} tone={tone} label={st.label} />
                      {st.state !== "ready" && st.state !== "disabled" && <span className="st-ov-detail">{st.detail}</span>}
                    </td>
                    <td>
                      {provided === mapped ? mapped : `${provided} of ${mapped}`} {mapped === 1 ? "capability" : "capabilities"}
                    </td>
                    <td>
                      {users} {users === 1 ? "agent" : "agents"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
      <section className="st-ov" aria-label="Capability coverage">
        <h3 className="st-ov-title">
          Capability coverage{" "}
          <span className="st-dim">
            {coverage.covered} of {coverage.total} covered
          </span>
        </h3>
        {coverage.gaps.length > 0 && (
          <p className="banner banner-warn st-notice" role="status">
            Agents rely on {coverage.gaps.length === 1 ? "a capability" : "capabilities"} no enabled connector provides: {coverage.gaps.join(", ")}.
          </p>
        )}
        <table className="st-table">
          <thead>
            <tr>
              <th scope="col">Capability</th>
              <th scope="col">Coverage</th>
              <th scope="col">Connectors</th>
              <th scope="col">Agents</th>
            </tr>
          </thead>
          <tbody>
            {coverage.rows.map((r) => {
              const [icon, tone, label] = COVERAGE_MARK[r.state];
              return (
                <tr key={r.capability}>
                  <th scope="row" title={r.description}>
                    <code>{r.capability}</code>
                    {r.write && <span className="st-dim"> writes</span>}
                  </th>
                  <td>
                    <StateMark icon={icon} tone={tone} label={label} />
                  </td>
                  <td>{[...r.providers, ...r.disabledProviders.map((d) => `${d} (disabled)`), ...r.waitingProviders.map((d) => `${d} (not provided yet)`)].join(", ") || "—"}</td>
                  <td>{r.agents.join(", ") || "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </div>
  );
}

/** Every capability flag of every harness, with how it was established. */
export function HarnessCapabilityTable({ harnesses, labels }: { harnesses: HarnessInfo[]; labels: Record<string, string> }) {
  const rows = harnessCapabilityRows(harnesses, labels);
  return (
    <table className="st-table st-caps">
      <caption className="sr-only">What each harness can do, and how that is known</caption>
      <thead>
        <tr>
          <th scope="col">Capability</th>
          {harnesses.map((h) => (
            <th scope="col" key={h.id}>
              {h.displayName}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.capability}>
            <th scope="row" title={r.capability}>
              {r.label}
            </th>
            {r.cells.map((c) => (
              <td key={c.harness}>
                <StateMark icon={c.has ? "ok" : "stop"} tone={c.has ? "ok" : "neutral"} label={c.has ? "Yes" : "No"} />
                <span className="st-ov-detail">{c.evidence}</span>
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
