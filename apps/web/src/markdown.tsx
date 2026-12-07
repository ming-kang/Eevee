import { type MouseEvent, useMemo } from "react";
import { useI18n } from "./i18n.tsx";
import type { Translate } from "./i18n-core.ts";
import { highlightCode, renderMarkdown } from "./render-markdown.ts";
import { showToast } from "./toast.tsx";

async function handleCodeAction(event: MouseEvent<HTMLDivElement>, t: Translate) {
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
    button.textContent = `✓ ${t("Copied")}`;
    showToast("Code copied");
  } catch {
    button.textContent = t("Copy failed");
    showToast("Copy failed");
  }
  button.setAttribute("aria-label", button.textContent);
  window.setTimeout(() => {
    button.textContent = t("Copy");
    button.setAttribute("aria-label", t("Copy code"));
  }, 1500);
}

export function Markdown({ source }: { source: string }) {
  const { locale, t } = useI18n();
  const html = useMemo(() => ({ __html: renderMarkdown(source, locale) }), [source, locale]);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: delegates native button activation.
    <div
      className="markdown"
      onClick={(event) => void handleCodeAction(event, t)}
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
