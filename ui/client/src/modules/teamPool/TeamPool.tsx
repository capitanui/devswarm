import { trackerName } from "../../appConfig";
import { useMe } from "../../appConfig";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addPoolIssue, checkPoolPrs, fetchPoolStatus, jobToast, refreshPool, type PoolStatus } from "./poolApi";
import {
  STALE_DAYS,
  idleDays,
  isOpenLinkedPr,
  priorityRank,
  sortedLinkedPrs,
  workStartedUnassigned,
  type Feature,
  type Intent,
} from "../../types";
import { IssueLink, PriorityPill } from "../../components/TrackerMeta";
import { LinkedPrPill, prAgo } from "../../components/LinkedPrs";
import { MultiSelect, type MsOption } from "./MultiSelect";

interface Props {
  features: Feature[];
  busyKeys: Set<string>;
  onOpen: (key: string) => void;
  onIntent: (intent: Intent) => void;
  onRequestClose: (keys: string[]) => void;
  onToast: (text: string, kind: "ok" | "err") => void;
  /** Bumped by the parent after a bulk close to clear the selection. */
  selectionReset: number;
}

type SortBy = "priority" | "updated" | "idle";
type PrFilter = "any" | "has" | "open" | "none" | "unchecked";

interface Filters {
  query: string;
  sortBy: SortBy;
  olderThan: number; // days; 0 = any age
  showDismissed: boolean;
  projects: string[]; // "" = No project
  epics: string[]; // "" = No epic
  owner: string; // "any" | "unassigned" | "others" | "person:<name>"
  prs: PrFilter;
  workStarted: boolean;
}

const DEFAULT_FILTERS: Filters = {
  query: "",
  sortBy: "priority",
  olderThan: 0,
  showDismissed: false,
  projects: [],
  epics: [],
  owner: "any",
  prs: "any",
  workStarted: false,
};
const FILTERS_KEY = "swarm.poolFilters.v1";

function loadFilters(): Filters {
  try {
    const raw = JSON.parse(localStorage.getItem(FILTERS_KEY) ?? "null");
    if (raw && typeof raw === "object") return { ...DEFAULT_FILTERS, ...raw };
  } catch {
    /* storage unavailable */
  }
  return DEFAULT_FILTERS;
}

function saveFilters(f: Filters): void {
  try {
    localStorage.setItem(FILTERS_KEY, JSON.stringify(f));
  } catch {
    /* storage unavailable */
  }
}

/** Status categories in the order the pool shows their groups. */
const TYPE_ORDER = ["triage", "backlog", "unstarted", "started", "completed", "canceled"];

function groupOrder(type?: string): number {
  const i = TYPE_ORDER.indexOf(type ?? "");
  return i < 0 ? TYPE_ORDER.length : i;
}

function matches(f: Feature, q: string): boolean {
  if (!q) return true;
  const hay = [f.key, f.title, f.project, f.parentKey, f.team, f.assignee, f.trackerStatus, ...(f.labels ?? [])]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((tok) => hay.includes(tok));
}

function prMatch(f: Feature, p: PrFilter): boolean {
  const prs = f.linkedPrs ?? [];
  switch (p) {
    case "any":
      return true;
    case "has":
      return prs.length > 0;
    case "open":
      return prs.some(isOpenLinkedPr);
    case "none":
      return Boolean(f.linkedPrsCheckedAt) && prs.length === 0;
    case "unchecked":
      return !f.linkedPrsCheckedAt;
  }
}

function ownerMatch(f: Feature, owner: string): boolean {
  if (owner === "any") return true;
  if (owner === "unassigned") return !f.assignee;
  if (owner === "others") return Boolean(f.assignee);
  if (owner.startsWith("person:")) return f.assignee === owner.slice(7);
  return true;
}

/** Distinct values with counts, sorted by count desc. "" stands for "none". */
function countBy(items: Feature[], pick: (f: Feature) => string | undefined, noneLabel: string): MsOption[] {
  const m = new Map<string, number>();
  for (const f of items) {
    const v = pick(f) ?? "";
    m.set(v, (m.get(v) ?? 0) + 1);
  }
  return [...m.entries()]
    .sort((a, b) => (a[0] === "" ? 1 : b[0] === "" ? -1 : b[1] - a[1] || a[0].localeCompare(b[0])))
    .map(([value, count]) => ({ value, label: value || noneLabel, count }));
}

/** Polls /api/pool/status every 3s while a pool job runs (and once on mount). */
function usePoolStatus() {
  const [status, setStatus] = useState<PoolStatus>({ refreshing: false, checkingPrs: false });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const poll = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    fetchPoolStatus()
      .then((s) => {
        setStatus(s);
        if (s.refreshing || s.checkingPrs || s.fetching?.length) timer.current = setTimeout(poll, 3000);
      })
      .catch(() => {
        /* status route missing / offline — buttons just stay enabled */
      });
  }, []);
  useEffect(() => {
    poll();
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [poll]);
  return { status, setStatus, poll };
}

/**
 * Candidate pool: tracker issues from the team's backlog that aren't yours yet.
 * Claim moves one into the flow (and assigns it to you on the tracker); Dismiss
 * hides it; dismissed rows can be deleted outright.
 *
 * Layout: header + filter bar are fixed; only the list below scrolls.
 */
export function TeamPool({ features, busyKeys, onOpen, onIntent, onRequestClose, onToast, selectionReset }: Props) {
  const me = useMe();
  const [filters, setFiltersState] = useState<Filters>(loadFilters);
  const setF = (patch: Partial<Filters>) =>
    setFiltersState((prev) => {
      const next = { ...prev, ...patch };
      saveFilters(next);
      return next;
    });
  const { query, sortBy, olderThan, showDismissed, projects, epics, owner, prs: prFilter, workStarted } = filters;

  const [selected, setSelected] = useState<Set<string>>(new Set());
  useEffect(() => setSelected(new Set()), [selectionReset]);
  const toggle = (key: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const { status, setStatus, poll } = usePoolStatus();

  const candidates = useMemo(() => features.filter((f) => f.stage === "candidate"), [features]);
  const pool = useMemo(() => candidates.filter((f) => showDismissed || !f.dismissed), [candidates, showDismissed]);
  const dismissedCount = candidates.filter((f) => f.dismissed).length;
  const workStartedCount = pool.filter(workStartedUnassigned).length;

  const projectOpts = useMemo(() => countBy(pool, (f) => f.project, "No project"), [pool]);
  const epicOpts = useMemo(() => countBy(pool, (f) => f.parentKey, "No epic"), [pool]);
  const hasEpics = epicOpts.some((o) => o.value !== "");
  const assignees = useMemo(() => countBy(pool.filter((f) => f.assignee), (f) => f.assignee, ""), [pool]);
  const unassignedCount = pool.filter((f) => !f.assignee).length;

  const lastChecked = useMemo(
    () => candidates.reduce<string | undefined>((m, f) => (f.linkedPrsCheckedAt && (!m || f.linkedPrsCheckedAt > m) ? f.linkedPrsCheckedAt : m), undefined),
    [candidates],
  );

  const filtersActive =
    query.trim() !== "" ||
    olderThan > 0 ||
    projects.length > 0 ||
    epics.length > 0 ||
    owner !== "any" ||
    prFilter !== "any" ||
    workStarted;

  const groups = useMemo(() => {
    const visible = pool.filter(
      (f) =>
        (!olderThan || idleDays(f) >= olderThan) &&
        (projects.length === 0 || projects.includes(f.project ?? "")) &&
        (epics.length === 0 || epics.includes(f.parentKey ?? "")) &&
        ownerMatch(f, owner) &&
        prMatch(f, prFilter) &&
        (!workStarted || workStartedUnassigned(f)) &&
        matches(f, query.trim()),
    );
    const upd = (f: Feature) => f.issueUpdatedAt ?? f.updatedAt;
    const sorted = [...visible].sort((a, b) =>
      sortBy === "priority"
        ? priorityRank(a.priority) - priorityRank(b.priority) || upd(b).localeCompare(upd(a))
        : sortBy === "idle"
          ? upd(a).localeCompare(upd(b))
          : upd(b).localeCompare(upd(a)),
    );
    const byStatus = new Map<string, { name: string; type?: string; items: Feature[] }>();
    for (const f of sorted) {
      const name = f.trackerStatus ?? "Unknown status";
      if (!byStatus.has(name)) byStatus.set(name, { name, type: f.trackerStatusCategory, items: [] });
      byStatus.get(name)!.items.push(f);
    }
    return [...byStatus.values()].sort(
      (a, b) => groupOrder(a.type) - groupOrder(b.type) || a.name.localeCompare(b.name),
    );
  }, [pool, olderThan, projects, epics, owner, prFilter, workStarted, query, sortBy]);

  const claim = (f: Feature) => {
    if (f.assignee && !window.confirm(`${f.key} is assigned to ${f.assignee} on the tracker. Claim anyway?`)) return;
    onIntent({ kind: "claim", key: f.key });
  };
  const remove = (f: Feature) => {
    if (window.confirm(`Delete ${f.key} from this list? Discovery may add it again if it is still in the team's backlog.`)) {
      onIntent({ kind: "delete", key: f.key });
    }
  };

  const runJob = async (which: "refresh" | "prs") => {
    setStatus((s) => (which === "refresh" ? { refreshing: true, checkingPrs: true } : { ...s, checkingPrs: true }));
    try {
      const r = which === "refresh" ? await refreshPool() : await checkPoolPrs();
      const what = which === "refresh" ? "The backlog refresh from the tracker" : "The PR check";
      const t = jobToast(r, `${what} started`, `${what} is already running`, what);
      onToast(t.text, t.kind);
    } catch (e) {
      onToast(`Failed: ${(e as Error).message}`, "err");
    } finally {
      setTimeout(poll, 500);
    }
  };

  // "Add by ID": fetch an issue outside the pool query (e.g. another team's).
  const [addKey, setAddKey] = useState("");
  const fetching = status.fetching ?? [];
  const featuresRef = useRef(features);
  featuresRef.current = features;
  const toastRef = useRef(onToast);
  toastRef.current = onToast;
  const prevFetching = useRef<string[]>([]);
  useEffect(() => {
    const done = prevFetching.current.filter((k) => !fetching.includes(k));
    prevFetching.current = fetching;
    if (done.length === 0) return;
    // Give the SSE update a moment to land before deciding it failed.
    const t = setTimeout(() => {
      for (const key of done) {
        const f = featuresRef.current.find((x) => x.key === key);
        if (f) toastRef.current(f.stage === "candidate" ? `${key} added to the backlog. Claim it to start` : `${key} is already on the board (${f.stage})`, "ok");
        else toastRef.current(`Couldn't fetch ${key} from the tracker. Check the Agents tab for details`, "err");
      }
    }, 1500);
    return () => clearTimeout(t);
  }, [fetching.join(",")]);

  const addById = async () => {
    const key = addKey.trim().toUpperCase();
    if (!key) return;
    try {
      const r = await addPoolIssue(key);
      if (r.exists) {
        onToast(
          r.exists.stage !== "candidate"
            ? `${key} is already on the board (${r.exists.stage})`
            : r.exists.dismissed
              ? `${key} is already in the backlog but dismissed. Turn on "Show dismissed" to see it`
              : `${key} is already in the backlog`,
          "ok",
        );
        if (r.exists.stage === "candidate") setF({ query: key, ...(r.exists.dismissed ? { showDismissed: true } : {}) });
      } else {
        const t = jobToast(r, `Fetching ${key} from the tracker…`, `Already fetching ${key}`, `Fetching ${key}`);
        onToast(t.text, t.kind);
        if (!r.launched && !r.alreadyRunning) return;
        setStatus((s) => ({ ...s, fetching: [...(s.fetching ?? []).filter((k) => k !== key), key] }));
        prevFetching.current = [...prevFetching.current.filter((k) => k !== key), key];
        setTimeout(poll, 500);
      }
      setAddKey("");
    } catch (e) {
      onToast(`Failed: ${(e as Error).message}`, "err");
    }
  };

  const shown = groups.reduce((n, g) => n + g.items.length, 0);
  const visibleKeys = groups.flatMap((g) => g.items.map((f) => f.key));
  const selectedKeys = visibleKeys.filter((k) => selected.has(k));
  const allSelected = visibleKeys.length > 0 && selectedKeys.length === visibleKeys.length;

  return (
    <div className="pool-view">
      <div className="pool-fixed">
        <div className="view-head">
          <div className="view-head-info">
            <strong>Team backlog</strong>
            <span className="faint">
              {pool.length} candidate{pool.length === 1 ? "" : "s"} · PRs checked {prAgo(lastChecked)}
            </span>
            {workStartedCount > 0 && (
              <button
                className={`pill pool-warn-chip${workStarted ? " is-on" : ""}`}
                onClick={() => setF({ workStarted: !workStarted })}
                title="Unassigned on the tracker but someone already has an open or draft PR"
              >
                ⚠ {workStartedCount} Work Started, Unassigned
              </button>
            )}
          </div>
          <div className="view-head-actions">
            <form
              className="pool-add"
              onSubmit={(e) => {
                e.preventDefault();
                void addById();
              }}
              title="Fetch any tracker issue by its ID (even one outside the team backlog) so you can claim it"
            >
              <input
                className="input pool-add-input"
                placeholder="Issue key"
                value={addKey}
                onChange={(e) => setAddKey(e.target.value)}
                aria-label="Issue key to add"
              />
              <button className="btn btn-ghost" type="submit" disabled={!addKey.trim()}>
                {fetching.length > 0 ? (
                  <>
                    <span className="spinner" /> Fetching {fetching.join(", ")}…
                  </>
                ) : (
                  "Add by ID"
                )}
              </button>
            </form>
            <button className="btn btn-ghost" disabled={status.refreshing} onClick={() => runJob("refresh")} title="Re-fetch the pool and your issues from the tracker (discovery only), then check PRs">
              {status.refreshing ? (
                <>
                  <span className="spinner" /> Refreshing…
                </>
              ) : (
                `Refresh from ${trackerName()}`
              )}
            </button>
            <button className="btn btn-ghost" disabled={status.checkingPrs} onClick={() => runJob("prs")} title="Read-only: look for pull requests that reference each candidate">
              {status.checkingPrs ? (
                <>
                  <span className="spinner" /> Checking PRs…
                </>
              ) : (
                "Check PRs"
              )}
            </button>
          </div>
        </div>

        <div className="pool-toolbar">
          <input
            className="input pool-search"
            placeholder="Filter by key, title, label, project, epic, team…"
            value={query}
            onChange={(e) => setF({ query: e.target.value })}
          />
          <MultiSelect label="Project" options={projectOpts} selected={projects} onChange={(v) => setF({ projects: v })} />
          {hasEpics && <MultiSelect label="Epic" options={epicOpts} selected={epics} onChange={(v) => setF({ epics: v })} />}
          <label className="pool-ctl">
            Owner
            <select className="select" value={owner} onChange={(e) => setF({ owner: e.target.value })}>
              <option value="any">Any</option>
              <option value="unassigned">Unassigned ({unassignedCount})</option>
              <option value="others">Assigned to Others ({pool.length - unassignedCount})</option>
              {assignees.map((a) => (
                <option key={a.value} value={`person:${a.value}`}>
                  {a.value} ({a.count})
                </option>
              ))}
            </select>
          </label>
          <label className="pool-ctl">
            PRs
            <select className="select" value={prFilter} onChange={(e) => setF({ prs: e.target.value as PrFilter })}>
              <option value="any">Any</option>
              <option value="has">Has PRs</option>
              <option value="open">Has Open PR</option>
              <option value="none">No PRs</option>
              <option value="unchecked">Not Checked</option>
            </select>
          </label>
          <label className="pool-ctl">
            Older Than
            <select className="select" value={olderThan} onChange={(e) => setF({ olderThan: Number(e.target.value) })}>
              <option value={0}>Any Age</option>
              {STALE_DAYS.map((d) => (
                <option key={d} value={d}>
                  {d} Days
                </option>
              ))}
            </select>
          </label>
          <label className="pool-ctl">
            Sort
            <select className="select" value={sortBy} onChange={(e) => setF({ sortBy: e.target.value as SortBy })}>
              <option value="priority">Priority</option>
              <option value="updated">Recently Updated</option>
              <option value="idle">Oldest Idle First</option>
            </select>
          </label>
          <label className="pool-ctl pool-check">
            <input type="checkbox" checked={showDismissed} onChange={(e) => setF({ showDismissed: e.target.checked })} />
            Show Dismissed{dismissedCount > 0 ? ` (${dismissedCount})` : ""}
          </label>
          {filtersActive && (
            <button className="link-btn" onClick={() => setF({ ...DEFAULT_FILTERS, sortBy, showDismissed })}>
              Clear Filters
            </button>
          )}
          <span className="pool-toolbar-break" />
          <label className="pool-ctl pool-check" title="Select all visible rows">
            <input
              type="checkbox"
              checked={allSelected}
              disabled={visibleKeys.length === 0}
              onChange={() => setSelected(allSelected ? new Set() : new Set(visibleKeys))}
            />
            All
          </label>
          <button
            className="btn btn-ghost btn-danger btn-sm"
            disabled={selectedKeys.length === 0}
            onClick={() => onRequestClose(selectedKeys)}
            title="Close the selected issues here and on the tracker"
          >
            Close Selected ({selectedKeys.length})
          </button>
          <span className="pool-count">
            {shown} of {pool.length} shown
          </span>
        </div>
      </div>

      <div className="pool-scroll">
        {candidates.length === 0 ? (
          <div className="empty-state">
            <h2>The Team Backlog Is Empty</h2>
            <p>
              When the team backlog is configured (tracker.pool), unclaimed issues from your team's Triage, Backlog and Todo
              appear here for you to claim.
            </p>
          </div>
        ) : shown === 0 ? (
          <p className="empty pool-none">
            No candidates match these filters.{" "}
            {filtersActive && (
              <button className="link-btn" onClick={() => setF({ ...DEFAULT_FILTERS, sortBy, showDismissed })}>
                Clear Filters
              </button>
            )}
          </p>
        ) : (
          groups.map((g) => (
            <section key={g.name} className="pool-group">
              <header className="pool-group-head">
                <span className={`pill pill-status status-${g.type ?? "unknown"}`}>{g.name}</span>
                <span className="column-count">{g.items.length}</span>
              </header>
              <div className="pool-rows">
                {g.items.map((f) => {
                  const busy = busyKeys.has(f.key);
                  const started = workStartedUnassigned(f);
                  const openPrs = sortedLinkedPrs(f).filter(isOpenLinkedPr);
                  const mine = !!me && openPrs.some((p) => p.author === me);
                  const authors = [...new Set(openPrs.map((p) => p.author).filter(Boolean))].join(", ");
                  return (
                    <div
                      key={f.key}
                      className={`pool-row${f.dismissed ? " is-dismissed" : ""}${started ? " is-started" : ""}`}
                      onClick={() => onOpen(f.key)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") onOpen(f.key);
                      }}
                    >
                      <span className="card-key pool-key">
                        <input
                          type="checkbox"
                          className="card-check"
                          checked={selected.has(f.key)}
                          onChange={() => toggle(f.key)}
                          onClick={(e) => e.stopPropagation()}
                          aria-label={`Select ${f.key}`}
                        />
                        {f.key}
                      </span>
                      <div className="pool-main">
                        <span className="pool-title">{f.title}</span>
                        <div className="pool-meta">
                          <PriorityPill priority={f.priority} />
                          {f.team && <span className="pill pill-team">{f.team}</span>}
                          {f.project && <span className="pill pill-label" title="Tracker project">◆ {f.project}</span>}
                          {f.parentKey && <span className="pill pill-label" title="Parent issue (epic)">↑ {f.parentKey}</span>}
                          {(f.labels ?? []).map((l) => (
                            <span key={l} className="pill pill-label">
                              {l}
                            </span>
                          ))}
                          {f.assignee && (
                            <span className="pill pill-attn" title="Assigned to someone else on the tracker">
                              @{f.assignee}
                            </span>
                          )}
                          <LinkedPrPill feature={f} />
                          {mine ? (
                            <span className="pill lpr-mine" title="You already have an open PR for this — it's probably yours">
                              Your PR — Claim It?
                            </span>
                          ) : started ? (
                            <span className="pill lpr-warn" title={`Open PR by ${authors || "someone"} — but nobody is assigned on the tracker`}>
                              ⚠ Work Started — Not Assigned
                            </span>
                          ) : null}
                          {!f.linkedPrsCheckedAt && <span className="idle">PRs Not Checked</span>}
                          {f.source === "manual" && (
                            <span className="pill pill-label" title="Added by ID, not from the team backlog query">
                              Added by ID
                            </span>
                          )}
                          {f.dismissed && <span className="pill pill-legacy">Dismissed</span>}
                          {idleDays(f) > 0 && (
                            <span className={idleDays(f) >= 30 ? "idle idle-old" : "idle"} title="Days since the tracker issue last changed">
                              Idle {idleDays(f)}d
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="pool-actions" onClick={(e) => e.stopPropagation()}>
                        <IssueLink feature={f} className="link pool-link" />
                        <button
                          className={`btn btn-primary btn-sm${mine ? " btn-claim-hot" : ""}`}
                          disabled={busy}
                          onClick={() => claim(f)}
                          title={mine ? "You have an open PR for this — claim it so the swarm tracks it" : undefined}
                        >
                          Claim
                        </button>
                        <button
                          className="btn btn-ghost btn-danger btn-sm"
                          disabled={busy}
                          onClick={() => onRequestClose([f.key])}
                          title="Close on the tracker (Canceled or Done)"
                        >
                          Close
                        </button>
                        {f.dismissed ? (
                          <button className="btn btn-ghost btn-danger btn-sm" disabled={busy} onClick={() => remove(f)}>
                            Delete
                          </button>
                        ) : (
                          <button
                            className="btn btn-ghost btn-sm"
                            disabled={busy}
                            onClick={() => onIntent({ kind: "dismiss", key: f.key })}
                            title="Hide from the backlog; discovery won't bring it back"
                          >
                            Dismiss
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))
        )}
      </div>
    </div>
  );
}
