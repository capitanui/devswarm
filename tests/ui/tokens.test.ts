/**
 * Design tokens (UI redesign, build step 2):
 *
 *   1. light and dark declare the same tokens;
 *   2. both pass WCAG contrast: text on every surface 4.5:1, state and kind
 *      text colours 4.5:1, state marks and the focus ring 3:1;
 *   3. the screens' style sheets use tokens only — no colour literal — and
 *      every custom property they read is declared, so the screens written
 *      before the tokens follow the theme too;
 *   4. motion can be switched off (prefers-reduced-motion).
 *
 * This computes contrast from the declared values; it does not look at a
 * rendered page. Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { contrast, parseHex, themeTokens } from "../../ui/client/src/shell/contrast.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = path.join(REPO, "ui/client/src");
const read = (f: string): string => fs.readFileSync(f, "utf8");
const tokensCss = read(path.join(SRC, "shell/tokens.css"));

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

same([contrast("#000000", "#ffffff"), contrast("#fff", "#fff"), Math.round(contrast("#777777", "#ffffff") * 100) / 100], [21, 1, 4.48], "the contrast formula (WCAG 2.x)");
same([parseHex("#abc"), parseHex("rgb(1 2 3)")], [[170, 187, 204], null], "hex colours are read; anything else is not");

const light = themeTokens(tokensCss, "light");
const dark = themeTokens(tokensCss, "dark");
ok(Object.keys(light).length >= 40, `the light theme declares its tokens (${Object.keys(light).length})`);
same(Object.keys(dark).sort(), Object.keys(light).sort(), "light and dark declare the same tokens");

const SURFACES = ["--color-bg", "--color-surface", "--color-surface-raised", "--color-surface-hover", "--color-surface-sunken"];
const TEXT = ["--color-text", "--color-text-muted", "--color-text-faint", "--color-accent-fg"];
const STATES = ["ok", "warn", "error", "info", "neutral", "running", "waiting"];
const KINDS = ["llm", "tool", "subagent", "human", "annotation", "run"];

for (const [name, t] of [["light", light], ["dark", dark]] as const) {
  const failures: string[] = [];
  const need = (fg: string, bg: string, min: number): void => {
    checks++;
    const c = contrast(t[fg], t[bg]);
    if (!(c >= min)) failures.push(`${fg} on ${bg}: ${Number.isNaN(c) ? "not a colour" : c.toFixed(2)} < ${min}`);
  };
  for (const bg of SURFACES) {
    for (const fg of TEXT) need(fg, bg, 4.5);
    for (const s of STATES) need(`--state-${s}-fg`, bg, 4.5);
    for (const k of KINDS) need(`--kind-${k}`, bg, 4.5);
  }
  // Marks (dots, bars, the focus ring, control borders) against the surfaces they sit on.
  for (const bg of ["--color-bg", "--color-surface", "--color-surface-raised"]) {
    for (const s of STATES) need(`--state-${s}`, bg, 3);
    need("--color-accent-strong", bg, 3);
    // Chart series are marks (lines, bars, dots), always next to a label.
    for (const n of [1, 2, 3]) need(`--series-${n}`, bg, 3);
  }
  // Text on filled controls and on the selected row.
  need("--color-on-accent", "--color-accent-strong", 4.5);
  need("--color-accent-fg", "--color-accent-soft", 4.5);
  need("--color-text", "--color-accent-soft", 4.5);
  need("--color-on-bright", "--state-warn", 4.5);
  same(failures, [], `the ${name} theme passes contrast`);
  ok(t["color-scheme"] === undefined && new RegExp(`:root\\[data-theme="${name}"\\] \\{\\s*color-scheme: ${name};`).test(tokensCss), `the ${name} theme sets the browser's colour scheme (form controls, scrollbars)`);
}
ok(contrast(light["--color-bg"], "#ffffff") < contrast(dark["--color-bg"], "#ffffff"), "dark is the dark one");

// Scale tokens exist once, for both themes.
for (const t of ["--fs-xs", "--fs-base", "--fs-2xl", "--lh-base", "--space-1", "--space-7", "--radius-sm", "--radius", "--radius-pill", "--motion-fast", "--font-ui", "--font-mono"]) ok(new RegExp(`\\n  ${t}: `).test(tokensCss), `scale token ${t}`);
for (const t of ["--elev-1", "--elev-2", "--elev-3", "--focus-ring", "--overlay"]) ok(light[t] && dark[t], `elevation token ${t} in both themes`);

// The screens' style sheets: tokens only, and only declared ones.
const declared = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
// … or set by a component on its own element (a column's accent, an agent's hue).
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".tsx") ? [path.join(dir, e.name)] : []));
for (const f of walk(SRC)) for (const m of read(f).matchAll(/["'](--[a-z0-9-]+)["']/gi)) declared.add(m[1]);
// Every style sheet of the client but the tokens themselves: none is left out by name.
const walkCss = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walkCss(path.join(dir, e.name)) : e.name.endsWith(".css") ? [path.join(dir, e.name)] : []));
const sheets = walkCss(SRC).filter((f) => f !== path.join(SRC, "shell/tokens.css")).sort();
for (const f of ["styles.css", "shell/shell.css", "settings/settings.css", "cost/cost.css"]) ok(sheets.includes(path.join(SRC, f)), `${f} is one of the sheets checked`);
const packs = path.join(REPO, "packs");
if (fs.existsSync(packs)) for (const p of fs.readdirSync(packs)) for (const f of fs.existsSync(path.join(packs, p, "client")) ? fs.readdirSync(path.join(packs, p, "client")) : []) if (f.endsWith(".css")) sheets.push(path.join(packs, p, "client", f));
for (const file of sheets) {
  const css = read(file).replace(/\/\*[\s\S]*?\*\//g, "");
  const rel = path.relative(REPO, file);
  same(css.match(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\((?!var\()[^)]*\)/g) ?? [], [], `${rel} has no colour literal`);
  const local = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
  const used = [...new Set([...css.matchAll(/var\(\s*(--[a-z0-9-]+)\s*\)/gi)].map((m) => m[1]))];
  same(used.filter((v) => !declared.has(v) && !local.has(v)), [], `${rel} reads only custom properties that are declared`);
}
ok(!/^\s*:root\s*\{/m.test(read(path.join(SRC, "styles.css")).replace(/\/\*[\s\S]*?\*\//g, "")), "the screens' style sheet no longer declares a palette of its own");

// Order: tokens first, the shell last; the theme is applied before the first render.
const main = read(path.join(SRC, "main.tsx"));
ok(main.indexOf("./shell/tokens.css") < main.indexOf("./styles.css") && main.indexOf("./styles.css") < main.indexOf("./shell/shell.css"), "tokens load before the screens' styles, the shell's after");
ok(main.indexOf("initTheme()") > 0 && main.indexOf("initTheme()") < main.indexOf("createRoot("), "the theme is applied before the first render");
ok(/<meta name="color-scheme" content="light dark"/.test(read(path.join(REPO, "ui/client/index.html"))), "the page allows both colour schemes");

// Motion.
ok(/@media \(prefers-reduced-motion: reduce\)[\s\S]*animation-duration: 0\.01ms !important;[\s\S]*transition-duration: 0\.01ms !important;/.test(tokensCss), "prefers-reduced-motion switches animations and transitions off");
ok(/:focus-visible\s*\{[^}]*outline: 2px solid var\(--color-accent-strong\)/.test(read(path.join(SRC, "shell/shell.css"))), "keyboard focus has a visible indicator");

console.log(`ui tokens: ok — ${checks} checks`);
