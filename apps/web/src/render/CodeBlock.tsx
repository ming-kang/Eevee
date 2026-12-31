import { WrapText } from "lucide-react";
import { type ComponentType, lazy, memo, Suspense, useState } from "react";
import { useLocale } from "../i18n.ts";
import { InlineCopyButton } from "../ui/copy-button.tsx";
import { Button } from "../ui/index.ts";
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
  const highlight =
    language &&
    !/^(?:genui|mermaid|text|txt|plain(?:text)?)$/i.test(language) &&
    text.length < 32_768;
  return (
    <div className="md-fence">
      <div className="md-fence-head">
        <span title={language}>{language}</span>
        <Button size="sm" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>
          <WrapText size={14} />
          <span>{t.wrap}</span>
        </Button>
        <InlineCopyButton
          text={text}
          label={t.copy}
          copiedLabel={t.copied}
          errorLabel={t.copyError}
          iconOnly={false}
          durationMs={1800}
        />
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
