import { useState } from "react";
import { useI18n } from "../i18n.tsx";

const FIRST_ROWS = 20;

export function useFirstRows<T>(rows: readonly T[]) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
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
