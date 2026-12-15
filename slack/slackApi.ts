/**
 * Slack Web API over fetch (no SDK). Only the handful of methods the bot uses.
 * Errors carry the method + Slack error code only — never the token.
 */
import { SLACK_API_BASE, redact } from "./settings.js";

export type Block = Record<string, unknown>;

export class SlackError extends Error {
  constructor(
    public method: string,
    public code: string,
    /** For `missing_scope`: the scope the call needed, as Slack names it. A scope name, never a credential. */
    public needed?: string,
  ) {
    super(`slack ${method} failed: ${code}`);
  }
}

/** A scope list as Slack sends it ("chat:write,users:read"): scope names only, cut short. */
const scopes = (v: unknown): string | undefined => (typeof v === "string" && /^[a-z:.,_\s-]{1,200}$/i.test(v) ? v : undefined);

export interface SlackWeb {
  call<T = any>(method: string, body: Record<string, unknown>, token?: "bot" | "app"): Promise<T>;
  /** The scopes Slack says the bot token has (the `x-oauth-scopes` header of its answers); undefined until a call was answered with them. */
  scopes(): string[] | undefined;
  postMessage(channel: string, text: string, blocks?: Block[]): Promise<{ channel: string; ts: string }>;
  update(channel: string, ts: string, text: string, blocks?: Block[]): Promise<void>;
  postEphemeral(channel: string, user: string, text: string, blocks?: Block[]): Promise<void>;
  openDm(user: string): Promise<string>;
  openView(triggerId: string, view: Block): Promise<void>;
  /** Publish a user's App Home tab. */
  publishView(userId: string, view: Block): Promise<void>;
  lookupByEmail(email: string): Promise<string>;
  /** The same lookup, with who it is: the Test button names the person it found. */
  userByEmail(email: string): Promise<{ id: string; name: string }>;
  /** A member of the workspace by id: who it is (needs users:read). */
  userInfo(userId: string): Promise<{ id: string; name: string }>;
  openConnection(): Promise<string>;
  /** Reply through an interaction/command response_url (ephemeral to the user). */
  respond(responseUrl: string, body: Record<string, unknown>): Promise<void>;
}

/** `apiBase` is https://slack.com/api; only a test points it elsewhere (settings.ts TEST_API_BASE_ENV). */
export function slackWeb(tokens: { bot: string; app: string }, fetchImpl: typeof fetch = fetch, apiBase: string = SLACK_API_BASE): SlackWeb {
  let granted: string[] | undefined;
  async function call<T>(method: string, body: Record<string, unknown>, token: "bot" | "app" = "bot"): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetchImpl(`${apiBase}/${method}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token === "bot" ? tokens.bot : tokens.app}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(body),
      });
      if (res.status === 429) {
        const wait = Number(res.headers.get("retry-after") ?? "1");
        await new Promise((r) => setTimeout(r, Math.min(wait, 30) * 1000));
        continue;
      }
      const header = token === "bot" ? res.headers.get("x-oauth-scopes") : null;
      if (header) granted = header.split(",").map((x) => x.trim()).filter((x) => /^[a-z:._-]{1,60}$/.test(x));
      const json = (await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }))) as any;
      if (!json.ok) throw new SlackError(method, redact(String(json.error ?? `http_${res.status}`)), scopes(json.needed));
      return json as T;
    }
    throw new SlackError(method, "rate_limited");
  }

  return {
    call,
    scopes: () => granted,
    async postMessage(channel, text, blocks) {
      const r = await call<{ channel: string; ts: string }>("chat.postMessage", { channel, text, blocks, unfurl_links: false });
      return { channel: r.channel, ts: r.ts };
    },
    async update(channel, ts, text, blocks) {
      await call("chat.update", { channel, ts, text, blocks: blocks ?? [] });
    },
    async postEphemeral(channel, user, text, blocks) {
      await call("chat.postEphemeral", { channel, user, text, blocks });
    },
    async openDm(user) {
      const r = await call<{ channel: { id: string } }>("conversations.open", { users: user });
      return r.channel.id;
    },
    async openView(triggerId, view) {
      await call("views.open", { trigger_id: triggerId, view });
    },
    async publishView(userId, view) {
      await call("views.publish", { user_id: userId, view });
    },
    async lookupByEmail(email) {
      return (await this.userByEmail(email)).id;
    },
    async userByEmail(email) {
      // users.lookupByEmail takes form/query params, not JSON.
      const res = await fetchImpl(`${apiBase}/users.lookupByEmail?email=${encodeURIComponent(email)}`, {
        headers: { Authorization: `Bearer ${tokens.bot}` },
      });
      const json = (await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }))) as any;
      if (!json.ok) throw new SlackError("users.lookupByEmail", redact(String(json.error ?? `http_${res.status}`)), scopes(json.needed));
      return { id: String(json.user.id), name: String(json.user?.real_name || json.user?.name || "") };
    },
    async userInfo(userId) {
      // users.info takes form/query params, not JSON.
      const res = await fetchImpl(`${apiBase}/users.info?user=${encodeURIComponent(userId)}`, { headers: { Authorization: `Bearer ${tokens.bot}` } });
      const json = (await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }))) as any;
      if (!json.ok) throw new SlackError("users.info", redact(String(json.error ?? `http_${res.status}`)), scopes(json.needed));
      return { id: String(json.user?.id ?? userId), name: String(json.user?.real_name || json.user?.name || "") };
    },
    async openConnection() {
      const r = await call<{ url: string }>("apps.connections.open", {}, "app");
      return r.url;
    },
    async respond(responseUrl, body) {
      if (!/^https:\/\/hooks\.slack\.com\//.test(responseUrl)) throw new SlackError("response_url", "unexpected_host");
      const res = await fetchImpl(responseUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new SlackError("response_url", `http_${res.status}`);
    },
  };
}
