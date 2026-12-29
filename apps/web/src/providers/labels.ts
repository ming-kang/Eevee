import { useLocale } from "../i18n.ts";
import { labels } from "./messages.ts";

export type { Labels } from "./messages.ts";
export const useLabels = () => labels[useLocale()];
