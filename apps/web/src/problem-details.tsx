import { CopyButton } from "./copy-button.tsx";
import { useI18n } from "./i18n.tsx";

export function ProblemDetails({ detail }: { detail?: string }) {
  const { t } = useI18n();
  if (!detail) return null;
  return (
    <details className="problem-details">
      <summary>{t("Technical details")}</summary>
      <div>
        <pre>{detail}</pre>
        <CopyButton label="Copy error" text={detail} />
      </div>
    </details>
  );
}
