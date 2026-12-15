/**
 * "Does this work?" — sign in to Slack with a pair of tokens and resolve the
 * user, without starting the bot. Three calls, in the order the bot makes
 * them when it starts:
 *
 *   1. auth.test               the bot token: which bot, in which workspace
 *   2. apps.connections.open   the app-level token: may it open Socket Mode
 *                              (the address it returns is not connected to)
 *   3. users.info / users.lookupByEmail   the one person who may use the bot
 *
 * Every step that fails carries Slack's own error code and, for the common
 * ones, what it means and what to do. Nothing here holds or returns a token:
 * a result names the bot, the workspace and the user.
 */
import { SlackError, slackWeb } from "./slackApi.js";
import { EMAIL_RE, MEMBER_ID_RE, SLACK_API_BASE, redact } from "./settings.js";

export type ProbeStep = "botToken" | "appToken" | "user";

export interface ProbeCheck {
  step: ProbeStep;
  /** What was checked, for the page. */
  name: string;
  ok: boolean;
  /** What was found, or what went wrong, in words. */
  detail: string;
  /** Slack's error code, exactly as it answered. */
  error?: string;
  /** What that code means here and what to do about it. */
  explanation?: string;
  /** The step was not tried because an earlier one failed. */
  skipped?: boolean;
}

export interface ProbeResult {
  ok: boolean;
  checks: ProbeCheck[];
  bot?: { name: string; id?: string };
  workspace?: { name: string; id?: string; url?: string };
  user?: { id: string; name?: string };
}

export interface ProbeInput {
  botToken?: string;
  appToken?: string;
  userId?: string;
  userEmail?: string;
}

/**
 * What a Slack error code means at one step of the sign-in, in plain words.
 * `needed` is the scope Slack said was missing, when it said.
 */
export function explainSlackError(code: string, step: ProbeStep, needed?: string): string | undefined {
  const which = step === "appToken" ? "app-level token" : "bot token";
  switch (code) {
    case "invalid_auth":
    case "not_authed":
      return `Slack does not recognise this ${which}: it was mistyped or cut short, was regenerated since, or belongs to another app. Copy it again from api.slack.com/apps (${step === "appToken" ? "Basic Information → App-Level Tokens" : "Install App → Bot User OAuth Token"}).`;
    case "token_revoked":
    case "token_expired":
    case "account_inactive":
      return `This ${which} is no longer valid: the app was removed from the workspace, or the token was revoked. Reinstall the app (Install App) and copy the new token.`;
    case "not_allowed_token_type":
      return step === "appToken"
        ? "This call needs an app-level token (xapp-…), and it was given another kind. The two tokens are probably swapped: the app-level token comes from Basic Information → App-Level Tokens."
        : "This call needs a bot token (xoxb-…), and it was given another kind. The two tokens are probably swapped: the bot token comes from Install App → Bot User OAuth Token.";
    case "missing_scope":
      if (step === "appToken") return "The app-level token lacks the connections:write scope, so it may not open Socket Mode. Generate a new token under Basic Information → App-Level Tokens with the scope connections:write.";
      return `The app lacks a scope this call needs${needed ? ` (${needed})` : step === "user" ? " (users:read, and users:read.email to look a person up by email)" : ""}. Add it under OAuth & Permissions → Bot Token Scopes — or recreate the app from the manifest — then reinstall the app and copy the new bot token.`;
    case "users_not_found":
      return "No member of this workspace has that email address. Use the email of your Slack account in this workspace, or give your member id instead (your profile → ⋮ → Copy member ID).";
    case "user_not_found":
    case "user_not_visible":
      return "No member of this workspace has that member id. Copy it from your profile in this workspace (⋮ → Copy member ID); an id from another workspace does not work.";
    case "ratelimited":
    case "rate_limited":
      return "Slack is rate-limiting these calls. Wait a minute and test again.";
    default:
      if (/^http_5\d\d$/.test(code) || code === "fatal_error" || code === "internal_error" || code === "service_unavailable") return "Slack answered with a server error. That is on Slack's side: try again shortly.";
      if (code === "unreachable") return "Slack could not be reached from this machine. Check the network connection (and a proxy or firewall, if there is one).";
      return undefined;
  }
}

/** A failed call as a check: Slack's code, its explanation, and nothing token-shaped. */
function failed(step: ProbeStep, name: string, err: unknown): ProbeCheck {
  if (err instanceof SlackError) {
    const explanation = explainSlackError(err.code, step, err.needed);
    return { step, name, ok: false, detail: `Slack answered ${err.method}: ${err.code}`, error: err.code, ...(explanation ? { explanation } : {}) };
  }
  const explanation = explainSlackError("unreachable", step);
  return { step, name, ok: false, detail: redact(`could not reach Slack (${String((err as Error)?.message ?? err).slice(0, 200)})`), error: "unreachable", ...(explanation ? { explanation } : {}) };
}

const NAMES: Record<ProbeStep, string> = { botToken: "Bot token: sign in (auth.test)", appToken: "App-level token: open Socket Mode (apps.connections.open)", user: "The user who may use the bot" };

/** Sign in with these tokens and resolve the user. Makes at most three calls; connects no socket; changes nothing. */
export async function probeSlack(input: ProbeInput, opts: { apiBase?: string; fetchImpl?: typeof fetch } = {}): Promise<ProbeResult> {
  const checks: ProbeCheck[] = [];
  const out: ProbeResult = { ok: false, checks };
  const skip = (step: ProbeStep, why: string): void => void checks.push({ step, name: NAMES[step], ok: false, detail: why, skipped: true });
  const web = slackWeb({ bot: input.botToken ?? "", app: input.appToken ?? "" }, opts.fetchImpl ?? fetch, opts.apiBase ?? SLACK_API_BASE);

  // 1. The bot token.
  let botOk = false;
  if (!input.botToken) checks.push({ step: "botToken", name: NAMES.botToken, ok: false, detail: "no bot token is set" });
  else if (!input.botToken.startsWith("xoxb-")) {
    checks.push({ step: "botToken", name: NAMES.botToken, ok: false, detail: "this is not a bot token: a bot token starts with xoxb-", error: "not_allowed_token_type", explanation: explainSlackError("not_allowed_token_type", "botToken") });
  } else {
    try {
      const a = await web.call<{ user?: string; user_id?: string; team?: string; team_id?: string; url?: string }>("auth.test", {});
      out.bot = { name: redact(String(a.user ?? "")), ...(a.user_id ? { id: String(a.user_id) } : {}) };
      out.workspace = { name: redact(String(a.team ?? "")), ...(a.team_id ? { id: String(a.team_id) } : {}), ...(typeof a.url === "string" ? { url: redact(a.url) } : {}) };
      checks.push({ step: "botToken", name: NAMES.botToken, ok: true, detail: `signed in as @${out.bot.name} in ${out.workspace.name}` });
      botOk = true;
    } catch (err) {
      checks.push(failed("botToken", NAMES.botToken, err));
    }
  }

  // 2. The app-level token. Independent of the bot token, so it is tried either way.
  if (!input.appToken) checks.push({ step: "appToken", name: NAMES.appToken, ok: false, detail: "no app-level token is set" });
  else if (!input.appToken.startsWith("xapp-")) {
    checks.push({ step: "appToken", name: NAMES.appToken, ok: false, detail: "this is not an app-level token: an app-level token starts with xapp-", error: "not_allowed_token_type", explanation: explainSlackError("not_allowed_token_type", "appToken") });
  } else {
    try {
      await web.openConnection(); // the address is not connected to: asking for it is the check
      checks.push({ step: "appToken", name: NAMES.appToken, ok: true, detail: "Slack handed out a Socket Mode address (connections:write is there)" });
    } catch (err) {
      checks.push(failed("appToken", NAMES.appToken, err));
    }
  }

  // 3. The user: looked up with the bot token.
  const id = input.userId?.trim();
  const email = input.userEmail?.trim();
  if (!id && !email) checks.push({ step: "user", name: NAMES.user, ok: false, detail: "no user is set: give a member id (U…) or the email of the Slack account" });
  else if (id && !MEMBER_ID_RE.test(id)) checks.push({ step: "user", name: NAMES.user, ok: false, detail: "a member id looks like U012ABCDEF (your profile → ⋮ → Copy member ID)" });
  else if (!id && email && !EMAIL_RE.test(email)) checks.push({ step: "user", name: NAMES.user, ok: false, detail: "that is not an email address" });
  else if (!botOk) skip("user", "not looked up: the bot token has to work first");
  else {
    try {
      if (id) {
        const u = await web.userInfo(id);
        out.user = { id: u.id, ...(u.name ? { name: redact(u.name) } : {}) };
      } else {
        const u = await web.userByEmail(email!);
        out.user = { id: u.id, ...(u.name ? { name: redact(u.name) } : {}) };
      }
      checks.push({ step: "user", name: NAMES.user, ok: true, detail: `${out.user.name ? `${out.user.name} (${out.user.id})` : out.user.id}${id ? "" : ` — found by ${email}`}` });
    } catch (err) {
      checks.push(failed("user", NAMES.user, err));
    }
  }

  out.ok = checks.every((c) => c.ok);
  return out;
}
