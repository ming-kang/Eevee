import { useI18n } from "./i18n.tsx";
import { useNow } from "./project-events.tsx";
import { absoluteTime, relativeTime } from "./project-events-core.ts";

const TICK_MS = 30_000;

export function RelativeTime({ at, className }: { at: number; className?: string }) {
  const { locale } = useI18n();
  const now = useNow(TICK_MS);
  return (
    <time
      className={className}
      dateTime={new Date(at).toISOString()}
      title={absoluteTime(at, locale)}
    >
      {relativeTime(at, Math.max(now, at), locale)}
    </time>
  );
}
