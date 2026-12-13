import { useMemo } from "react";
import { useI18n } from "../i18n.tsx";

export function useTime() {
  const { locale } = useI18n();
  const format = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }),
    [locale],
  );
  return (at: number) => format.format(at);
}
