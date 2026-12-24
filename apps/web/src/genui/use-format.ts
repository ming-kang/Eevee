import { useMemo } from "react";
import { useI18n } from "../i18n.tsx";
import { createFormat } from "./format.ts";

export function useFormat() {
  const { locale } = useI18n();
  return useMemo(() => createFormat(locale), [locale]);
}
