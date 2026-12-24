import { useI18n } from "./i18n.tsx";
import { useNow } from "./project-events.tsx";
import { absoluteTime, eventTime, relativeTime } from "./project-events-core.ts";

const TICK_MS = 30_000;

type TimeProps = { at: number; className?: string };

export function RelativeTime(props: TimeProps) {
  return <ShownTime {...props} format={relativeTime} />;
}

export function EventTime(props: TimeProps) {
  return <ShownTime {...props} format={eventTime} />;
}

function ShownTime({ at, className, format }: TimeProps & { format: typeof relativeTime }) {
  const { locale } = useI18n();
  const now = useNow(TICK_MS);
  return (
    <time
      className={className}
      dateTime={new Date(at).toISOString()}
      title={absoluteTime(at, locale)}
    >
      {format(at, Math.max(now, at), locale)}
    </time>
  );
}
