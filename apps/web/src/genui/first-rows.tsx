import { useState } from "react";
import { useI18n } from "../i18n.tsx";

const FIRST_ROWS = 20;

/** Once every row is shown it stays so. `needed` is the place of a row that must be among them. */
export function useFirstRows<T>(rows: readonly T[], needed = 0) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  if (!all && needed >= FIRST_ROWS) setAll(true);
  const cut = rows.length > FIRST_ROWS && !all;
  return {
    rows: cut ? rows.slice(0, FIRST_ROWS) : rows,
    more: cut && (
      <button type="button" className="genui-more" onClick={() => setAll(true)}>
        {t("Show all {count}", { count: rows.length })}
      </button>
    ),
  };
}
