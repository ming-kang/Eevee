import { memo, useEffect, useRef } from "react";
import { formatDurationMs } from "../../lib/format.ts";

function formatElapsed(ms: number): string {
  return formatDurationMs(Math.max(1000, ms));
}

export const ChatDuration = memo(function ChatDuration({
  startMs,
  elapsedMs,
  className,
}: {
  readonly startMs: number;
  readonly elapsedMs?: number;
  readonly className?: string;
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const staticText = elapsedMs !== undefined ? formatElapsed(elapsedMs) : undefined;

  useEffect(() => {
    if (elapsedMs !== undefined) return;
    const el = ref.current;
    if (!el) return;
    const update = () => {
      el.textContent = formatElapsed(Date.now() - startMs);
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [startMs, elapsedMs]);

  return (
    <span ref={ref} className={className ? `ev-num ${className}` : "ev-num"}>
      {staticText ?? formatElapsed(Date.now() - startMs)}
    </span>
  );
});
