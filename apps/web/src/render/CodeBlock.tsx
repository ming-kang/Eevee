import { Check, Copy, WrapText } from "lucide-react";
import { type ComponentType, lazy, memo, Suspense, useEffect, useState } from "react";
import { useLocale } from "../i18n.ts";
import { Button, errorToast } from "../ui/index.ts";
import { labels } from "./labels.ts";

type CodeProps = { text: string; language: string };
const HighlightedCode = lazy<ComponentType<CodeProps>>(() =>
  import("./HighlightedCode.tsx").catch(() => ({
    default: ({ text }: { text: string }) => text,
  })),
);

export const CodeBlock = memo(function CodeBlock({ language, text }: CodeProps) {
  const t = labels[useLocale()];
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const highlight =
    language &&
    !/^(?:genui|mermaid|text|txt|plain(?:text)?)$/i.test(language) &&
    text.length < 32_768;
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <div className="md-fence">
      <div className="md-fence-head">
        <span title={language}>{language}</span>
        <Button size="sm" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>
          <WrapText size={14} />
          <span>{t.wrap}</span>
        </Button>
        <Button
          size="sm"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(text);
              setCopied(true);
            } catch (error) {
              errorToast(t.copyError, error);
            }
          }}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
          <span aria-live="polite">{copied ? t.copied : t.copy}</span>
        </Button>
      </div>
      <pre data-wrap={wrap}>
        <code>
          {highlight ? (
            <Suspense fallback={text}>
              <HighlightedCode text={text} language={language.toLowerCase()} />
            </Suspense>
          ) : (
            text
          )}
        </code>
      </pre>
    </div>
  );
});
