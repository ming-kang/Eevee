import {
  type ConversationViewPayload,
  type LiveState,
  partialTextOf,
  partialThinkingOf,
  partialToolCallsOf,
} from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { Markdown } from "./markdown.tsx";
import type { ModelAttempt } from "./model-error-groups.ts";
import { ProblemDetails } from "./problem-details.tsx";
import { useNow } from "./project-events.tsx";
import {
  failureDetail,
  failureLabels,
  failureSection,
  livePhaseLabel,
  retryCountdown,
} from "./run-feedback.ts";
import { settledTps, TpsTracker } from "./tps.ts";
import { Dialog } from "./ui.tsx";
import { useShineGate } from "./use-shine-gate.ts";

export function useTranscriptTps(view?: ConversationViewPayload, live?: LiveState) {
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
    if (live.run === undefined || live.generation?.retry !== undefined) {
      tracker.current = new TpsTracker();
      setSpeed(undefined);
    } else {
      setSpeed(
        tracker.current.observe(
          [
            partialThinkingOf(live),
            partialTextOf(live),
            ...partialToolCallsOf(live).map((call) => JSON.stringify(call.arguments)),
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
  reveal = false,
}: {
  text: string;
  active?: boolean;
  reveal?: boolean;
}) {
  const { t } = useI18n();
  const [chosen, setOpen] = useState(false);
  const open = chosen || reveal;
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
          {t(active ? "Thinking" : "Thoughts")}
        </span>
        {active && !open && trimmed && (
          <span className="thinking-preview" ref={preview} aria-hidden="true">
            {trimmed}
          </span>
        )}
      </button>
      {open && (
        <div className="thoughts-body scroll">
          <Markdown source={text} streaming={active} richBlocks={false} />
        </div>
      )}
    </div>
  );
});

const LIVE_PHASE_MIN_MS = 1200;

export function useStableLivePhase(live?: LiveState): LocaleKey {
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

export const LivePhase = memo(function LivePhase({
  live,
  speed,
}: {
  live?: LiveState;
  speed?: number;
}) {
  const { t } = useI18n();
  const phase = useStableLivePhase(live);
  return (
    <p className="activity tabular-nums" role="status">
      <span className="ev-dot" aria-hidden="true" />
      {t(phase)}
      {speed !== undefined && phase !== "Compacting" && (
        <span>· {t("{speed} tok/s", { speed })}</span>
      )}
    </p>
  );
});

export const TypingDots = memo(function TypingDots({ live }: { live?: LiveState }) {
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

function Countdown({ at, attempt }: { at: number; attempt?: number }) {
  const { t } = useI18n();
  const now = useNow(1000);
  return (
    <span className="tabular-nums">
      {t("Retrying (attempt {attempt}) in {seconds}s…", retryCountdown(at, attempt, now))}
    </span>
  );
}

export function RouterRetry({
  at,
  attempt,
  error,
}: {
  at: number;
  attempt?: number;
  error: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const label = t(failureLabels(undefined, error)[0]);
  const countdown = retryCountdown(at, attempt, useNow(1000));
  const title = `${label} · ${t("Retrying (attempt {attempt}) in {seconds}s…", countdown)}`;
  return (
    <>
      <button
        type="button"
        className="router-retry"
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <span className="truncate">{label}</span>
        <span>{t("Retry in {seconds}s", countdown)}</span>
      </button>
      {open && (
        <Dialog title={label} onClose={() => setOpen(false)}>
          <p>{t("Retrying (attempt {attempt}) in {seconds}s…", countdown)}</p>
          <ProblemDetails detail={error} />
        </Dialog>
      )}
    </>
  );
}

function diagnostics(detail: string | undefined, attempts?: readonly ModelAttempt[]) {
  if (!attempts?.length) return detail;
  const messages = attempts.map(({ entryId, at, text, partial }) => {
    const time = at ? new Date(at).toLocaleTimeString() : "";
    return [`#${entryId} ${time}`, text, partial].filter(Boolean).join("\n");
  });
  if (detail && detail !== attempts.at(-1)?.text) messages.push(detail);
  return messages.join("\n\n");
}

export function RunError({
  detail,
  attempts,
}: {
  detail: string;
  attempts?: readonly ModelAttempt[];
}) {
  const { t } = useI18n();
  const label = t(failureLabels(undefined, detail)[0]);
  return <ProblemDetails label={label} detail={diagnostics(detail, attempts)} />;
}

export const RunFeedback = memo(function RunFeedback({
  reason,
  detail,
  retryAt,
  attempt,
  attempts,
  retry,
  openSettings,
}: {
  reason?: string;
  detail?: string;
  retryAt?: number;
  attempt?: number;
  attempts?: readonly ModelAttempt[];
  retry?: { run: () => void; busy: boolean };
  openSettings?: (section: "providers" | "models") => void;
}) {
  const { t } = useI18n();
  const [label, hint] = failureLabels(reason, detail);
  const section = openSettings && failureSection(reason, detail);
  return (
    <aside className="run-feedback">
      <div>
        <strong>{t(label)}</strong>
        {retryAt !== undefined && <Countdown at={retryAt} attempt={attempt} />}
      </div>
      {hint && <p>{t(hint)}</p>}
      <ProblemDetails
        detail={diagnostics(failureDetail({ reason, detail }) ? detail : undefined, attempts)}
      />
      {(retry || section) && (
        <div className="run-feedback-actions">
          {retry && (
            <button className="button" type="button" disabled={retry.busy} onClick={retry.run}>
              {t("Retry")}
            </button>
          )}
          {section && (
            <button className="primary" type="button" onClick={() => openSettings(section)}>
              {t(section === "providers" ? "Open provider settings" : "Open model settings")}
            </button>
          )}
        </div>
      )}
    </aside>
  );
});
