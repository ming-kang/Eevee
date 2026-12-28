import type { RouterHistorySource } from "@eevee/protocol";
import { type Locale, type LocaleKey, translate } from "./i18n-core.ts";
import type { ToolStep } from "./transcript.ts";
import { toolInProgress } from "./transcript-tools.ts";

const sources = {
  user: "user messages",
  assistant: "Router messages",
  question: "user answers",
  dispatch: "Worker assignments",
  worker: "Worker messages",
  reply: "Worker replies",
} satisfies Record<RouterHistorySource, LocaleKey>;

function bounds({ from, to }: NonNullable<ToolStep["args"]>, locale: Locale) {
  if (typeof from === "number" || typeof to === "number") return `#${from ?? 1}–${to ?? ""}`;
  if (typeof from === "string" && typeof to === "string") return `${from} – ${to}`;
  if (typeof from === "string") return translate(locale, "From {date}", { date: from });
  if (typeof to === "string") return translate(locale, "Through {date}", { date: to });
}

export function historyHeading(step: ToolStep, action: string, locale: Locale) {
  const args = step.args ?? {};
  const search = args.action === "search";
  const source =
    typeof args.source === "string" && Object.hasOwn(sources, args.source)
      ? sources[args.source as RouterHistorySource]
      : undefined;
  const scope = translate(locale, source ?? "history");
  const query = search && typeof args.query === "string" && args.query.trim();
  const running = toolInProgress(step.status);
  const range = search ? bounds(args, locale) : args.date;
  const more = args.cursor !== undefined;
  let label = action;
  if (query) {
    label = translate(
      locale,
      running ? "Searching {scope} for “{query}”" : "Searched {scope} for “{query}”",
      { scope, query },
    );
  } else if (search) {
    const recent = !range && !more && !args.marked && !args.ticketId;
    if (recent && args.source === "user")
      label = translate(
        locale,
        running
          ? "Viewing the last {count} user messages"
          : "Viewed the last {count} user messages",
        { count: typeof args.limit === "number" ? args.limit : 10 },
      );
    else if (recent && !source)
      label = translate(locale, running ? "Viewing recent history" : "Viewed recent history");
    else label = translate(locale, running ? "Viewing {scope}" : "Viewed {scope}", { scope });
  }
  const detail = [
    !search && source && scope,
    args.marked && translate(locale, "Marked"),
    !search && range,
    args.ticketId,
    search && range,
    more && translate(locale, "Next page"),
  ]
    .filter(Boolean)
    .join(" · ");
  return { label, detail, mono: false };
}
