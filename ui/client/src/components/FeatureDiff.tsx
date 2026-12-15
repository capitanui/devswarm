import { useState } from "react";
import { fetchDiff } from "../api";
import type { FeatureDiff as FeatureDiffData, RepoDiff } from "../types";

/** Split a raw unified diff into per-file blocks keyed by their path. */
export function splitFiles(diff: string): { path: string; body: string }[] {
  const out: { path: string; body: string }[] = [];
  const parts = diff.split(/^diff --git /m).filter((p) => p.trim());
  for (const part of parts) {
    const firstLine = part.slice(0, part.indexOf("\n"));
    // "a/path b/path" -> take the b/ path
    const m = firstLine.match(/ b\/(\S+)/) ?? firstLine.match(/a\/(\S+)/);
    out.push({ path: m ? m[1] : firstLine.trim(), body: "diff --git " + part });
  }
  return out;
}

/** A coloured line of a unified diff. */
function DiffLine({ line }: { line: string }) {
  let cls = "dl";
  if (line.startsWith("+") && !line.startsWith("+++")) cls = "dl dl-add";
  else if (line.startsWith("-") && !line.startsWith("---")) cls = "dl dl-del";
  else if (line.startsWith("@@")) cls = "dl dl-hunk";
  else if (line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("+++") || line.startsWith("---"))
    cls = "dl dl-meta";
  return <div className={cls}>{line || " "}</div>;
}

/** Added / removed line counts of one file's diff block. */
function countLines(lines: string[]): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const l of lines) {
    if (l.startsWith("+") && !l.startsWith("+++")) add++;
    else if (l.startsWith("-") && !l.startsWith("---")) del++;
  }
  return { add, del };
}

function FileBlock({ path, body, tags, forceOpen }: { path: string; body: string; tags?: string[]; forceOpen?: boolean | null }) {
  const [open, setOpen] = useState(false);
  const [lastForce, setLastForce] = useState<boolean | null | undefined>(forceOpen);
  if (forceOpen !== lastForce) {
    // "Expand all / Collapse all" from the parent overrides the local toggle once.
    setLastForce(forceOpen);
    if (forceOpen !== null && forceOpen !== undefined) setOpen(forceOpen);
  }
  const lines = body.split("\n");
  const { add, del } = countLines(lines);
  const isNew = /^new file mode/m.test(body);
  const isGone = /^deleted file mode/m.test(body);
  return (
    <div className="diff-file">
      <button className="diff-file-head" onClick={() => setOpen((o) => !o)}>
        <span className="diff-caret">{open ? "▾" : "▸"}</span>
        <code>{path}</code>
        {isNew && <span className="diff-flag diff-flag-new">New File</span>}
        {isGone && <span className="diff-flag diff-flag-del">Deleted</span>}
        {tags?.map((t) => (
          <span key={t} className="diff-tag">
            {t}
          </span>
        ))}
        <span className="diff-counts">
          {add > 0 && <span className="diff-n-add">+{add}</span>}
          {del > 0 && <span className="diff-n-del">−{del}</span>}
        </span>
      </button>
      {open && (
        <div className="diff-body">
          {lines.map((l, i) => <DiffLine key={i} line={l} />)}
        </div>
      )}
    </div>
  );
}

/**
 * Coloured, per-file view of a unified diff (green added, red removed, blue hunks),
 * the same look as the board's "Changes (Diff)". `fileTags` labels files by path.
 */
export function DiffFiles({ diff, fileTags }: { diff: string; fileTags?: Record<string, string[]> }) {
  const files = splitFiles(diff);
  const [force, setForce] = useState<boolean | null>(null);
  if (files.length === 0) return <p className="empty">No changes.</p>;
  const tagsFor = (path: string) => fileTags?.[path] ?? Object.entries(fileTags ?? {}).find(([k]) => path.endsWith(k) || k.endsWith(path))?.[1];
  return (
    <div className="diff-files">
      {files.length > 1 && (
        <div className="diff-files-bar">
          <span className="faint small">
            {files.length} files
          </span>
          <button className="btn btn-ghost btn-sm" onClick={() => setForce((f) => (f === true ? false : true))}>
            {force === true ? "Collapse All" : "Expand All"}
          </button>
        </div>
      )}
      {files.map((f) => (
        <FileBlock key={f.path} path={f.path} body={f.body} tags={tagsFor(f.path)} forceOpen={files.length === 1 ? true : force} />
      ))}
    </div>
  );
}

function RepoDiffView({ rd }: { rd: RepoDiff }) {
  const files = rd.diff ? splitFiles(rd.diff) : [];
  return (
    <div className="repo-diff">
      <div className="repo-diff-head">
        <strong>{rd.repo}</strong>
        {rd.branch && <code className="work-branch">{rd.branch}</code>}
        {rd.base && <span className="muted-sm">vs {rd.base}</span>}
        {rd.prUrl && (
          <a className="link" href={rd.prUrl} target="_blank" rel="noreferrer">PR ↗</a>
        )}
      </div>
      {rd.error ? (
        <p className="empty">{rd.error}</p>
      ) : files.length === 0 ? (
        <p className="empty">No changes.</p>
      ) : (
        <>
          {rd.stat && <pre className="diff-stat">{rd.stat}</pre>}
          <DiffFiles diff={rd.diff ?? ""} />
          {rd.truncated && <p className="empty">Diff truncated — open the branch locally for the full diff.</p>}
        </>
      )}
    </div>
  );
}

/** Collapsible "Changes" section; fetches the diff lazily on first expand. */
export function FeatureDiff({ featureKey }: { featureKey: string }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<FeatureDiffData | null>(null);
  const [loading, setLoading] = useState(false);

  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (next && !data && !loading) {
      setLoading(true);
      try {
        setData(await fetchDiff(featureKey));
      } catch {
        setData({ error: "failed to load diff", repos: [] });
      } finally {
        setLoading(false);
      }
    }
  };

  return (
    <section className={`drawer-section${open ? " is-open" : ""}`}>
      <button className="section-head" onClick={toggle} aria-expanded={open}>
        <span className="section-caret">{open ? "▾" : "▸"}</span>
        <span className="section-title-text">Changes (Diff)</span>
      </button>
      {open && (
        <div className="section-body diff-wrap">
          {loading && <p className="empty">Loading diff…</p>}
          {data?.error && <p className="empty">{data.error}</p>}
          {data && !data.error && data.repos.length === 0 && (
            <p className="empty">No repos/branches recorded for this feature yet.</p>
          )}
          {data?.repos.map((rd) => <RepoDiffView key={rd.repo} rd={rd} />)}
        </div>
      )}
    </section>
  );
}
