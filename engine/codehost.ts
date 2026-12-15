/**
 * The code host, in one place.
 *
 * Everything the engine, the UI server, the Slack bot and the client assume
 * about where code and pull requests live goes through this module: how a
 * pull request is referred to and parsed, how its web address is built, how
 * a remote URL maps to a repository, how a team is named, how a repository
 * is shown without its organisation, and how the host's search is phrased in
 * hints given to agents. It is driven by `config.codeHost`
 * `{provider, host, org}`.
 *
 * GitHub is the only provider implemented. Adding one means adding an entry
 * to PROVIDERS; no file outside this module may name a host or an
 * organisation (tests/agents-lint.test.ts).
 *
 * Pure and dependency-free: the client bundles it (ui/client/src/codeHost.ts
 * re-exports it with the config it got from the server).
 */

/** The part of the config this module reads. */
export interface CodeHostSettings {
  provider: string;
  host?: string;
  org?: string;
}

export interface PrRef {
  owner: string;
  repo: string;
  number: number;
}

interface ProviderSpec {
  /** Display name. */
  label: string;
  /** Host of the public service, used when `codeHost.host` is not set. */
  defaultHost: string;
  /** Path of a pull request under "<owner>/<repo>/". */
  prPath: (n: number) => string;
  /** Matches the PR path segment of a web address; group 1 = number. */
  prPathRe: RegExp;
  /** What the provider calls a pull request. */
  prNoun: string;
  /** Anchor of one review inside a PR page; group 1 = id. */
  reviewAnchorRe: RegExp;
  reviewAnchor: string;
  /**
   * Search queries in the provider's syntax, for the prompts of agents that
   * search pull requests (`{{search:<name>}}`). `login` is the user's login,
   * or the provider's word for "the authenticated user".
   */
  search: {
    /** Open pull requests the user authored. */
    authoredOpen: (login: string) => string;
    /** Pull requests the user authored that were closed or merged on or after `since` (YYYY-MM-DD). */
    authoredClosedSince: (login: string, since: string) => string;
    /** Open pull requests whose review was requested from the user personally. */
    reviewRequestedUser: (login: string) => string;
    /** Open pull requests whose review was requested from a team ("<org>/<team-slug>"). */
    reviewRequestedTeam: (login: string, teamSlug: string) => string;
    /** Open pull requests the user reviewed, updated on or after `since`. */
    reviewedBy: (login: string, since: string) => string;
    /** Qualifier that narrows a search to one repository. */
    inRepo: (slug: string) => string;
    /** Qualifier that narrows a search to one organisation. */
    inOrg: (org: string) => string;
  };
  /** The provider's word for "the authenticated user" in a search. */
  selfLogin: string;
  /**
   * The provider's command-line client, for prompts (`{{cli:<name>}}`): a
   * fallback for code-host steps when no connector provides the capability.
   * CI is not part of the code host here: builds and their logs are reached
   * through the `ci.*` capabilities of whatever connector provides them.
   */
  cli: {
    /** The command itself. */
    name: string;
    prCreate: string;
  };
}

const PROVIDERS: Record<string, ProviderSpec> = {
  github: {
    label: "GitHub",
    defaultHost: "github.com",
    prPath: (n) => `pull/${n}`,
    prPathRe: /^pull\/(\d+)/,
    prNoun: "pull request",
    reviewAnchorRe: /^#pullrequestreview-(\d+)$/,
    reviewAnchor: "#pullrequestreview-<id>",
    search: {
      authoredOpen: (login) => `is:pr is:open author:${login} archived:false`,
      authoredClosedSince: (login, since) => `is:pr is:closed author:${login} archived:false closed:>=${since}`,
      reviewRequestedUser: (login) => `is:pr is:open user-review-requested:${login} -author:${login} archived:false`,
      reviewRequestedTeam: (login, team) => `is:pr is:open team-review-requested:${team} -author:${login} archived:false`,
      reviewedBy: (login, since) => `is:pr is:open reviewed-by:${login} -author:${login} archived:false updated:>=${since}`,
      inRepo: (slug) => `repo:${slug}`,
      inOrg: (org) => `org:${org}`,
    },
    selfLogin: "@me",
    cli: {
      name: "gh",
      prCreate: "gh pr create",
    },
  },
};

const NAME = "[A-Za-z0-9_.-]+";
const SLUG_RE = new RegExp(`^(${NAME})/(${NAME})$`);
const REF_RE = new RegExp(`^(${NAME})/(${NAME})#(\\d+)$`);
const SHORT_REF_RE = new RegExp(`^(${NAME})#(\\d+)$`);
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface CodeHost {
  provider: string;
  /** Display name of the provider. */
  label: string;
  /** Host name of the web UI. */
  host: string;
  /** "https://<host>" */
  origin: string;
  /** Default organisation, if configured. */
  org?: string;

  /** "<owner>/<repo>#<n>" — how a pull request is referred to everywhere in the swarm. */
  prId(owner: string, repo: string, number: number): string;
  /** Parse "<owner>/<repo>#<n>". */
  parsePrId(id: string): PrRef | null;
  /**
   * Parse any way a person writes a pull request: its web address,
   * "<owner>/<repo>#<n>", or "<repo>#<n>" in the default organisation.
   */
  parsePrRef(raw: string): (PrRef & { slug: string; url: string }) | null;
  /** Web address of a pull request. */
  prUrl(slug: string, number: number): string;
  /** Web address of a repository. */
  repoUrl(slug: string): string;
  /** Web address of a branch of a repository. */
  branchUrl(slug: string, branch: string): string;
  /** Web address of a commit. */
  commitUrl(slug: string, sha: string): string;
  /** Whether `url` is the address of one review of that pull request (proof a review was posted). */
  isReviewUrl(url: string, ref: PrRef): boolean;
  /** What such an address looks like, for messages. */
  reviewUrlShape(ref: PrRef): string;
  /** Whether `s` is "<owner>/<repo>". */
  isRepoSlug(s: unknown): s is string;
  /** "<owner>/<repo>" of a git remote URL on this host (ssh or https), if it is one. */
  repoFromRemote(remoteUrl: string): string | undefined;
  /** A bare repo name in the default organisation → "<org>/<repo>"; a slug stays. */
  qualifyRepo(repo: string): string;
  /** "<org>/<repo>" → "<repo>" when the owner is the default organisation; otherwise unchanged. */
  stripOrg(slug: string): string;
  /** A PR id without the default organisation: "<org>/<repo>#12" → "<repo>#12". */
  shortPrId(id: string): string;
  /** A team name or slug → "<org>/<team-slug>" (already qualified slugs stay). Undefined without an organisation. */
  teamSlug(team: string): string | undefined;
  /** The team part of a team slug, for display: "<org>/platform-team" → "Platform Team". */
  teamLabel(slug: string): string;
  /** Search queries in the provider's syntax, for prompts. */
  search: ProviderSpec["search"];
  /** The provider's word for "the authenticated user" in a search. */
  selfLogin: string;
  /** The provider's command-line client, for prompts. */
  cli: ProviderSpec["cli"];
  /**
   * A search query for a prompt, by name (SEARCH_HINTS), with `<…>` where the
   * agent fills something in. `login` defaults to "the authenticated user".
   */
  searchHint(name: string, login?: string): string | undefined;
  /** A command of the provider's CLI for a prompt, by name (CLI_HINTS), with `<…>` slots. */
  cliHint(name: string): string | undefined;
}

/** What `{{search:<name>}}` accepts in a prompt. */
export const SEARCH_HINTS: Record<string, string> = {
  authoredOpen: "open pull requests the user authored",
  authoredClosedSince: "the user's pull requests closed or merged since <YYYY-MM-DD>",
  reviewRequestedUser: "open pull requests awaiting the user's own review",
  reviewRequestedTeam: "open pull requests awaiting the review of <team>",
  reviewedBy: "open pull requests the user reviewed, updated since <YYYY-MM-DD>",
  inOrg: "qualifier: only in the organisation <org>",
  inRepo: "qualifier: only in the repository <owner>/<repo>",
};

/** What `{{cli:<name>}}` accepts in a prompt. */
export const CLI_HINTS: Record<string, string> = {
  name: "the code host's command-line client",
  prCreate: "command that opens a pull request",
};

/** Lowercase words joined by "-": how hosts write a team name in a slug. */
export function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** The code host described by `config.codeHost`. An unknown provider behaves as the first implemented one, with the configured host. */
export function codeHostOf(settings: CodeHostSettings | undefined | null): CodeHost {
  const provider = settings?.provider && PROVIDERS[settings.provider] ? settings.provider : Object.keys(PROVIDERS)[0];
  const spec = PROVIDERS[provider];
  const host = (settings?.host || spec.defaultHost).replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const origin = `https://${host}`;
  const org = settings?.org || undefined;
  const hostRe = escapeRe(host);
  const webRe = new RegExp(`^https?://(?:www\\.)?${hostRe}/(${NAME})/(${NAME})/(.+)$`, "i");
  const remoteRe = new RegExp(`(?:^|[@/])${hostRe}[:/](${NAME})/(${NAME}?)(?:\\.git)?/?$`, "i");

  const self: CodeHost = {
    provider,
    label: spec.label,
    host,
    origin,
    org,
    prId: (owner, repo, number) => `${owner}/${repo}#${number}`,
    parsePrId(id) {
      const m = REF_RE.exec(id);
      return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : null;
    },
    parsePrRef(raw) {
      const s = raw.trim();
      let owner: string | undefined;
      let repo: string | undefined;
      let number: number | undefined;
      const web = webRe.exec(s);
      const pr = web ? spec.prPathRe.exec(web[3]) : null;
      if (web && pr) [owner, repo, number] = [web[1], web[2], Number(pr[1])];
      else {
        const full = REF_RE.exec(s);
        if (full) [owner, repo, number] = [full[1], full[2], Number(full[3])];
        else if (org) {
          const short = SHORT_REF_RE.exec(s);
          if (short) [owner, repo, number] = [org, short[1], Number(short[2])];
        }
      }
      if (!owner || !repo || number === undefined) return null;
      const slug = `${owner}/${repo}`;
      return { owner, repo, number, slug, url: self.prUrl(slug, number) };
    },
    prUrl: (slug, number) => `${origin}/${slug}/${spec.prPath(number)}`,
    repoUrl: (slug) => `${origin}/${slug}`,
    branchUrl: (slug, branch) => `${origin}/${slug}/tree/${branch.split("/").map(encodeURIComponent).join("/")}`,
    commitUrl: (slug, sha) => `${origin}/${slug}/commit/${sha}`,
    isReviewUrl(url, ref) {
      // Hosts treat owner and repository names (and the host name) case-insensitively.
      const prefix = self.prUrl(`${ref.owner}/${ref.repo}`, ref.number);
      const given = url.trim().replace(/^http:\/\//i, "https://").replace(/^(https:\/\/)www\./i, "$1");
      return given.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase() && spec.reviewAnchorRe.test(given.slice(prefix.length));
    },
    reviewUrlShape: (ref) => `${self.prUrl(`${ref.owner}/${ref.repo}`, ref.number)}${spec.reviewAnchor}`,
    isRepoSlug: (s): s is string => typeof s === "string" && SLUG_RE.test(s),
    repoFromRemote(remoteUrl) {
      const m = remoteRe.exec(remoteUrl.trim());
      return m ? `${m[1]}/${m[2]}` : undefined;
    },
    qualifyRepo: (repo) => (repo.includes("/") || !org ? repo : `${org}/${repo}`),
    stripOrg(slug) {
      if (!org) return slug;
      const prefix = `${org}/`;
      return slug.toLowerCase().startsWith(prefix.toLowerCase()) ? slug.slice(prefix.length) : slug;
    },
    shortPrId: (id) => self.stripOrg(id),
    teamSlug(team) {
      if (team.includes("/")) return team;
      const s = slugify(team);
      return org && s ? `${org}/${s}` : undefined;
    },
    teamLabel(slug) {
      const name = slug.includes("/") ? slug.slice(slug.indexOf("/") + 1) : slug;
      return name.replace(/(^|-)([a-z])/g, (_, sep: string, c: string) => (sep ? " " : "") + c.toUpperCase());
    },
    search: spec.search,
    selfLogin: spec.selfLogin,
    cli: spec.cli,
    searchHint(name, login) {
      const me = login?.trim() || spec.selfLogin;
      const day = "<YYYY-MM-DD>";
      switch (name) {
        case "authoredOpen":
          return spec.search.authoredOpen(me);
        case "authoredClosedSince":
          return spec.search.authoredClosedSince(me, day);
        case "reviewRequestedUser":
          return spec.search.reviewRequestedUser(me);
        case "reviewRequestedTeam":
          return spec.search.reviewRequestedTeam(me, "<team>");
        case "reviewedBy":
          return spec.search.reviewedBy(me, day);
        case "inOrg":
          return spec.search.inOrg("<org>");
        case "inRepo":
          return spec.search.inRepo("<owner>/<repo>");
        default:
          return undefined;
      }
    },
    cliHint(name) {
      switch (name) {
        case "name":
          return spec.cli.name;
        case "prCreate":
          return spec.cli.prCreate;
        default:
          return undefined;
      }
    },
  };
  return self;
}

/** Providers this build implements, with their display names. */
export function codeHostProviders(): Array<{ id: string; label: string; defaultHost: string }> {
  return Object.entries(PROVIDERS).map(([id, p]) => ({ id, label: p.label, defaultHost: p.defaultHost }));
}
