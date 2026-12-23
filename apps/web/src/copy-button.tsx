import { Check, Copy } from "lucide-react";
import { useCopyText } from "./copy-text.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";

export function CopyButton({
  label,
  text,
  className = "icon",
}: {
  label: LocaleKey;
  text: string;
  className?: string;
}) {
  const { t } = useI18n();
  const { copied, copy } = useCopyText();
  const title = t(copied ? "Copied" : label);
  return (
    <button
      type="button"
      className={className}
      aria-label={title}
      title={title}
      onClick={() => void copy(text)}
    >
      {copied ? <Check /> : <Copy />}
    </button>
  );
}
