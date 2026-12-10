import type { ConversationViewPayload, ParsedConversationLive } from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { classifyFailure, formatRunError, retryCountdown } from "./run-feedback.ts";
import { settledTps, TpsTracker } from "./tps.ts";
import { useShineGate } from "./use-shine-gate.ts";

export function useTranscriptTps(view?: ConversationViewPayload, live?: ParsedConversationLive) {
  const tracker = useRef(new TpsTracker());
  const lastEntry = useRef<number>(undefined);
  const [speed, setSpeed] = useState<number>();
  const [settled, setSettled] = useState<ReadonlyMap<string, number>>(() => new Map());
  useLayoutEffect(() => {
    if (!view || !live) return;
    const now = performance.now();
    const latest = view.entries.at(-1)?.id ?? 0;
    if (lastEntry.current !== undefined && latest > lastEntry.current) {
      const prevId = lastEntry.current;
      let assistant:
        | { message: NonNullable<(typeof view.entries)[number]["model"]>[number]; key: string }
        | undefined;
      for (const entry of view.entries) {
        if (entry.id <= prevId || entry.kind === "eevee.notice") continue;
        const models = entry.model;
        if (!models) continue;
        for (let index = 0; index < models.length; index++) {
          const message = models[index];
          if (message?.role === "assistant") {
            assistant = { message, key: `${entry.id}:${index}` };
            break;
          }
        }
        if (assistant) break;
      }
      if (assistant) {
        const { message, key } = assistant;
        const observation = tracker.current.finish(now);
        const rate = settledTps(message.usage?.output, message.durationMs, observation);
        if (
          observation &&
          rate !== undefined &&
          !message.errorMessage &&
          message.stopReason !== "aborted"
        ) {
          setSettled((current) => {
            const next = new Map(current).set(key, rate);
            const oldest = next.keys().next().value;
            if (next.size > 500 && oldest !== undefined) next.delete(oldest);
            return next;
          });
        }
        tracker.current = new TpsTracker();
      }
    }
    lastEntry.current = latest;
    if (!live.busy || live.retryAt !== undefined) {
      tracker.current = new TpsTracker();
      setSpeed(undefined);
    } else {
      setSpeed(
        tracker.current.observe(
          [
            live.partialThinking,
            live.partialText,
            ...live.partialToolCalls.map((call) => JSON.stringify(call.arguments)),
          ],
          now,
        ),
      );
    }
  }, [view, live]);
  return { speed, settled };
}

export const Thoughts = memo(function Thoughts({
  text,
  active,
}: {
  text: string;
  active?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const shineRef = useShineGate<HTMLDivElement>();
  const preview = useRef<HTMLSpanElement>(null);
  const trimmed = text.trim();

  useLayoutEffect(() => {
    const node = preview.current;
    if (!node || !active || open || !trimmed) return;
    node.scrollTop = node.scrollHeight;
    node.dataset.overflow = node.scrollHeight > node.clientHeight + 1 ? "true" : "false";
  }, [trimmed, active, open]);

  return (
    <div className="thoughts" ref={shineRef}>
      <button
        className="thoughts-toggle"
        type="button"
        aria-expanded={open}
        data-active={active || undefined}
        onClick={() => setOpen(!open)}
      >
        <span className="thoughts-label">
          <ChevronRight className={open ? "rotate-90" : ""} />
          {active ? "Thinking" : "Thoughts"}
        </span>
        {active && !open && trimmed && (
          <span className="thinking-preview" ref={preview} aria-hidden="true">
            {trimmed}
          </span>
        )}
      </button>
      {open && <p className="thoughts-body scroll">{text}</p>}
    </div>
  );
});

export const LIVE_PHASE_MIN_MS = 1200;

export function useStableLivePhase(live: ParsedConversationLive): LocaleKey {
  const phase = livePhaseLabel(live);
  const [shown, setShown] = useState(phase);
  const shownAt = useRef(Date.now());
  useEffect(() => {
    if (phase === shown) return;
    const delay = Math.max(0, LIVE_PHASE_MIN_MS - (Date.now() - shownAt.current));
    const timer = window.setTimeout(() => {
      shownAt.current = Date.now();
      setShown(phase);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [phase, shown]);
  return shown;
}

export function livePhaseLabel(live: ParsedConversationLive): LocaleKey {
  return live.compacting
    ? "Compacting"
    : live.activeTools.some((tool) => tool.status !== "done") || live.partialToolCalls.length
      ? "Running tools"
      : live.partialText
        ? "Generating"
        : live.partialThinking
          ? "Thinking…"
          : "Waiting for model";
}

export const LivePhase = memo(function LivePhase({
  live,
  speed,
}: {
  live: ParsedConversationLive;
  speed?: number;
}) {
  const { t } = useI18n();
  const phase = useStableLivePhase(live);
  return (
    <p className="activity tabular-nums" role="status">
      <span className="ev-dot" aria-hidden="true" />
      {t(phase)}
      {speed !== undefined && !live.compacting && <span>· {t("{speed} tok/s", { speed })}</span>}
    </p>
  );
});

export const TypingDots = memo(function TypingDots({ live }: { live: ParsedConversationLive }) {
  const { t } = useI18n();
  const phase = useStableLivePhase(live);
  return (
    <div className="typing-dots" role="status" aria-label={t(phase)}>
      <span aria-hidden="true" />
      <span aria-hidden="true" />
      <span aria-hidden="true" />
    </div>
  );
});

const failureCopy = {
  rateLimit: ["Rate limited", "Wait a moment or switch models."],
  auth: ["Authentication failed", "Check the provider credentials in Settings."],
  context: [
    "Context too large",
    "Compact the conversation or switch to a model with more context.",
  ],
  network: ["Connection problem", "Check your connection, then try again."],
  model: ["Model error", "Try again or switch models."],
  noModel: ["No model configured", "Choose a model in Settings."],
  turnLimit: ["Turn limit reached", "Retry to continue from the current state."],
  interrupted: ["Run interrupted", "Retry to continue from the current state."],
} satisfies Record<ReturnType<typeof classifyFailure>, [LocaleKey, LocaleKey]>;

function Countdown({ at, attempt }: { at: number; attempt?: number }) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span className="tabular-nums">
      {t("Retrying (attempt {attempt}) in {seconds}s…", retryCountdown(at, attempt, now))}
    </span>
  );
}

export function RunError({ detail, standalone = true }: { detail: string; standalone?: boolean }) {
  const { t } = useI18n();
  const error = formatRunError(detail);
  return (
    <div
      className={standalone ? "error run-error" : "run-error"}
      role={standalone ? "alert" : undefined}
    >
      <p>{error.message}</p>
      {error.raw && (
        <details>
          <summary>{t("Technical details")}</summary>
          <pre>{error.raw}</pre>
        </details>
      )}
    </div>
  );
}

export const RunFeedback = memo(function RunFeedback({
  reason,
  detail,
  retryAt,
  attempt,
  retry,
}: {
  reason?: string;
  detail?: string;
  retryAt?: number;
  attempt?: number;
  retry?: { run: () => void; busy: boolean };
}) {
  const { t } = useI18n();
  const [label, hint] = failureCopy[classifyFailure(reason, detail)];
  return (
    <aside className="run-feedback">
      <div>
        <strong>{t(label)}</strong>
        {retryAt !== undefined && <Countdown at={retryAt} attempt={attempt} />}
        {retry && (
          <button className="button" type="button" disabled={retry.busy} onClick={retry.run}>
            {t("Retry")}
          </button>
        )}
      </div>
      <p>{t(hint)}</p>
      {detail && <RunError detail={detail} standalone={false} />}
    </aside>
  );
});
