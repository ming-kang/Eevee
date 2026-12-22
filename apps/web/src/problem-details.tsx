import { Check, Copy } from "lucide-react";
import { useCopyText } from "./copy-text.ts";
import { useI18n } from "./i18n.tsx";

export function ProblemDetails({ detail }: { detail?: string }) {
  const { t } = useI18n();
  const { copied, copy } = useCopyText();
  if (!detail) return null;
  const label = t(copied ? "Copied" : "Copy error");
  return (
    <details className="problem-details">
      <summary>{t("Technical details")}</summary>
      <div>
        <pre>{detail}</pre>
        <button type="button" aria-label={label} title={label} onClick={() => void copy(detail)}>
          {copied ? <Check /> : <Copy />}
        </button>
      </div>
    </details>
  );
}
