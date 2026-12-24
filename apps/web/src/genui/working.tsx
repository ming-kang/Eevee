import { useI18n } from "../i18n.tsx";

export function Working() {
  const { t } = useI18n();
  return (
    <div className="genui-working" role="status">
      <span className="typing-dots" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      {t("Building the block…")}
    </div>
  );
}
