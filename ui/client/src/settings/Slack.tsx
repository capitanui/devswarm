import { useCallback, useEffect, useRef, useState } from "react";
import { SettingsError, clearSlack, getSlack, importSlackEnv, saveSlack, testSlack, type FieldError, type SlackSource, type SlackStatus, type SlackTestResult, type SlackTokenInfo, type SlackView } from "./api";
import { Check, Field, Group, Notices, errorAt, type SectionProps } from "./bits";
import { useUnsaved } from "./settingsModel";

/**
 * Settings → Slack: everything the Slack bot needs, set from here.
 *
 *   - step by step: create the app from the manifest (shown, with a Copy
 *     button), paste the two tokens, say who may use the bot;
 *   - the tokens are write-only: a field shows whether a value is stored and
 *     where the one in effect comes from, never the value;
 *   - Test signs in to Slack with what is stored — or with what is typed and
 *     not saved yet — and says which bot, which workspace and which user, or
 *     Slack's exact error with what it means;
 *   - a live status line: is the bot's process running, is it connected,
 *     since when, the last event, the last error.
 *
 * `SlackPanel` draws what it is given, so it can be rendered without a
 * server; `SlackSection` loads, polls and saves. The same form is the
 * optional Slack step of the setup wizard (`embedded`).
 */

export interface SlackDraft {
  botToken: string;
  appToken: string;
  /** undefined = not edited: the field shows what is stored. */
  user?: string;
}

export const EMPTY_DRAFT: SlackDraft = { botToken: "", appToken: "" };

/** The user field's text for what is stored. */
export const storedUser = (view: SlackView): string => view.user.stored.id ?? view.user.stored.email ?? "";

export function draftDirty(view: SlackView | null, draft: SlackDraft): boolean {
  return draft.botToken.trim() !== "" || draft.appToken.trim() !== "" || (draft.user !== undefined && view !== null && draft.user.trim() !== storedUser(view));
}

/** "3 min ago", "just now" — how long before `now` a time was. */
export function ago(iso: string | undefined, now: number): string {
  if (!iso) return "";
  const ms = now - Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  if (ms < 45_000) return "just now";
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

const TONE: Record<string, "ok" | "warn" | "bad"> = { connected: "ok", connecting: "warn", starting: "warn", waiting: "warn", error: "bad", "not-running": "warn", off: "warn" };
const STATE_LABEL: Record<string, string> = { connected: "connected", connecting: "connecting", starting: "starting", waiting: "waiting for settings", error: "not signed in", "not-running": "not running", off: "off" };

/** The live status line: running or not, connected or not, since when, the last event, the last error. */
export function SlackStatusLine({ status, now }: { status: SlackStatus; now: number }) {
  const facts = [
    status.running ? `process running${status.pid ? ` (pid ${status.pid})` : ""}${status.startedAt ? `, started ${ago(status.startedAt, now)}` : ""}` : "process not running",
    status.running ? (status.connected ? `socket connected${status.helloAt ? ` (hello ${ago(status.helloAt, now)})` : ""}` : "socket not connected") : "",
    status.running ? (status.lastEventAt ? `last event ${ago(status.lastEventAt, now)}` : "no event yet") : "",
  ].filter(Boolean);
  const label = STATE_LABEL[status.state] ?? status.state;
  return (
    <div className="st-slack-status" role="status" aria-live="polite">
      <p className="st-row">
        <span className={`vchip vchip-${TONE[status.state] ?? "warn"}`}>{label}</span>
        {status.summary !== label && <span>{status.summary}</span>}
      </p>
      <p className="st-hint">{facts.join(" · ")}</p>
      {status.lastError && (
        <p className="st-error" role="alert">
          Last error: {status.lastError}
        </p>
      )}
    </div>
  );
}

const SOURCE_TEXT: Record<SlackSource, string> = { environment: "set by the environment", settings: "stored", file: "read from the legacy slack/.env", none: "not set" };

/** Under a token field: whether a value is stored, and which one is in effect. Never a value. */
function tokenHint(info: SlackTokenInfo): string {
  if (info.setByEnvironment) return `Set by the environment (${info.env}), which wins over what is stored here${info.stored ? " — a value is stored too, and is used once the variable is unset" : ""}.`;
  if (info.source === "settings") return "A value is stored. It is never shown; type a new one to replace it.";
  if (info.source === "file") return `Not stored here: the bot reads it from the legacy slack/.env.${info.stored ? "" : " Import the file below, or paste the token to store it."}`;
  return info.stored ? "A value is stored, but it cannot be read — paste it again." : "Not set.";
}

function TokenField({ label, where, info, value, onChange, error, prefix }: { label: string; where: string; info: SlackTokenInfo; value: string; onChange: (v: string) => void; error?: string; prefix: string }) {
  return (
    <Field label={label} hint={<>{where} {tokenHint(info)}</>} error={error}>
      <span className="st-row">
        <input
          className="input st-input st-mono"
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          placeholder={info.stored ? "•••••••• (stored — type to replace)" : `${prefix}…`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <span className={`vchip vchip-${info.source === "none" ? "warn" : "ok"}`}>{SOURCE_TEXT[info.source]}</span>
      </span>
    </Field>
  );
}

/** What the Test button found: one line per step, with Slack's own error code and what it means. */
export function SlackTestReport({ result }: { result: SlackTestResult }) {
  const from = (step: "botToken" | "appToken" | "user"): string => (result.used[step] === "typed" ? "typed, not saved yet" : result.used[step] === "none" ? "not set" : SOURCE_TEXT[result.used[step] as SlackSource] ?? result.used[step]);
  return (
    <div className={`banner ${result.ok ? "st-banner-ok" : "banner-error"} st-notice`} role="status">
      <strong>
        {result.ok
          ? `It works: bot @${result.bot?.name ?? "?"} in ${result.workspace?.name ?? "?"}; the bot will answer ${result.user?.name ? `${result.user.name} (${result.user.id})` : result.user?.id ?? "?"} only.`
          : "The test failed."}
      </strong>
      <ul className="st-list st-slack-checks">
        {result.checks.map((c) => (
          <li key={c.step}>
            <span className={`vchip vchip-${c.ok ? "ok" : c.skipped ? "warn" : "bad"}`}>{c.ok ? "ok" : c.skipped ? "skipped" : "failed"}</span> <strong>{c.name}</strong> <span className="st-hint">({from(c.step)})</span>
            <div>
              {c.detail}
              {c.error && (
                <>
                  {" "}
                  — Slack's error: <code>{c.error}</code>
                </>
              )}
            </div>
            {c.explanation && <div className="st-hint">{c.explanation}</div>}
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface SlackPanelProps {
  view: SlackView;
  draft: SlackDraft;
  onEdit: (d: SlackDraft) => void;
  busy?: boolean;
  testing?: boolean;
  test?: SlackTestResult | null;
  message?: string | null;
  errors?: FieldError[];
  /** What the last save or import said happens next. */
  notice?: string | null;
  copied?: boolean;
  now: number;
  embedded?: boolean;
  onSave: () => void;
  onDiscard: () => void;
  onTest: () => void;
  onToggle: (on: boolean) => void;
  onImport: () => void;
  onClear: () => void;
  onCopy: () => void;
}

export function SlackPanel(p: SlackPanelProps) {
  const { view, draft } = p;
  const errors = p.errors ?? [];
  const dirty = draftDirty(view, draft);
  const anythingStored = view.botToken.stored || view.appToken.stored || !!(view.user.stored.id || view.user.stored.email);
  const userText = draft.user ?? storedUser(view);
  return (
    <>
      <Notices message={p.message} errors={errors.filter((e) => !/^slack\./.test(e.path))} />
      {p.notice && (
        <div className="banner st-banner-ok st-notice" role="status">
          {p.notice}
        </div>
      )}

      <Group title="Status" hint="What the bot's own process reports, refreshed every few seconds.">
        <Check checked={view.module.enabled} disabled={p.busy} onChange={p.onToggle}>
          <strong>Slack bot on</strong> <span className="st-hint">— the module switch (also under Modules). Takes effect at once; no restart.</span>
        </Check>
        <SlackStatusLine status={view.status} now={p.now} />
        <p className="st-hint">{view.process.note}</p>
        {view.testApiBase && (
          <p className="st-error" role="alert">
            Test mode: the Slack API address is overridden by <code>{view.testApiBase}</code> — this is not the real Slack.
          </p>
        )}
      </Group>

      {view.legacyFile.importable && (
        <div className="banner banner-warn st-notice">
          <strong>A legacy settings file exists.</strong> <code>{view.legacyFile.file}</code> sets {[view.legacyFile.has.botToken ? "the bot token" : "", view.legacyFile.has.appToken ? "the app-level token" : "", view.legacyFile.has.user ? "the user" : ""].filter(Boolean).join(", ")}. It is still read as a fallback. Importing stores its tokens in the swarm's secret store and its user here; the file is not changed, and can be removed afterwards.{" "}
          <button type="button" className="btn" disabled={p.busy} onClick={p.onImport}>
            Import slack/.env
          </button>
        </div>
      )}
      {view.legacyFile.imported && !view.legacyFile.importable && (
        <p className="st-hint st-notice" role="note">
          The legacy settings file <code>{view.legacyFile.file}</code> is no longer needed for Slack: everything it sets for the bot is stored here with the same values.{" "}
          {view.legacyFile.otherKeys.length ? (
            <>
              It also sets <code>{view.legacyFile.otherKeys.join(", ")}</code> — not Slack settings, still read from the file: remove its Slack lines, or move those to the environment and delete the file.
            </>
          ) : (
            <>It can be removed.</>
          )}
        </p>
      )}

      <Group title="1 · Create the Slack app" hint="Once, at api.slack.com/apps. About five minutes.">
        <ol className="st-list st-slack-steps">
          <li>
            Open <code>https://api.slack.com/apps</code> → <strong>Create New App</strong> → <strong>From an app manifest</strong> → pick your workspace. Switch the format tab to <strong>JSON</strong>, paste the manifest below, and create the app. (A workspace that restricts apps shows “Request to install”: ask its admin.)
          </li>
          <li>
            <strong>Basic Information → App-Level Tokens → Generate Token and Scopes</strong>: add the scope <code>connections:write</code> and generate. That is the app-level token (<code>xapp-…</code>).
          </li>
          <li>
            <strong>Install App → Install to Workspace → Allow</strong>. The <strong>Bot User OAuth Token</strong> (<code>xoxb-…</code>) is the bot token.
          </li>
        </ol>
        <div className="st-row">
          <strong>App manifest (JSON)</strong>
          <span className="st-spacer" />
          <button type="button" className="btn" onClick={p.onCopy} disabled={!view.manifest}>
            {p.copied ? "Copied" : "Copy Manifest"}
          </button>
        </div>
        <textarea className="input st-input st-mono st-slack-manifest" readOnly rows={10} value={view.manifest || "The manifest file (slack/manifest.json) was not found in this checkout."} aria-label="App manifest (JSON)" spellCheck={false} />
      </Group>

      <Group title="2 · Tokens and user" hint="The tokens are kept in the swarm's secret store on this machine (never in the config file, never shown again). Environment variables win over what is stored here.">
        <div className="st-grid">
          <TokenField label="Bot token" where="Install App → Bot User OAuth Token." prefix="xoxb-" info={view.botToken} value={draft.botToken} onChange={(botToken) => p.onEdit({ ...draft, botToken })} error={errorAt(errors, "slack.botToken")} />
          <TokenField label="App-level token" where="Basic Information → App-Level Tokens (scope connections:write)." prefix="xapp-" info={view.appToken} value={draft.appToken} onChange={(appToken) => p.onEdit({ ...draft, appToken })} error={errorAt(errors, "slack.appToken")} />
        </div>
        <Field
          label="Who may use the bot"
          error={errorAt(errors, "slack.user")}
          hint={
            <>
              Your Slack member id (your profile → ⋮ → Copy member ID, e.g. <code>U012ABCDEF</code>) or the email of your Slack account. The bot answers this one person and posts only in its DM with them.
              {view.user.setByEnvironment && (
                <>
                  {" "}
                  <strong>
                    Set by the environment ({view.user.env.join(" / ")}): {view.user.effective.id ?? view.user.effective.email}
                  </strong>{" "}
                  — that wins over the field.
                </>
              )}
              {view.user.source === "file" && <> Read from the legacy slack/.env: {view.user.effective.id ?? view.user.effective.email}.</>}
            </>
          }
        >
          <input className="input st-input st-mono" type="text" spellCheck={false} placeholder="U012ABCDEF or you@example.com" value={userText} onChange={(e) => p.onEdit({ ...draft, user: e.target.value })} />
        </Field>
        <div className="st-savebar">
          <button type="button" className="btn btn-primary" disabled={!dirty || p.busy} onClick={p.onSave}>
            {p.busy ? "Saving…" : "Save"}
          </button>
          <button type="button" className="btn" disabled={p.testing || p.busy} onClick={p.onTest} title="Sign in to Slack with these settings — what is typed here if anything is, else what is stored. Stores nothing.">
            {p.testing ? "Testing…" : dirty ? "Test (Unsaved Values)" : "Test"}
          </button>
          <button type="button" className="btn btn-ghost" disabled={!dirty || p.busy} onClick={p.onDiscard}>
            Discard Changes
          </button>
          {dirty && <span className="st-dirty">Unsaved changes</span>}
          <span className="st-spacer" />
          {anythingStored && (
            <button type="button" className="btn btn-ghost" disabled={p.busy} onClick={p.onClear} title="Delete the stored tokens and the user from the swarm's settings. The environment and a legacy file are not touched.">
              Remove Stored Settings
            </button>
          )}
        </div>
        {!view.complete && <p className="st-hint">Still missing: {view.missing.join("; ")}.</p>}
        {p.test && <SlackTestReport result={p.test} />}
      </Group>

      {!p.embedded && (
        <Group title="3 · Use it" hint="In Slack, open the app under Apps and type /swarm help — or open its Home tab.">
          <p className="st-hint">
            The bot sends what needs you as direct messages and takes approvals and answers from there. Every action goes through this server, with the same checks as this control panel. Alternatives to this page: the environment variables <code>{[view.botToken.env, view.appToken.env, ...view.user.env].join(", ")}</code>, or a <code>slack/.env</code> file — see slack/README.md.
          </p>
        </Group>
      )}
    </>
  );
}

/** How often the status is asked for again. */
const POLL_MS = 5000;

export function SlackSection({ onToast, onChanged, embedded }: SectionProps) {
  const [view, setView] = useState<SlackView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<SlackDraft>(EMPTY_DRAFT);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<SlackTestResult | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [errors, setErrors] = useState<FieldError[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const alive = useRef(true);

  const load = useCallback(() => {
    getSlack()
      .then((v) => {
        if (!alive.current) return;
        setView(v);
        setLoadError(null);
        setNow(Date.now());
      })
      .catch((err) => alive.current && setLoadError((err as Error).message));
  }, []);
  useEffect(() => {
    alive.current = true;
    load();
    const t = window.setInterval(load, POLL_MS);
    return () => {
      alive.current = false;
      window.clearInterval(t);
    };
  }, [load]);
  useUnsaved("slack", embedded ? "wizard" : "form", draftDirty(view, draft));

  const fail = (err: unknown, what: string) => {
    const e = err as SettingsError;
    setMessage(e.message || what);
    setErrors(e instanceof SettingsError ? e.errors : []);
    onToast(what, "err");
  };
  /** Run one change against the server; on success show what it answered. */
  const run = async <T extends SlackView>(what: string, fn: () => Promise<T>, done: (r: T) => string): Promise<boolean> => {
    setBusy(true);
    setMessage(null);
    setErrors([]);
    try {
      const r = await fn();
      setView(r);
      setNow(Date.now());
      setNotice(done(r) || null);
      onToast(what, "ok");
      onChanged?.();
      return true;
    } catch (err) {
      fail(err, `${what} failed`);
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!view) return loadError ? <div className="banner banner-error st-notice">Could not load the Slack settings: {loadError}</div> : <p className="faint">Loading…</p>;

  const typed = () => ({
    ...(draft.botToken.trim() ? { botToken: draft.botToken.trim() } : {}),
    ...(draft.appToken.trim() ? { appToken: draft.appToken.trim() } : {}),
    ...(draft.user !== undefined && draft.user.trim() !== storedUser(view) ? { user: draft.user.trim() } : {}),
  });

  return (
    <SlackPanel
      view={view}
      draft={draft}
      onEdit={setDraft}
      busy={busy}
      testing={testing}
      test={test}
      message={message}
      errors={errors}
      notice={notice}
      copied={copied}
      now={now}
      embedded={embedded}
      onSave={() =>
        void run(
          "Slack settings saved",
          () => saveSlack(typed()),
          (r) => `Saved${r.saved.length ? `: ${r.saved.join(", ")}` : ""}. ${r.process.note}`,
        ).then((saved) => {
          if (!saved) return;
          setDraft(EMPTY_DRAFT);
          setTest(null); // what was tested as "typed, not saved yet" is stored now: the result no longer describes the page
        })
      }
      onDiscard={() => {
        setDraft(EMPTY_DRAFT);
        setErrors([]);
        setMessage(null);
      }}
      onToggle={(on) => void run(on ? "Slack bot switched on" : "Slack bot switched off", () => saveSlack({ enabled: on }), () => "")}
      onImport={() =>
        void run(
          "slack/.env imported",
          () => importSlackEnv(),
          (r) => `${r.note} ${r.process.note}`,
        ).then((done) => done && setTest(null))
      }
      onClear={() => {
        if (!window.confirm("Remove the stored Slack tokens and user from the swarm's settings? The bot stops working unless the environment or a legacy file provides them.")) return;
        void run("Stored Slack settings removed", () => clearSlack(), (r) => r.process.note).then((done) => done && setTest(null));
      }}
      onTest={() => {
        setTesting(true);
        setTest(null);
        testSlack(typed())
          .then((r) => {
            setTest(r);
            onToast(r.ok ? "Slack test passed" : "Slack test failed", r.ok ? "ok" : "err");
          })
          .catch((err) => fail(err, "Slack test failed"))
          .finally(() => setTesting(false));
      }}
      onCopy={() => {
        const done = () => {
          setCopied(true);
          window.setTimeout(() => alive.current && setCopied(false), 2000);
        };
        const fallback = () => {
          // Without clipboard access (an insecure origin): select the text, so Ctrl/Cmd-C copies it.
          const el = document.querySelector<HTMLTextAreaElement>(".st-slack-manifest");
          el?.focus();
          el?.select();
          try {
            if (document.execCommand("copy")) done();
          } catch {
            /* the text is selected: the user copies it */
          }
        };
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(view.manifest).then(done, fallback);
        else fallback();
      }}
    />
  );
}
