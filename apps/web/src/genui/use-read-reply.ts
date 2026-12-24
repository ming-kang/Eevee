import { useMemo, useSyncExternalStore } from "react";
import { useI18n } from "../i18n.tsx";
import { useRichMarkdown } from "../rich-markdown.tsx";
import { genuiRuntime, subscribeGenui } from "./loader.ts";
import { plainReply, type ReadReply, replyReader } from "./readable.ts";

/** Reads Router replies the way they show here. Worker conversations never render blocks. */
export function useReadReply(chat: boolean): ReadReply {
  const { locale, t } = useI18n();
  const rich = useRichMarkdown();
  const shown = chat && rich?.genui !== false;
  const runtime = useSyncExternalStore(subscribeGenui, genuiRuntime);
  return useMemo(
    () => (shown ? replyReader(runtime, locale, t) : plainReply),
    [shown, runtime, locale, t],
  );
}
