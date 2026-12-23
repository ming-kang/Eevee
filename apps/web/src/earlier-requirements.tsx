import { useI18n } from "./i18n.tsx";
import { earlierSpecVersion } from "./ticket-results-core.ts";

export function EarlierRequirements({
  recorded,
  current,
}: {
  recorded: number | undefined;
  current: number | undefined;
}) {
  const { t } = useI18n();
  const version = earlierSpecVersion(recorded, current);
  return version === undefined ? null : (
    <span className="requirements-note">{t("Earlier requirements (v{version})", { version })}</span>
  );
}
