import { useEffect, useState } from "react";
import { createTask, fetchRepos, type NewTask, type RepoInfo } from "../api";
import { TASK_KIND_LABELS, type TaskKind } from "../types";

interface Props {
  /** `agentName`: the agent that started on the task, when one did. */
  onCreated: (key: string, analyzing: boolean, agentName?: string) => void;
  onCancel: () => void;
}

const KIND_HINT: Record<TaskKind, string> = {
  regression: "an earlier fix stopped working; the analyst confirms it first",
  bug: "something is broken",
  task: "work to do",
  improvement: "make something better",
};

const DESCRIPTION_PLACEHOLDER: Record<TaskKind, string> = {
  regression:
    "What broke again, and since when?\nE.g. the order list is slow again since last Tuesday's deploy (p95 38 s, same as before the fix). Query count per page looks like before the fix PR.",
  bug: "What happens, how to reproduce it, and what should happen instead.",
  task: "What needs doing, and why.",
  improvement: "What to improve, and how you'd know it worked.",
};

/** Create a task that isn't on the tracker yet; it runs the full lifecycle, starting with analysis. */
export function NewTaskDialog({ onCreated, onCancel }: Props) {
  const [kind, setKind] = useState<TaskKind>("regression");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [related, setRelated] = useState("");
  const [repos, setRepos] = useState<string[]>([]);
  const [startNow, setStartNow] = useState(true);
  const [known, setKnown] = useState<RepoInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchRepos().then(setKnown).catch(() => setKnown([]));
  }, []);
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onCancel]);

  const relatedList = related
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const needsRelated = kind === "regression" && relatedList.length === 0;
  const valid = title.trim().length >= 3 && description.trim().length >= 10;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    const task: NewTask = {
      title: title.trim(),
      description: description.trim(),
      taskKind: kind,
      related: relatedList.length ? relatedList : undefined,
      repos: repos.length ? repos : undefined,
      startNow,
    };
    try {
      const r = await createTask(task);
      onCreated(r.key, r.analyzing, r.agentName);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onCancel}>
      <form className="modal newtask" role="dialog" aria-modal="true" aria-labelledby="newtask-title" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h3 className="modal-title" id="newtask-title">
          New Task
        </h3>
        <p className="modal-sub">
          For work that isn't on the tracker yet. It goes through the full lifecycle, starting with analysis. Create its tracker issue
          once the analysis confirms it.
        </p>

        <div className="close-options newtask-kinds" role="radiogroup" aria-label="Type">
          {(Object.keys(TASK_KIND_LABELS) as TaskKind[]).map((k) => (
            <label key={k} className={`close-opt${kind === k ? " is-on" : ""}`}>
              <input type="radio" name="taskKind" id={`newtask-kind-${k}`} checked={kind === k} onChange={() => setKind(k)} />
              <span>
                <strong>{TASK_KIND_LABELS[k]}</strong>
                <span className="faint"> — {KIND_HINT[k]}</span>
              </span>
            </label>
          ))}
        </div>

        <label className="newtask-field" htmlFor="newtask-title-input">
          <span>Title</span>
          <input
            id="newtask-title-input"
            className="input"
            value={title}
            maxLength={200}
            autoFocus
            placeholder={kind === "regression" ? "The list page is slow again after the last fix" : "Short summary"}
            onChange={(e) => setTitle(e.target.value)}
          />
          {branchSlug(title) && (
            <span className="faint newtask-branch">
              Branch: <code>{branchSlug(title)}</code>
            </span>
          )}
        </label>

        <label className="newtask-field" htmlFor="newtask-desc">
          <span>What Happened</span>
          <textarea
            id="newtask-desc"
            className="textarea"
            rows={6}
            value={description}
            maxLength={20000}
            placeholder={DESCRIPTION_PLACEHOLDER[kind]}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>

        <label className="newtask-field" htmlFor="newtask-related">
          <span>{kind === "regression" ? "The Fix That Regressed" : "Related"}</span>
          <input
            id="newtask-related"
            className="input"
            value={related}
            placeholder="Issue keys, pull request URLs, commits — comma separated"
            onChange={(e) => setRelated(e.target.value)}
          />
          {needsRelated && <span className="faint small">Name the original fix (issue key or PR) so the analyst can check what changed since.</span>}
        </label>

        {known.length > 0 && (
          <fieldset className="newtask-field newtask-repos">
            <legend>Repos (optional hint)</legend>
            {known.map((r) => (
              <label key={r.name} className="newtask-repo">
                <input
                  type="checkbox"
                  id={`newtask-repo-${r.name}`}
                  checked={repos.includes(r.name)}
                  onChange={() => setRepos((cur) => (cur.includes(r.name) ? cur.filter((x) => x !== r.name) : [...cur, r.name]))}
                />
                <span className="mono">{r.name}</span>
              </label>
            ))}
          </fieldset>
        )}

        <label className="newtask-check" htmlFor="newtask-start">
          <input id="newtask-start" type="checkbox" checked={startNow} onChange={(e) => setStartNow(e.target.checked)} />
          <span>Start the analysis now (otherwise it waits in Backlog)</span>
        </label>

        {error && <p className="close-warn">{error}</p>}

        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={!valid || busy}>
            {busy ? "Creating…" : startNow ? "Create and Analyze" : "Create Task"}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Mirror of engine/state.ts branchSlug — the branch the implementer will create (the server adds -2 on a clash). */
function branchSlug(title: string, max = 60): string | undefined {
  const ascii = title
    .replace(/[æÆ]/g, "ae")
    .replace(/[øØ]/g, "o")
    .replace(/[åÅ]/g, "a")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!ascii) return undefined;
  if (ascii.length <= max) return ascii;
  const cut = ascii.slice(0, max);
  const i = cut.lastIndexOf("-");
  return (i >= max / 2 ? cut.slice(0, i) : cut).replace(/-+$/, "");
}
