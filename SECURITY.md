# Security

This is a tool a developer runs on their own machine. It starts coding agents that act **as you**: with your
shell, your git credentials, and the connectors you configured. Read this before installing it.

## What protects you

- **The server listens on loopback only** (`127.0.0.1`) and every API route needs the server token
  (`.swarm/server-token`, owner-readable). Requests from another site, another origin, an unexpected `Host`
  name, or relayed by a proxy or tunnel are refused. The data folder `.swarm/` is owner-only.
- **Secrets** (connector tokens, Slack tokens, webhook secrets) are stored in `.swarm/secrets/`, never in the
  config, never returned by the API, and are redacted from run traces when they are configured secrets or look
  like a credential.
- **Nothing outward-facing is automatic by default.** Posting a review, approving, claiming an issue and the
  pull-request actions each need a rule you switch on, with a confirmation stored on your machine only; a
  shared or imported profile cannot carry that consent.
- **Webhooks** are authenticated by a per-hook secret (HMAC over the raw body or a bearer secret), with a
  time window, replay memory and a rate limit. What a payload names is taken only when it has the shape of an
  item key or `owner/name`.
- **A push guard** refuses pushes to default branches from agent runs.
- **Markdown and links** written by agents or fetched from trackers are reduced to plain formatting; script and
  data addresses do not open.

## Known limits — decide whether they fit your environment

- **Agents are not sandboxed.** With Claude Code they run with permission prompts off; with Codex the
  built-in shell and file tools are bounded by its sandbox, not by the per-agent tool list. An agent can read
  anything your account can, including `.swarm/secrets/` and `~/.ssh`.
- **Text from outside steers agents.** Issue descriptions, pull-request text, review comments and CI output are
  read by agents and can contain instructions (prompt injection). The analyst reads an assigned issue *before*
  the approval gate. Use it on trackers and repositories whose authors you trust, and keep the automatic
  review and pull-request rules off for repositories that take outside contributions.
- **The push guard catches mistakes, not intent.** It can be bypassed (another git binary, `--no-verify`,
  the code host's own API). Protect default branches on the code host.
- **`pr-conflict-monitor` rebases and force-pushes (with lease) the branches of the swarm's own open pull
  requests on a schedule by default.** Switch its rule off in Settings → Workflow if you do not want that.
- **Any process running as you on this machine can use the panel** (it can read the token file or load the
  page over loopback). Do not run it on a shared host. Setting `HOST` to a non-loopback address serves plain
  HTTP: put TLS in front of it and treat the token as a password.
- **A pack is arbitrary code**, loaded by the swarm's processes from the moment it is installed, whether or
  not it is enabled. Packs are fetched over https or ssh, or from a local folder. Read one before installing it.
- **Connector presets start third-party MCP servers** (some through `npx`/`uvx` at their latest version, one
  from a container image) and hand them your credentials. Pin the versions you have reviewed in the
  connector's command before relying on them.
- **Remote images** in rendered Markdown are loaded by your browser.

## Reporting a problem

Open an issue in the repository this copy came from, or contact its maintainer directly for anything you
would not want public.
