# UI style guide

One look and feel across every tab. When in doubt, follow this file; if
something isn't covered, follow Apple HIG / Microsoft Fluent conventions,
which this guide is based on.

## Capitalization

**Title Case for UI chrome**: anything that names or labels part of the
interface.
- Tab names: **Board · Team Backlog · My Pull Requests · Agents**
- Page and section headings, dialog and drawer titles
- Buttons and menu items: **View Log**, **Close PR**, **Start Reviewing**, **Check PRs**
- Table column headers, form labels, filter labels
- Pills, badges and status chips: **Ready To Merge**, **Awaiting Answers**, **Needs You**

Rule: capitalize every word except short articles, conjunctions and
prepositions (a, an, the, and, or, for, of, on, in, to, by, with, at, from),
unless it's the first or last word. "Refresh From Linear" is the exception we
keep, because it reads as a command.

**Sentence case for running text**: descriptions, tooltips, toast messages,
empty states, help and error text, notes. Example: *"No agents running. Press
Trigger on a card to start one."*

**Always as-is:** acronyms in capitals (PR, PRs, CI, API, SQL, URL, ID),
product names (Linear, GitHub, Grafana, Kibana), issue keys
(PROJ-92), repo and PR ids (app#1336), file paths, queries and code.

## Agent names

- Every agent is shown by its **one-word PascalCase name**: `FeatureAnalyst`,
  `PrDoctor`, `TrackerSync`, `MyPrsSync`, `PrReviewer`. Use the server's
  `agentName`; never show raw ids like `pr-doctor` or `step:PROJ-1`.
- A run is shown as **agent name** (primary) + **action** (`label`, Title Case,
  secondary) + **target chip** (the work item, the pull request, or a module's item). Don't repeat the
  agent or target inside the action text.
- Render agent names in the monospace stack, so they read as a stable
  identifier.

## Typography

Use the CSS tokens below and nothing else. No ad-hoc `font-size`,
`font-weight` or `font-family` values in components.

| Token | Size | Use |
|---|---|---|
| `--fs-xs` | 11px | meta lines, timestamps, table header labels (uppercase, +0.04em tracking) |
| `--fs-sm` | 12px | chips, pills, secondary text, table cells in dense tables |
| `--fs-base` | 14px | body text, buttons, inputs, table cells |
| `--fs-md` | 15px | card titles, row titles |
| `--fs-lg` | 17px | section headings |
| `--fs-xl` | 20px | drawer and page titles |
| `--fs-2xl` | 24px | stat tile values |

- Weights: 400 for text, 600 for labels, titles and buttons, 700 only for stat
  values and the attention count. Nothing else.
- Families: `--font-ui` (one system sans stack) for everything, and
  `--font-mono` for keys, ids, agent names, branches, queries, code and paths.
- Numbers in tables, stat tiles and durations use
  `font-variant-numeric: tabular-nums`.
- Line height: 1.45 for body text, 1.2 for titles and stat values.

## Formats

- Time ago: `3m ago`, `2h ago`, `5d ago`; durations `1m 07s`. Absolute
  timestamps go in tooltips.
- Money: `$0.53`, `<$0.01`; tokens: `340K`, `1.2M`.
- Status words use the same vocabulary everywhere: Running, Done, Failed,
  Stopped, Needs You, Paused.
