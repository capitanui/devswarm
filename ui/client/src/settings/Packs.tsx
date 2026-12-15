import { useCallback, useEffect, useState } from "react";
import { RestartButton } from "./Restart";
import { SettingsError, cancelPackPreview, getPacks, installPack, previewPack, removeInstalledPack, type InstalledPack, type PackContents, type PackInstallResult, type PackPreview } from "./api";
import { Dialog, Field, Group, Notices, Text, type Toast } from "./bits";

/**
 * Settings → Modules → Install pack: the packs under packs/ of this
 * checkout — every folder there with a pack.ts, found by itself: the demo
 * pack that ships with the swarm and whatever was installed on this machine
 * — a form that installs one from a source the person types (a git URL or a
 * folder on this machine), and a button that removes one.
 *
 * Installing takes two steps: the source is fetched into a temporary
 * directory and what it brings is shown, then the person confirms. There is
 * no list of packs to choose from and nothing updates by itself.
 */

/** What a pack brings, in one short line: its modules and its agents. Shown for every pack that is found, before it is enabled. */
export function packBrings(p: { modules: string[]; moduleTitles?: string[]; agents?: string[] }): string {
  const modules = p.modules.map((id, i) => (p.moduleTitles?.[i] && p.moduleTitles[i] !== id ? `${p.moduleTitles[i]} (${id})` : id));
  const agents = p.agents ?? [];
  const parts = [modules.length ? `${modules.length === 1 ? "the module" : "the modules"} ${modules.join(", ")}` : "", agents.length ? `${agents.length === 1 ? "the agent" : "the agents"} ${agents.join(", ")}` : ""].filter(Boolean);
  return parts.length ? `Brings ${parts.join("; ")}.` : "Brings no module and no agent of its own.";
}

/** What a pack brings, as a list of facts. */
function Brings({ contents }: { contents: PackContents }) {
  const row = (label: string, items: string[]) =>
    items.length > 0 && (
      <>
        <dt>{label}</dt>
        <dd>{items.join(", ")}</dd>
      </>
    );
  const { code } = contents;
  return (
    <dl className="st-facts st-pack-facts">
      {contents.description && (
        <>
          <dt>About</dt>
          <dd>{contents.description}</dd>
        </>
      )}
      <dt>Modules</dt>
      <dd>
        {contents.modules.length === 0
          ? "none"
          : contents.modules.map((m) => (
              <div key={m.id}>
                <strong>{m.title}</strong> <code>{m.id}</code>
                {[m.server ? "server routes" : "", m.tabs.length ? `tab: ${m.tabs.join(", ")}` : "", m.sections.length ? `section in: ${m.sections.map((s) => s.split("/")[0]).join(", ")}` : "", m.process ? "a process of its own" : ""].filter(Boolean).map((x) => (
                  <span className="pill pill-label st-pill" key={x}>
                    {x}
                  </span>
                ))}
                {m.description && <div className="st-hint">{m.description}</div>}
              </div>
            ))}
      </dd>
      {row("Agents", contents.agents)}
      {row("Commands", contents.commands)}
      {row("Connector presets", contents.connectorPresets)}
      {row("Adds to the prompts of", contents.fragments.map((f) => `${f.agent} (${f.sections.join(", ")})`))}
      {row("More capabilities for", contents.agentExtras)}
      {row("Test environments", contents.environmentProviders)}
      <dt>Code</dt>
      <dd>
        {code.engine} engine, {code.server} server, {code.client} client, {code.tests} test file{code.tests === 1 ? "" : "s"}
      </dd>
    </dl>
  );
}

export function PacksGroup({ onToast, loaded, onChanged }: { onToast: Toast; /** The packs this running server has loaded (it reads them when it starts). */ loaded: string[]; onChanged?: () => void }) {
  const [packs, setPacks] = useState<InstalledPack[] | null>(null);
  const [trust, setTrust] = useState("A pack is code that runs inside the swarm server with your credentials. Install it only from a source you trust.");
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState<"" | "preview" | "install" | "remove">("");
  const [error, setError] = useState<SettingsError | null>(null);
  const [preview, setPreview] = useState<PackPreview | null>(null);
  const [done, setDone] = useState<PackInstallResult | null>(null);
  const [removing, setRemoving] = useState<InstalledPack | null>(null);
  const [removed, setRemoved] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const r = await getPacks();
      setPacks(r.packs);
      setTrust(r.trust);
    } catch (e) {
      setError(e as SettingsError);
    }
  }, []);
  useEffect(() => void refresh(), [refresh]);

  const look = async () => {
    setBusy("preview");
    setError(null);
    setDone(null);
    setRemoved(null);
    try {
      setPreview(await previewPack(source.trim()));
    } catch (e) {
      setError(e as SettingsError);
    } finally {
      setBusy("");
    }
  };
  const cancel = () => {
    if (preview) void cancelPackPreview(preview.id).catch(() => undefined);
    setPreview(null);
  };
  const confirm = async () => {
    if (!preview) return;
    setBusy("install");
    try {
      const res = await installPack(preview.id);
      setDone(res);
      setSource("");
      onToast(`Pack ${res.name} installed — restart the swarm to load it`, "ok");
      onChanged?.();
    } catch (e) {
      setError(e as SettingsError);
    } finally {
      setPreview(null);
      setBusy("");
      void refresh();
    }
  };
  const remove = async () => {
    if (!removing) return;
    setBusy("remove");
    setError(null);
    try {
      const res = await removeInstalledPack(removing.name);
      setRemoved(`${res.name} was removed. ${res.restart}`);
      setDone(null);
      onToast(`Pack ${res.name} removed`, "ok");
      onChanged?.();
    } catch (e) {
      setError(e as SettingsError);
    } finally {
      setRemoving(null);
      setBusy("");
      void refresh();
    }
  };

  return (
    <Group title="Install pack" hint="The packs folder of this checkout: every pack in it is found by itself, and listed here with where it came from. A further pack is installed from a source you type: a git repository (it is cloned, and you update it with git) or a folder on this machine (it is copied). There is no list to pick from, and nothing is updated by itself.">
      <div className="banner banner-warn st-notice" role="note">
        <strong>{trust}</strong>
      </div>
      {packs && packs.length > 0 && (
        <ul className="st-list st-pack-list">
          {packs.map((p) => {
            const isLoaded = loaded.includes(p.name);
            return (
              <li key={p.name} className="st-pack">
                <div className="st-pack-head">
                  <strong>{p.name}</strong>
                  {p.linked ? <span className="vchip vchip-warn st-pill">a symbolic link — not loaded</span> : !isLoaded ? <span className="vchip vchip-warn st-pill">restart the swarm to load it</span> : <span className="pill pill-label st-pill">{p.enabled ? "enabled" : "available, not enabled"}</span>}
                  <span className="pill pill-label st-pill">{p.origin}</span>
                  {p.git && <span className="pill pill-label st-pill">a git clone</span>}
                  <button type="button" className="btn btn-ghost btn-sm st-pack-remove" disabled={busy !== "" || p.enabled} title={p.enabled ? "Disable it under Packs and save first" : p.shipped ? `Delete packs/${p.name} — it ships with the swarm, so git will show it as deleted` : `Delete packs/${p.name}`} onClick={() => setRemoving(p)}>
                    Remove
                  </button>
                </div>
                <div className="st-hint">
                  {p.description || "No description."} {packBrings({ modules: p.modules, moduleTitles: p.contents.modules.map((m) => m.title), agents: p.agents })} {p.enabled && "It is enabled: take it out of Packs and save before removing it."}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {packs && packs.length === 0 && <p className="faint">The packs folder of this checkout holds no pack.</p>}
      <form
        className="st-pack-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (source.trim() && busy === "") void look();
        }}
      >
        <Field label="Git URL or local folder" hint="For instance https://git.example.com/team/our-pack.git, git@git.example.com:team/our-pack.git, or /path/to/our-pack. The next step shows what it brings; nothing is installed until you confirm." wide>
          <Text value={source} onChange={setSource} placeholder="https://… or /path/to/pack" mono disabled={busy !== ""} />
        </Field>
        <div className="st-row">
          <button type="submit" className="btn" disabled={!source.trim() || busy !== ""}>
            {busy === "preview" ? "Fetching…" : "Look At This Pack…"}
          </button>
        </div>
      </form>
      {error && <Notices message={error.message} errors={error.errors} />}
      {removed && (
        <div className="banner banner-warn st-notice" role="status">
          {removed}
          <div className="st-restart-row">
            <RestartButton label="Restart Now" />
          </div>
        </div>
      )}
      {done && (
        <div className="banner banner-warn st-notice" role="status">
          <strong>
            {done.name} is installed in <code>{done.path}</code>. It is not enabled, and it is not loaded yet.
          </strong>
          {done.typecheck.ok && (
            <div className="st-restart-row">
              <RestartButton label="Restart Now" />
            </div>
          )}
          <ul className="st-list">
            {done.next.map((n) => (
              <li key={n}>{n}</li>
            ))}
            {done.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
            {!done.typecheck.ok && (
              <li>
                It does not compile against this version of the swarm ({done.typecheck.problems.length} problem{done.typecheck.problems.length === 1 ? "" : "s"} in the pack{done.typecheck.elsewhere ? `, ${done.typecheck.elsewhere} elsewhere` : ""}) — the swarm will not build or start with it. Remove it, or fix it:
                <ul className="st-list st-paths">
                  {done.typecheck.problems.slice(0, 12).map((p) => (
                    <li key={p}>
                      <code>{p}</code>
                    </li>
                  ))}
                </ul>
              </li>
            )}
            {done.typecheck.ok && <li>It compiles against this version of the swarm ({done.typecheck.projects.join(", ")}).</li>}
          </ul>
        </div>
      )}
      {preview && (
        <Dialog
          title={preview.canInstall ? `Install The Pack “${preview.name}”?` : "This Source Cannot Be Installed"}
          wide
          onClose={cancel}
          actions={
            <>
              <button type="button" className="btn btn-ghost" onClick={cancel}>
                {preview.canInstall ? "Cancel" : "Close"}
              </button>
              {preview.canInstall && (
                <button type="button" className="btn btn-primary" disabled={busy !== ""} onClick={() => void confirm()}>
                  {busy === "install" ? "Installing…" : "Install"}
                </button>
              )}
            </>
          }
        >
          <p className="modal-sub">
            {preview.kind === "git" ? "Cloned from" : "Copied from"} <code>{preview.source}</code>
            {preview.name && (
              <>
                {" "}
                → <code>packs/{preview.name}</code>
              </>
            )}
          </p>
          {preview.problems.length > 0 && <Notices message="It cannot be installed:" errors={preview.problems.map((p) => ({ path: "", message: p }))} />}
          {preview.canInstall && (
            <div className="banner banner-warn st-notice" role="alert">
              <strong>{preview.trust}</strong> Installing switches nothing on: you enable the pack and its modules afterwards. Its declaration file is loaded by the swarm as soon as it is installed.
            </div>
          )}
          <Brings contents={preview.contents} />
          {preview.notes.length > 0 && <Notices warnings={preview.notes} />}
        </Dialog>
      )}
      {removing && (
        <Dialog
          title={`Remove The Pack “${removing.name}”?`}
          onClose={() => setRemoving(null)}
          actions={
            <>
              <button type="button" className="btn btn-ghost" onClick={() => setRemoving(null)}>
                Cancel
              </button>
              <button type="button" className="btn btn-danger-solid" disabled={busy !== ""} onClick={() => void remove()}>
                {busy === "remove" ? "Removing…" : "Remove"}
              </button>
            </>
          }
        >
          <p className="modal-sub">
            This deletes <code>packs/{removing.name}</code> from this checkout{removing.git ? ", with the git history of the clone" : ""}. The settings its modules had stay in the config. What it brought is loaded until the swarm is restarted.
            {removing.shipped && " This pack ships with the swarm: git will show its files as deleted, and a pack that is not enabled does nothing anyway."}
          </p>
        </Dialog>
      )}
    </Group>
  );
}
