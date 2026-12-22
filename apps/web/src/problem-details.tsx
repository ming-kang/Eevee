import { useI18n } from "./i18n.tsx";

export function ProblemDetails({ detail }: { detail?: string }) {
  const { t } = useI18n();
  if (!detail) return null;
  return (
    <details className="problem-details">
      <summary>{t("Technical details")}</summary>
      <pre>{detail}</pre>
    </details>
  );
}
