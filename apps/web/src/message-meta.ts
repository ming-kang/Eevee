import { duration } from "./duration.ts";
import type { Locale, Translate } from "./i18n-core.ts";
import { formatMessageTime, messageSpeaker, type Prose } from "./transcript.ts";

export function messageMeta(
  item: Prose,
  {
    groupedNext,
    observedSpeed,
    locale,
    t,
  }: {
    groupedNext?: boolean;
    observedSpeed?: number;
    locale: Locale;
    t: Translate;
  },
) {
  const speaker = messageSpeaker(item);
  if (!speaker || groupedNext) return;
  const speed = observedSpeed ?? item.speed;
  const details =
    item.kind === "assistant"
      ? [
          item.model,
          item.durationMs !== undefined ? duration(item.durationMs) : undefined,
          item.tokens !== undefined
            ? t("{count} tokens", { count: new Intl.NumberFormat(locale).format(item.tokens) })
            : undefined,
          speed !== undefined ? t("{speed} tok/s", { speed }) : undefined,
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
  return { speaker, time: formatMessageTime(item.at), details };
}

export function messageActions(
  text: string,
  copy: (text: string) => void,
  quote?: (text: string) => void,
  mark?: () => void,
) {
  const actions: { label: "Reply" | "Copy" | "Mark message"; run: () => void }[] = [];
  if (text.trim()) {
    actions.push({ label: "Copy", run: () => copy(text) });
    if (quote) actions.push({ label: "Reply", run: () => quote(text) });
  }
  if (mark) actions.push({ label: "Mark message", run: mark });
  return actions;
}
