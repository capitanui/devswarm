# packs/

Packs installed in this checkout live here, one directory each. A pack holds
what is specific to one company or one installation — agents, prompt
fragments, connector presets, optional modules with their own server routes
and tabs — so that none of it has to be in the core.

Nothing in this directory is tracked except this file: a pack is its own
repository (or your own directory), and `index.ts`, the list of the packs
installed here, is generated.

## Install a pack

```bash
npx tsx engine/cli.ts pack add <git URL | local folder>   # clones or copies it here, checks it, says what it brings
npm start                                                  # builds what is needed, starts
```

(or **Settings → Modules → Install pack**; by hand: `git clone <repository> packs/<name>` or
`cp -R <folder> packs/<name>`, then `npm start`, which rewrites `packs/index.ts`).

A pack is code that runs inside the swarm server with your credentials: install one only from
a source you trust.

Then enable it for your installation: **Settings → Modules → Packs**, or
`"packs": ["<name>"]` in `.swarm/config.json`, and switch on the modules you
want. An installed pack does nothing until it is enabled.

The directory has to be a real one (a clone or a copy), not a symbolic link:
a pack's code imports the core by relative path.

## Remove a pack

Take it out of `packs` in the config, then `npx tsx engine/cli.ts pack remove <name>` (or delete
`packs/<name>/`), and start again.

## Write one

`docs/PACKS.md` describes the format and walks through the example in
`examples/packs/hello-world` ("Build your first module"):

```bash
npx tsx engine/cli.ts pack add examples/packs/hello-world
npm start
```
