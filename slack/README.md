# Swarm Slack app

Run the swarm from your phone. The bot DMs you when something needs you: questions, approvals, sign-offs, failed features, PR alerts, review requests and review drafts that are ready. You act on them with buttons, and `/swarm` gives you status and lists.

- **No dependencies.** It uses Node's built-in `WebSocket` and `fetch` (Node 22+; 24 recommended).
- **Socket Mode.** The bot makes outbound connections only, to Slack and to your local swarm server. It needs no public URL and opens no listening port.
- **Same guards as the web UI.** Every action goes through the swarm's local API (`http://127.0.0.1:7717` by default; `SWARM_API` or `HOST`/`PORT` change it), authenticated with the server's token from `.swarm/server-token` (or `SWARM_API_TOKEN`). The server still enforces every rule: approving is blocked while a blocker/major finding is selected, stale drafts are refused, and jobs run one at a time. The bot never calls the code host, the tracker or any other service itself, and never starts agents.
- **Only you can use it.** Slash commands and clicks from any other Slack user are refused or dropped. The bot posts only in its DM with you.
- **Confirm first.** Every button that changes something shows a confirmation dialog. Posting a review opens a preview of *exactly* what will be posted, with the same wording as the web UI. Only its **Approve on the code host** / **Post on the code host** button posts.

## Setup (about 5 minutes)

Everything is done in the control panel: **Settings → Modules**, switch **Slack bot** on, then **Settings → Slack**. (The setup wizard offers the same form as its last, optional step.) The page walks through these steps:

1. **Create the app.** Go to https://api.slack.com/apps → **Create New App** → **From an app manifest** → pick your workspace. Switch the format tab to **JSON** and paste the manifest — the page shows it with a **Copy Manifest** button (it is [`manifest.json`](manifest.json)) — then click **Create**. JSON is safer than YAML here: pasting YAML often loses its indentation and Slack then rejects `app_home` / `bot_user` / `slash_commands` as "invalid additional property". [`manifest.yml`](manifest.yml) has the same content.
   - Some company workspaces need an admin to approve new apps. If you see "Request to install", ask your Slack admin.
2. **App-level token (Socket Mode).** Go to **Basic Information** → **App-Level Tokens** → **Generate Token and Scopes**. Name it `socket`, add the scope **`connections:write`**, and generate. Copy the `xapp-…` token.
3. **Install.** Go to **Install App** → **Install to Workspace** → **Allow**. Copy the **Bot User OAuth Token** (`xoxb-…`).
4. **Enter them.** Paste the two tokens into **Bot token** and **App-level token**, and put your Slack member id (your Slack profile → ⋮ → *Copy member ID*) or the email of your Slack account into **Who may use the bot**.
5. **Test** (optional, stores nothing). The server signs in to Slack with what you typed — or with what is stored, if you typed nothing — and reports the bot's name, the workspace and the user it found. If Slack refuses, you get Slack's own error code and what it means: `invalid_auth` (a mistyped or regenerated token), `not_allowed_token_type` (the two tokens are swapped), `missing_scope` (the app-level token lacks `connections:write`, or the app lacks `users:read` / `users:read.email`), `users_not_found` (no member has that email).
6. **Save.** With `npm start` running, the bot starts within a few seconds — nothing is restarted. The status line on the page (and the module's row under Settings → Modules) shows whether the bot's process runs, whether its socket is connected, when the last event arrived and the last error.
   - On its first pass the bot only records what already exists, so it doesn't flood you.
   - After that, new events are DMed within about 20 seconds.
7. In Slack, open the **Swarm** app (or whatever you named it) (under *Apps*) and type `/swarm help`.

### Where the settings are kept

- The two tokens go into the swarm's secret store, like a connector's secret: one file each under `.swarm/secrets/` (`slack-bot`, `slack-app`), readable by you only. They are never written to the config file, never returned by the API (the page shows only *whether* a value is stored), and taken out of logs and run traces. The audit log records that they were set, not their values.
- The config holds the rest, in this machine's `.swarm/config.local.json`:
  ```json
  "slack": { "user": { "id": "U012ABCDEF" }, "botToken": "${secret:slack-bot}", "appToken": "${secret:slack-app}" }
  ```
  `user` takes `id` or `email`. `botToken` and `appToken` accept only a `${secret:NAME}` reference; a token written there is refused.
- The bot reads these settings itself, every few seconds. **A change takes effect without a restart:** save a new token and the running bot signs in again; switch the module off and it stops; switch it on and `npm start` starts it. A bot that is running before its settings are complete waits for them. If Slack refuses a token, the bot stays up, shows the error in its status and signs in once the token is replaced. If the bot's process dies, `npm start` starts it again after a few seconds (waiting longer, up to a minute, while it keeps dying right after its start).

### Alternatives: environment variables, or a `slack/.env` file

Each setting is looked up in this order, on its own: the **environment**, then the **settings** above, then a **`slack/.env`** file in the checkout.

| Setting | Environment variable |
|---|---|
| Bot token | `SLACK_BOT_TOKEN` |
| App-level token | `SLACK_APP_TOKEN` |
| Who may use the bot | `SLACK_USER_ID` or `SLACK_USER_EMAIL` |

- A variable that is set wins over what is stored, and Settings → Slack marks that setting as **set by the environment**. Both the server and the bot have to see the variable (with `npm start` they do).
- `slack/.env` is how the bot was configured before the Settings page, and it still works: `cp slack/.env.example slack/.env` (gitignored) and fill it in. Settings → Slack shows that the file exists and offers **Import slack/.env**: the file's tokens go into the secret store and its user into the config. The import does not change or delete the file; afterwards it is no longer needed and can be removed (the page says if it also sets something that is not a Slack setting, such as `SWARM_API`). Once everything the file sets for Slack is stored with the same values, the page stops offering the import and only says the file can be removed.

### Running it

- `npm start` starts the bot when the module is on and its settings are complete, and prints one line saying what is missing otherwise (`slack not started — missing: …`). It keeps watching: the bot is started when the settings become complete and stopped when the module is switched off. `--no-slack` (or `SLACK=0 npm start`) skips it.
- By hand, with the UI server running (`npm run ui:server`): `npm run slack`. You should see `signed in as @swarm …` and `socket: hello`. Without `npm start` nothing starts the bot for you: Settings → Slack then says to run this command.
- To keep it running in the background: `nohup npm run slack > .swarm/logs/slack.log 2>&1 &`. Stop it with `kill <its pid>`.

## What you get

| DM | Buttons |
|---|---|
| ❓ Questions to answer | **Answer** opens a form with one field per open question |
| ✅ Analysis ready | **Approve** (confirm) · **Reject** (form with a note) · Open In the tracker |
| 🎯 Tested, needs sign-off | **Sign Off** (confirm) · **Reject** |
| ❌ Failed / ⛔ Blocked | **Retry** (confirm) |
| PR: ✅ ready to merge · ❌ checks failed · ⚠ conflicts · ✋ changes requested · ⏸ auto-update paused | **Fix Checks** / **Rebase** / **Address Review** / **Update Branch** as relevant (confirm) · Open PR |
| 👀 Review requested from you | **Run Review** (confirm; writes a draft only) |
| 📥 Team review requests (at most one digest every 2h) | use `/swarm reviews` |
| 🔍 Review draft ready (verdict, summary, up to 8 findings) | **Approve** / **Approve With N Comments** (hidden while a blocker/major is selected) · **Post Comments** · **Request Changes**. Each opens the exact preview, and Submit posts. The message updates once the review is on the code host. |

After you press a button, the message replaces its buttons with the result, e.g. "✓ Approved by you 09:41". If the server refuses (for example a 409: the gate was already decided, or the draft went stale), the reason appears under the buttons.

Selecting or deselecting findings and editing their text is done in the web UI. The preview always shows the current selection, and Submit is refused if the selection changed after the preview opened.

### App Home (buttons, no typing needed)

Open the app in Slack and choose the **Home** tab. It's a live dashboard, useful when your workspace turns off typing to apps ("Sending messages to this app has been turned off"):

- **Top row:** a status line (needs you, agents running, today's cost), then **Refresh** and **Mute 1h / Unmute**. With the matching module on (see below) it also counts open PRs and review requests and has **Refresh From Tracker**, **Check PRs** and **Check Reviews**.
- **Needs You:** Answer, Approve, Sign Off, Reject and Retry.
- **Reviews** (module Review requests): requests from you first, then the team's (bots left out), with Run Review. Ready drafts show their verdict and Approve / Post Comments / Request Changes, which open the same exact-preview window as in the DMs.
- **Pull Requests** (module My pull requests): most urgent first. Shows a Ready To Merge badge and Fix Checks / Rebase / Address Review / Update Branch / Open PR.
- **Agents:** what's running now and for how long, plus the cost in the last 24h.

The buttons are the same as in the DMs, with the same confirmations and server-side checks. After a click, Home refreshes and shows the result at the top (e.g. "✓ Approved by you 09:41 · PROJ-92", or the server's reason). Home also refreshes itself when something changes, at most every 30 seconds. Long lists end with "+N more — Open In Panel".

### `/swarm` commands (replies only you can see)

`help` · `status` · `inbox` · `prs` · `reviews` · `review <owner/repo#n | repo#n>` · `trigger <KEY>` · `refresh` · `mute [1h|4h|30m|off]` · `automation [pause|resume]`

### Automation

- `/swarm automation` says whether automation is running and what is paused;
  `/swarm automation pause` stops every automatic start and decision of the
  swarm at once (the same switch as in Settings → Workflow and the Inbox
  header), `/swarm automation resume` lets them go on. What you start
  yourself is never paused.
- When a rule decided something for you (approved a gate, posted a review),
  it is in the Inbox under "Done automatically"; a rule that paused itself
  after repeated failures is DMed to you like any other Inbox item.

**Starting a rule from Slack.** A rule with the trigger `slack`
(Settings → Workflow → the node → Trigger → Slack) is started by:

- a **`/swarm` argument** (`command`): with `command: "sync"`, `/swarm sync`
  starts it, and what follows the word is passed on as the item
  (`/swarm review-now acme/app#12`). This needs nothing beyond the manifest
  as it is. A built-in command of the same name wins.
- a **message** that matches a `pattern` (a regular expression, case
  ignored; its first group, if any, names the item) in your DM with the bot
  (`channel` empty or `dm`) or in a channel (`channel`: its id).

Only messages and commands from the one member the bot answers to are passed
on — anybody else's are dropped by the bot and refused by the server — and
only while the Slack bot module is on. The bot replies in your DM with what
it started, or why it did not (paused, a limit, dry run).

**Reading messages needs scopes the default manifest does not ask for.** The
bot by default cannot read any message. To use message patterns, add to the
manifest and reinstall the app:

| For | `oauth_config.scopes.bot` | `settings.event_subscriptions.bot_events` |
| --- | --- | --- |
| messages in your DM with the bot | `im:history` | `message.im` |
| messages in a public channel (invite the bot to it) | `channels:history` | `message.channels` |
| messages in a private channel (invite the bot to it) | `groups:history` | `message.groups` |

Add only what you use. The bot reports the scopes it was granted when it
connects; a rule whose trigger needs one that is missing says so in the
editor ("the bot cannot read direct messages: add the scope im:history …")
and does not fire. Slash-command triggers need none of this.

### Optional modules

The team backlog, your pull requests and review requests are optional modules of the swarm (Settings → Modules), off on a fresh install. The bot asks the server which of them it runs and offers only those: with a module off, Home has no button, count or list for it, `/swarm help` and `/swarm status` leave it out, its DMs are not sent, and `/swarm prs`, `/swarm reviews` or `/swarm review` answer that the module is switched off. Questions, approvals, sign-offs, failures and `trigger` belong to the lifecycle and are always there.

## Files

- `index.ts` — entry: reads the settings (and again every few seconds), resolves you, starts the socket and the 20s poller, reports its status to the server
- `settings.ts` — where each setting comes from: the environment, the swarm's config and secret store, a legacy `slack/.env`
- `env.ts` — the settings plus the address and token of the local swarm server
- `probe.ts` — the Test button: sign in, open Socket Mode, find the user; what Slack's error codes mean
- `ready.ts` — tells the start script whether the bot can be started, and what is missing
- `socket.ts` — Socket Mode client: acks within 3s, de-duplicates retries, handles `disconnect` refresh, reconnects with backoff
- `slackApi.ts` — Slack Web API over `fetch` (`chat.postMessage`, `chat.update`, `chat.postEphemeral`, `conversations.open`, `views.open`, `users.lookupByEmail`, `users.info`, `auth.test`, `apps.connections.open`)
- `api.ts` — client for the swarm's local API
- `blocks.ts` — Block Kit builders (pure)
- `handlers.ts` — `/swarm`, `app_home_opened`, buttons and modal submissions, with the authorization check
- `home.ts` — the App Home dashboard (builder plus debounced `views.publish`)
- `notifier.ts` — what's new → DMs; state in `.swarm/slack/state.json`
- `selftest.ts` — offline tests plus a read-only live render

## Testing without Slack

```bash
npx tsx slack/selftest.ts            # offline checks + render every message from your real local data
npx tsx slack/selftest.ts --print    # …and print the Block Kit JSON (paste into https://app.slack.com/block-kit-builder)
npx tsx slack/selftest.ts --offline  # fakes only, no local server needed
```

The live part only sends GET requests to the local server. Its API client throws on any POST.

`npm test` also runs the bot as a real process against a local stand-in for Slack (`tests/fake-slack.ts`: the Web API over HTTP and a Socket Mode WebSocket, on a loopback port) — see `tests/slack.test.ts`.

### Variables for tests only

| Variable | What it does |
|---|---|
| `SWARM_SLACK_API_BASE` | **Test-only.** The address of the Slack Web API, instead of `https://slack.com/api`. It exists so that tests can point the bot and the Test button at a local stand-in, and it accepts nothing but a loopback `http://` address (`127.0.0.1`, `localhost`, `[::1]`); anything else is refused. Never set it in a real installation: Settings → Slack shows a warning while it is set. |
| `SWARM_SLACK_ENV_FILE` | The legacy file to read instead of `slack/.env` in the checkout. |
| `SWARM_SLACK_WATCH_MS`, `SWARM_SLACK_HEARTBEAT_MS` | How often the bot re-reads its settings (default 5 s) and reports its status (default 10 s). |

## Security notes

- Tokens live only in the swarm's secret store (`.swarm/secrets/`, mode 0600, never committed), the environment, or a legacy `slack/.env` (gitignored). The API never returns them, the config holds only references to them, and the audit log records that they were set, never their values. The bot's and the server's logs pass through a redactor, and run traces take stored secrets out, so tokens are never printed.
- The Test button sends the tokens to Slack only (`auth.test`, `apps.connections.open`, `users.info` / `users.lookupByEmail`), and stores nothing.
- The status the bot reports to the server (running, connected, last event, last error) carries no token, and is accepted only with the server's own API token.
- The bot posts only into its DM with you. With the manifest as shipped it has no message-reading scopes and subscribes to no message events; the optional scopes for message triggers (see *Automation*) let it receive messages, of which it passes on only yours, and only to rules you set up.
- To revoke: delete or reinstall the app at api.slack.com/apps, or regenerate the tokens there.
