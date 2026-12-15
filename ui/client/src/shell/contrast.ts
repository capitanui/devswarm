/**
 * WCAG contrast between two colours, and the design tokens of a theme read
 * from the tokens style sheet. Used to check that both themes are readable
 * (tests/ui/tokens.test.ts); no DOM is needed.
 */

/** `#rgb` or `#rrggbb` → [r, g, b] in 0..255, or null for anything else. */
export function parseHex(color: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].replace(/./g, (c) => c + c) : m[1];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** Relative luminance (WCAG 2.x). */
export function luminance([r, g, b]: [number, number, number]): number {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Contrast ratio of two hex colours, 1..21. NaN when either is not a hex colour. */
export function contrast(a: string, b: string): number {
  const pa = parseHex(a);
  const pb = parseHex(b);
  if (!pa || !pb) return NaN;
  const la = luminance(pa);
  const lb = luminance(pb);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** The custom properties declared for a theme in the tokens style sheet (`:root[data-theme="<theme>"] { … }`). */
export function themeTokens(css: string, theme: "light" | "dark"): Record<string, string> {
  const out: Record<string, string> = {};
  const blocks = css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g);
  for (const [, selector, body] of blocks) {
    if (!selector.split(",").some((s) => s.trim() === `:root[data-theme="${theme}"]`)) continue;
    for (const [, name, value] of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) out[name] = value.trim();
  }
  return out;
}
