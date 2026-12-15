# packs/

The packs of this checkout live here, one directory each. A pack holds what
is specific to one company or one installation — agents, prompt fragments,
connector presets, optional modules with their own server routes and tabs —
so that none of it has to be in the core.

**Every directory here that has a `pack.ts` is found by itself**: after the
next start it is listed under **Settings → Modules → Packs** and by
`npx tsx engine/cli.ts pack list`, with what it brings and where it came
from. There is nothing to register. A pack that is found does nothing until
it is enabled.

| Here | What it is | In git |
|---|---|---|
| `hello-world/` | The demo pack: one module with one of everything. Shipped with the swarm, enabled nowhere. | tracked |
| `<name>/` | A pack you installed, cloned or created here. | ignored — its own repository, or tracked with one more line in `.gitignore`: `!/packs/<name>/` |
| `index.ts` | The list of the packs found here. Generated before every typecheck, test, build and start. | ignored |
| `README.md` | This file. | tracked |

## Start a pack of your own: copy the demo

```bash
npx tsx engine/cli.ts pack new <name>      # packs/<name>: the demo pack under names derived from <name>
```

It prints what it renamed and what to do next. `docs/PACKS.md` describes the
format and walks through the demo pack ("Build your first module").

## Install a pack that exists

```bash
npx tsx engine/cli.ts pack add <git URL | local folder>   # clones or copies it here, checks it, says what it brings
npm start                                                  # builds what is needed, starts
```

(or **Settings → Modules → Install pack**; by hand: `git clone <repository> packs/<name>` or
`cp -R <folder> packs/<name>`, then `npm start`, which rewrites `packs/index.ts`).

A pack is code that runs inside the swarm server with your credentials: install one only from
a source you trust.

## Enable a pack

**Settings → Modules → Packs**, or `"packs": ["<name>"]` in
`.swarm/config.json`, and switch on the modules you want; then restart. To
see one work, enable `hello-world` and its **Greeting** module.

The directory has to be a real one (a clone or a copy), not a symbolic link:
a pack's code imports the core by relative path.

## Remove a pack

Take it out of `packs` in the config, then `npx tsx engine/cli.ts pack remove <name>` (or delete
`packs/<name>/`), and start again.
