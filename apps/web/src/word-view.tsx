import mammoth from "mammoth";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "./api.ts";
import { AttachmentPreview } from "./attachment-preview.tsx";
import type { FileFocus } from "./document-quote.ts";
import { useI18n } from "./i18n.tsx";
import { markdownAction } from "./markdown-actions.ts";
import { readDocumentText } from "./quote-locator.ts";
import { Empty, Loading } from "./ui.tsx";
import { buildWordDocument, WORD_ID } from "./word-html.ts";

const STYLES = [
  "p[style-name='Title'] => h1:fresh",
  "p[style-name='Quote'] => blockquote:fresh",
  "p[style-name='Intense Quote'] => blockquote:fresh",
  "u => u",
];

export type WordFacts = { readonly headings: number };

export default function WordView({
  load,
  revision,
  focus,
  shown,
  failed,
}: {
  load: (signal: AbortSignal) => Promise<ArrayBuffer>;
  revision: number;
  focus?: Pick<FileFocus, "excerpt" | "context">;
  shown: (facts: WordFacts) => void;
  failed: ReactNode;
}) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<{ src: string; name: string }>();
  const read = useCallback(
    async (signal: AbortSignal) => {
      const arrayBuffer = await load(signal);
      const { value } = await mammoth.convertToHtml(
        { arrayBuffer },
        { idPrefix: WORD_ID, styleMap: STYLES, externalFileAccess: false },
      );
      return buildWordDocument(value, (alt) => t("Preview {name}", { name: alt || t("Image") }));
    },
    [load, t],
  );
  const { data: content, error } = useQuery(read, revision);
  const report = useRef(shown);
  report.current = shown;

  useLayoutEffect(() => {
    if (!content) return;
    host.current?.replaceChildren(content);
    report.current({ headings: content.querySelectorAll("h1, h2, h3, h4, h5, h6").length });
  }, [content]);
  useEffect(() => {
    if (!content || !focus?.excerpt) return;
    const range = readDocumentText(content).find({
      excerpt: focus.excerpt,
      context: focus.context,
    });
    range?.startContainer.parentElement?.scrollIntoView({ block: "center" });
  }, [content, focus]);

  if (error) return failed;
  if (!content) return <Loading />;
  if (!content.hasChildNodes()) return <Empty>{t("This document is empty.")}</Empty>;
  return (
    <>
      <div className="scroll document-prose">
        {/* biome-ignore lint/a11y/noStaticElementInteractions: delegates native link and button activation. */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: delegates native link and button activation. */}
        <div
          ref={host}
          className="markdown word-document"
          onClick={(event) => {
            const link = event.target instanceof Element && event.target.closest("a");
            const place = link ? link.getAttribute("href") : undefined;
            if (place?.startsWith("#")) {
              event.preventDefault();
              content.querySelector(`[id="${CSS.escape(place.slice(1))}"]`)?.scrollIntoView();
            } else markdownAction(event.target, t, (src, name) => setPreview({ src, name }));
          }}
        />
      </div>
      <div className="spreadsheet-caption word-note">
        {t("Text, tables and images only. Open the file to see its page layout.")}
      </div>
      {preview && <AttachmentPreview content={preview} close={() => setPreview(undefined)} />}
    </>
  );
}
