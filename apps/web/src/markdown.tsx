import { type MouseEvent, useMemo } from "react";
import { highlightCode, renderMarkdown } from "./render-markdown.ts";

async function handleCodeAction(event: MouseEvent<HTMLDivElement>) {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>("button[data-code-action]");
  const fence = button?.closest(".fenced-code");
  if (!button || !fence) return;
  if (button.dataset.codeAction === "wrap") {
    const wrapped = fence.classList.toggle("is-wrapped");
    button.setAttribute("aria-pressed", String(wrapped));
    return;
  }
  const code = fence.querySelector("pre code")?.textContent;
  if (code === undefined || code === null) return;
  try {
    await navigator.clipboard.writeText(code);
    button.textContent = "✓ Copied";
  } catch {
    button.textContent = "Copy failed";
  }
  button.setAttribute("aria-label", button.textContent);
  window.setTimeout(() => {
    button.textContent = "Copy";
    button.setAttribute("aria-label", "Copy code");
  }, 1500);
}

export function Markdown({ source }: { source: string }) {
  const html = useMemo(() => ({ __html: renderMarkdown(source) }), [source]);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: delegates native button activation.
    <div
      className="markdown"
      onClick={(event) => void handleCodeAction(event)}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by our restricted Markdown renderer.
      dangerouslySetInnerHTML={html}
    />
  );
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
