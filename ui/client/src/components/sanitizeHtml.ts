/**
 * HTML made from Markdown, reduced to what Markdown can mean: headings,
 * paragraphs, lists, tables, code, emphasis, links and images. The result
 * holds only tags written out here, with only the attributes listed here;
 * everything else in the input — a tag that is not listed, a tag that is
 * not well formed, a comment — comes out as text or not at all. A link or
 * an image address is kept only when it is http(s), mailto (links) or
 * relative.
 *
 * The content comes from agents, tools and error messages: it is not
 * trusted, and nothing in it may act (a form, a base address, a refresh, a
 * script address).
 */
const TAGS: Readonly<Record<string, readonly string[]>> = {
  p: [],
  br: [],
  hr: [],
  h1: [],
  h2: [],
  h3: [],
  h4: [],
  h5: [],
  h6: [],
  strong: [],
  b: [],
  em: [],
  i: [],
  del: [],
  s: [],
  sub: [],
  sup: [],
  kbd: [],
  code: ["class"],
  pre: ["class"],
  blockquote: [],
  ul: [],
  ol: ["start"],
  li: [],
  a: ["href", "title"],
  img: ["src", "alt", "title", "width", "height"],
  table: [],
  thead: [],
  tbody: [],
  tr: [],
  th: ["align", "colspan", "rowspan"],
  td: ["align", "colspan", "rowspan"],
  input: ["type", "checked", "disabled"],
  details: [],
  summary: [],
};
const VOID: ReadonlySet<string> = new Set(["br", "hr", "img", "input"]);

const TAG = /<!--[\s\S]*?-->|<(\/?)([A-Za-z][A-Za-z0-9-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/g;
const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

const text = (s: string): string => s.replace(/</g, "&lt;").replace(/>/g, "&gt;");
const attr = (s: string): string => s.replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Whether an address may be linked to (or, for an image, loaded). */
export function safeUrl(value: string, link: boolean): boolean {
  // The part a scheme would be in. A character reference there could spell one: such an address is not kept.
  // Without the characters a browser skips in a scheme: spaces, controls, zero-width marks.
  const skipped = (c: number): boolean => c <= 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || c === 0x2028 || c === 0x2029 || c === 0xfeff;
  const v = [...value].filter((ch) => !skipped(ch.charCodeAt(0))).join("");
  const head = v.split(/[/?#]/, 1)[0];
  if (!/[:&]/.test(head)) return true;
  return link ? /^(https?|mailto):$/i.test(head.slice(0, head.indexOf(":") + 1)) && !head.includes("&") : /^https?:$/i.test(head) && !head.includes("&");
}

function attributes(tag: string, raw: string): string {
  const allowed = TAGS[tag];
  let out = "";
  const seen = new Set<string>();
  ATTR.lastIndex = 0;
  for (let m = ATTR.exec(raw); m; m = ATTR.exec(raw)) {
    const name = m[1].toLowerCase();
    const value = m[2] ?? m[3] ?? m[4] ?? "";
    if (!allowed.includes(name) || seen.has(name)) continue;
    if ((name === "href" || name === "src") && !safeUrl(value, name === "href")) continue;
    if (name === "class" && !/^[\w -]*$/.test(value)) continue;
    if ((name === "width" || name === "height" || name === "start" || name === "colspan" || name === "rowspan") && !/^\d{1,4}$/.test(value)) continue;
    if (name === "align" && !/^(left|right|center)$/i.test(value)) continue;
    if (name === "type" || name === "checked" || name === "disabled") continue; // a checkbox is written out below
    seen.add(name);
    out += ` ${name}="${attr(value)}"`;
  }
  if (tag === "a") out += ' rel="noopener noreferrer"';
  if (tag === "input") out += ` type="checkbox" disabled${/(^|\s)checked(\s|=|$)/i.test(raw) ? " checked" : ""}`;
  return out;
}

export function sanitizeHtml(html: string): string {
  let out = "";
  let at = 0;
  TAG.lastIndex = 0;
  for (let m = TAG.exec(html); m; m = TAG.exec(html)) {
    out += text(html.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[2] === undefined) continue; // a comment
    const tag = m[2].toLowerCase();
    // Only a checkbox (a task list item) is an input.
    const known = Object.prototype.hasOwnProperty.call(TAGS, tag) && (tag !== "input" || /type\s*=\s*["']?checkbox/i.test(m[3]));
    if (!known) out += text(m[0]);
    else if (m[1]) out += VOID.has(tag) ? "" : `</${tag}>`;
    else out += `<${tag}${attributes(tag, m[3])}>`;
  }
  return out + text(html.slice(at));
}
