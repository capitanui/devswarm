import { useMe } from "../appConfig";
import { isOpenLinkedPr, sortedLinkedPrs, type Feature, type LinkedPr } from "../types";

function ago(ts?: string): string {
  if (!ts) return "never";
  const m = Math.round((Date.now() - Date.parse(ts)) / 60000);
  if (Number.isNaN(m)) return ts;
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}
export { ago as prAgo };

/** Compact pill for the most relevant linked PR (+N for the rest). */
export function LinkedPrPill({ feature }: { feature: Feature }) {
  const me = useMe();
  const prs = sortedLinkedPrs(feature);
  if (prs.length === 0) return null;
  const p = prs[0];
  const mine = !!me && p.author === me;
  return (
    <>
      <a
        className={`pill lpr lpr-${p.state}`}
        href={p.url}
        target="_blank"
        rel="noreferrer"
        onClick={(e) => e.stopPropagation()}
        title={`${p.repo}#${p.number}: ${p.title}${p.matchedBy ? ` (matched by ${p.matchedBy})` : ""}`}
      >
        PR #{p.number} {p.state.charAt(0).toUpperCase() + p.state.slice(1)}
        {p.author ? ` · by ${mine ? "you" : p.author}` : ""}
      </a>
      {prs.length > 1 && (
        <span className="pill pill-label" title={prs.slice(1).map((x) => `${x.repo}#${x.number} (${x.state})`).join("\n")}>
          +{prs.length - 1}
        </span>
      )}
    </>
  );
}

/** Full list of linked PRs for the feature drawer. */
export function LinkedPrsList({ feature: f }: { feature: Feature }) {
  const me = useMe();
  const prs = sortedLinkedPrs(f);
  if (!f.linkedPrsCheckedAt && prs.length === 0) {
    return <p className="empty">Pull requests for this issue were not looked up yet.</p>;
  }
  return (
    <div className="lpr-list">
      {prs.length === 0 ? (
        <p className="empty">No PRs found for {f.key}.</p>
      ) : (
        prs.map((p: LinkedPr) => (
          <div key={p.url} className="lpr-item">
            <span className={`pill lpr lpr-${p.state}`}>{p.state}</span>
            <a className="link mono" href={p.url} target="_blank" rel="noreferrer">
              {p.repo}#{p.number} ↗
            </a>
            <span className="lpr-title">{p.title}</span>
            <span className="faint">
              {p.author ? `by ${me && p.author === me ? "you" : p.author}` : ""}
              {p.updatedAt ? ` · ${ago(p.updatedAt)}` : ""}
              {p.matchedBy ? ` · matched by ${p.matchedBy}` : ""}
            </span>
          </div>
        ))
      )}
      <p className="faint">
        checked {ago(f.linkedPrsCheckedAt)}
        {prs.some(isOpenLinkedPr) && !f.assignee && f.stage === "candidate" ? " · ⚠ work started but not assigned on the tracker" : ""}
      </p>
    </div>
  );
}
