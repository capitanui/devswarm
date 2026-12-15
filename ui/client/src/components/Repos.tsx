import { useCodeHost, useCodeHostLabel } from "../appConfig";
import { useCallback, useEffect, useState } from "react";
import { addRepo, fetchRepos, removeRepo, type NewRepo, type RepoInfo } from "../api";
import { StageBadge } from "./StageBadge";

interface Props {
  onOpen: (key: string) => void;
  onToast: (text: string, kind: "ok" | "err") => void;
}

const EMPTY: NewRepo = { path: "", name: "", githubRepo: "", description: "" };

/** Local checkout health, as one pill. */
function Health({ r }: { r: RepoInfo }) {
  const hostLabel = useCodeHostLabel();
  if (!r.path) return <span className="pill pill-label" title={`No local path: agents work through ${hostLabel} only`}>{hostLabel} Only</span>;
  if (!r.pathExists) return <span className="pill pill-attn" title={`Nothing at ${r.path}`}>Path Missing</span>;
  if (!r.isGit) return <span className="pill pill-attn">Not A Git Checkout</span>;
  return <span className="pill pill-pr">Local Checkout OK</span>;
}

/**
 * The repo registry: every repo the swarm may work in (config.repos), with
 * local checkout health and the features touching each. Add/remove edits
 * .swarm/config.json; agents pick changes up on their next run.
 */
export function Repos({ onOpen, onToast }: Props) {
  const host = useCodeHost();
  const hostLabel = useCodeHostLabel();
  const [repos, setRepos] = useState<RepoInfo[] | null>(null);
  const [form, setForm] = useState<NewRepo>(EMPTY);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    fetchRepos()
      .then(setRepos)
      .catch((e) => onToast(`Couldn't load repos: ${(e as Error).message}`, "err"));
  }, [onToast]);
  useEffect(load, [load]);

  const submit = async () => {
    if (!form.path?.trim() && !form.githubRepo?.trim()) return;
    setBusy(true);
    try {
      await addRepo(form);
      onToast(`Added ${form.name?.trim() || form.path?.trim().split("/").filter(Boolean).pop() || form.githubRepo}`, "ok");
      setForm(EMPTY);
      load();
    } catch (e) {
      onToast(`Failed: ${(e as Error).message}`, "err");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (r: RepoInfo) => {
    const active = r.activeFeatures.map((f) => f.key);
    const msg = active.length
      ? `${r.name} is used by unfinished features: ${active.join(", ")}.\n\nRemove it anyway? Their worktrees and PRs are left alone, but agents won't find the repo in the registry.`
      : `Remove ${r.name} from the swarm? The local checkout is not touched.`;
    if (!window.confirm(msg)) return;
    setBusy(true);
    try {
      await removeRepo(r.name, active.length > 0);
      onToast(`Removed ${r.name}`, "ok");
      load();
    } catch (e) {
      onToast(`Failed: ${(e as Error).message}`, "err");
    } finally {
      setBusy(false);
    }
  };

  const set = (k: keyof NewRepo) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  return (
    <div className="pool-view">
      <div className="pool-fixed">
        <div className="view-head">
          <div className="view-head-info">
            <strong>Repositories</strong>
            <span className="faint">
              {repos ? `${repos.length} repo${repos.length === 1 ? "" : "s"} the swarm may work in` : "Loading…"}
            </span>
          </div>
          <div className="view-head-actions">
            <button className="btn btn-ghost" onClick={load}>
              Reload
            </button>
          </div>
        </div>
        <form
          className="pool-toolbar repo-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <input
            className="input repo-form-path"
            placeholder="Local path of the checkout, e.g. ~/work/shop-api"
            value={form.path}
            onChange={set("path")}
            aria-label="Local checkout path"
          />
          <input className="input repo-form-small" placeholder="Name (default: folder)" value={form.name} onChange={set("name")} aria-label="Repo name" />
          <input
            className="input repo-form-small"
            placeholder={`${hostLabel} owner/repo (default: origin)`}
            value={form.githubRepo}
            onChange={set("githubRepo")}
            aria-label={`${hostLabel} owner/repo`}
          />
          <input
            className="input repo-form-path"
            placeholder="Description, helps the analyst route work (optional)"
            value={form.description}
            onChange={set("description")}
            aria-label="Description"
          />
          <button className="btn btn-primary" type="submit" disabled={busy || (!form.path?.trim() && !form.githubRepo?.trim())}>
            Add Repo
          </button>
        </form>
      </div>

      <div className="pool-scroll">
        {repos && repos.length === 0 ? (
          <div className="empty-state">
            <h2>No Repos Yet</h2>
            <p>Add a local checkout above. Its name and {hostLabel} repository are read from the folder and its origin remote.</p>
          </div>
        ) : (
          <section className="pool-group">
            <div className="pool-rows">
              {(repos ?? []).map((r) => (
                <div key={r.name} className="pool-row repo-row">
                  <span className="card-key pool-key repo-name">{r.name}</span>
                  <div className="pool-main">
                    {r.description && <span className="pool-title">{r.description}</span>}
                    <div className="pool-meta">
                      <Health r={r} />
                      {r.githubRepo && (
                        <a className="pill pill-repo" href={host.repoUrl(r.githubRepo)} target="_blank" rel="noreferrer">
                          {r.githubRepo}
                        </a>
                      )}
                      {r.path && <span className="pill pill-label repo-path">{r.path}</span>}
                      {r.branch && (
                        <span className="pill pill-label" title={`Checked out branch (default: ${r.defaultBranch ?? "?"})`}>
                          ⎇ {r.branch}
                          {r.defaultBranch && r.branch !== r.defaultBranch ? ` (default ${r.defaultBranch})` : ""}
                        </span>
                      )}
                    </div>
                    {(r.activeFeatures.length > 0 || r.finishedFeatures > 0) && (
                      <div className="pool-meta">
                        {r.activeFeatures.map((f) => (
                          <button key={f.key} className="repo-feature" onClick={() => onOpen(f.key)} title={`Open ${f.key}`}>
                            {f.key} <StageBadge stage={f.stage} />
                          </button>
                        ))}
                        {r.finishedFeatures > 0 && <span className="idle">{r.finishedFeatures} finished</span>}
                      </div>
                    )}
                  </div>
                  <div className="pool-actions">
                    <button className="btn btn-ghost btn-danger btn-sm" disabled={busy} onClick={() => remove(r)}>
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
