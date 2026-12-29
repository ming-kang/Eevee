import { memo, useEffect, useState } from "react";
import { useThemeSettings } from "../store/settings-store.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { diagramAllowed } from "./diagram-policy.ts";
import { ImageGallery } from "./ImageGallery.tsx";
import { labels } from "./labels.ts";
import { useVisible } from "./use-visible.ts";

export const MermaidBlock = memo(function MermaidBlock({ text }: { text: string }) {
  const { locale, scheme } = useThemeSettings();
  const t = labels[locale];
  const { ref, visible } = useVisible<HTMLDivElement>();
  const [result, setResult] = useState<{ text: string; scheme: string; image?: Blob }>();
  const [src, setSrc] = useState<string>();
  const allowed = diagramAllowed(text);
  const current = result?.text === text && result.scheme === scheme ? result : undefined;
  useEffect(() => {
    if (!visible || !allowed || current) return;
    const controller = new AbortController();
    const { signal } = controller;
    void import("./diagram.ts")
      .then(({ drawDiagram }) => drawDiagram(text, scheme === "dark", signal))
      .catch(() => undefined)
      .then((image) => {
        if (!signal.aborted) setResult({ text, scheme, image });
      });
    return () => controller.abort();
  }, [text, scheme, visible, allowed, current]);
  useEffect(() => {
    if (!current?.image) return;
    const url = URL.createObjectURL(current.image);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [current]);
  const failed = !allowed || (current && !current.image);
  const source = <CodeBlock text={text} language="mermaid" />;
  return (
    <div ref={ref} className="md-diagram">
      {failed ? (
        <>
          <span>{t.noDiagram}</span>
          {source}
        </>
      ) : (
        <>
          {src && current ? (
            <ImageGallery className="md-thumbnail-diagram" images={[{ src, name: t.diagram }]} />
          ) : (
            <span aria-busy="true">{t.diagram}</span>
          )}
          <details>
            <summary>{t.source}</summary>
            {source}
          </details>
        </>
      )}
    </div>
  );
});
