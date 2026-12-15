import { useMemo } from "react";
import { marked } from "marked";
import { sanitizeHtml } from "./sanitizeHtml";

marked.setOptions({ gfm: true, breaks: true });

/**
 * Markdown written by agents, tools and people. What it renders to is
 * reduced to the tags and attributes Markdown can mean (./sanitizeHtml.ts):
 * the source is not trusted.
 */
export function Markdown({ source }: { source: string }) {
  const html = useMemo(() => sanitizeHtml(marked.parse(source) as string), [source]);
  return <div className="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}
