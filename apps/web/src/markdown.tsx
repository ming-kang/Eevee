import { useMemo } from "react";
import { highlightCode, renderMarkdown } from "./render-markdown.ts";

export function Markdown({ source }: { source: string }) {
  const html = useMemo(() => renderMarkdown(source), [source]);
  // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by our restricted Markdown renderer.
  return <div className="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}

export function Code({ source, language }: { source: string; language?: string }) {
  const html = useMemo(() => highlightCode(source, language), [source, language]);
  return (
    <pre className="code-preview">
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: code text and tokens are escaped before rendering. */}
      <code dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
}
