import type { BackgroundTaskId, TicketId } from "@eevee/protocol";
import { Bookmark, ChevronRight, KanbanSquare, Reply, Wrench } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { ticketAddress } from "./address.ts";
import { CopyButton } from "./copy-button.tsx";
import { clock, duration } from "./duration.ts";
import { useI18n } from "./i18n.tsx";
import { PlaceLink } from "./place-link.tsx";
import { useRichMarkdown } from "./rich-markdown.tsx";
import { ToolView } from "./tool-step.tsx";
import {
  formatMessageTime,
  isThoughtStep,
  isToolStep,
  type ThoughtStep,
  type ToolStep,
  toolAnchor,
  type Worked,
} from "./transcript.ts";
import { Thoughts } from "./transcript-awareness.tsx";
import { useShineGate } from "./use-shine-gate.ts";
import {
  type DispatchedWorker,
  dispatchedWorkers,
  failedSteps,
  stepChanges,
  stepHeading,
  summarizeWork,
  toolRecordTarget,
  workedGroupOpen,
} from "./work-summary.ts";
import { storeWorkedFold, workedFold } from "./worked-folds.ts";

function formatAssistantMeta(
  t: ReturnType<typeof useI18n>["t"],
  locale: string,
  model?: string,
  durationMs?: number,
  speed?: number,
  tokens?: number,
) {
  return [
    model,
    durationMs !== undefined ? duration(durationMs) : undefined,
    tokens !== undefined
      ? t("{count} tokens", { count: new Intl.NumberFormat(locale).format(tokens) })
      : undefined,
    speed !== undefined ? t("{speed} tok/s", { speed }) : undefined,
  ].filter((part): part is string => Boolean(part));
}

export const MessageActions = memo(function MessageActions({
  text,
  quote,
  mark,
  time,
}: {
  text: string;
  quote?: (text: string) => void;
  mark?: () => void;
  time?: string;
}) {
  const { t } = useI18n();
  return (
    <div className="message-actions">
      {quote && text.trim() && (
        <button
          type="button"
          className="footer-icon-action"
          title={t("Reply")}
          aria-label={t("Reply")}
          onClick={() => quote(text)}
        >
          <Reply />
        </button>
      )}
      {text.trim() && <CopyButton label="Copy" text={text} className="footer-icon-action" />}
      {mark && (
        <button
          className="footer-icon-action"
          type="button"
          title={t("Mark message")}
          aria-label={t("Mark message")}
          aria-haspopup="dialog"
          onClick={mark}
        >
          <Bookmark />
        </button>
      )}
      {time && (
        <span className="row-time tabular-nums" aria-hidden="true">
          {time}
        </span>
      )}
    </div>
  );
});

export const AssistantChatMeta = memo(function AssistantChatMeta({
  model,
  durationMs,
  speed,
  tokens,
}: {
  model?: string;
  durationMs?: number;
  speed?: number;
  tokens?: number;
}) {
  const { t, locale } = useI18n();
  const meta = formatAssistantMeta(t, locale, model, durationMs, speed, tokens);
  if (!meta.length) return null;
  return (
    <span className="message-detail tabular-nums" title={meta.join(" · ")}>
      {meta.join(" · ")}
    </span>
  );
});

export const AssistantFooter = memo(function AssistantFooter({
  text,
  model,
  durationMs,
  speed,
  tokens,
  quote,
}: {
  text: string;
  model?: string;
  durationMs?: number;
  speed?: number;
  tokens?: number;
  quote?: (text: string) => void;
}) {
  const { t, locale } = useI18n();
  const meta = formatAssistantMeta(t, locale, model, durationMs, speed, tokens);
  return (
    <footer className="assistant-footer">
      <CopyButton label="Copy" text={text} className="footer-icon-action" />
      {quote && (
        <button
          type="button"
          className="footer-icon-action"
          title={t("Reply")}
          aria-label={t("Reply")}
          onClick={() => quote(text)}
        >
          <Reply />
        </button>
      )}
      {!!meta.length && (
        <span className="assistant-meta tabular-nums" title={meta.join(" · ")}>
          {meta.join(" · ")}
        </span>
      )}
    </footer>
  );
});

function LiveDuration({ startedAt }: { startedAt?: number }) {
  const [mountedAt] = useState(Date.now);
  const [now, setNow] = useState(mountedAt);
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, []);
  return clock(Math.max(0, Math.floor((now - (startedAt ?? mountedAt)) / 1000)));
}

const QUIET_MS = 120_000;

function QuietNote() {
  const { t } = useI18n();
  const [quiet, setQuiet] = useState(0);
  useEffect(() => {
    const since = Date.now();
    const interval = window.setInterval(() => setQuiet(Date.now() - since), 10_000);
    return () => window.clearInterval(interval);
  }, []);
  if (quiet < QUIET_MS) return null;
  return (
    <span className="shrink-0">
      · {t("{duration} without output", { duration: clock(Math.floor(quiet / 60_000) * 60) })}
    </span>
  );
}

const ThoughtNote = memo(function ThoughtNote({
  step,
  reveal,
}: {
  step: ThoughtStep;
  reveal: boolean;
}) {
  return (
    <div className="worked-thought" data-transcript-key={step.key} data-match={reveal || undefined}>
      <Thoughts text={step.thinking} reveal={reveal} />
    </div>
  );
});

const DispatchSummary = memo(function DispatchSummary({
  ticketId,
  items,
}: {
  ticketId: TicketId;
  items: readonly DispatchedWorker[];
}) {
  const { t } = useI18n();
  const env = useRichMarkdown();
  const [open, setOpen] = useState(true);
  if (!env) return null;
  const title = env.tickets.get(ticketId)?.title || ticketId;
  const destination = (workerId?: DispatchedWorker["workerId"]) => {
    const selection = { id: ticketId, workerId };
    return {
      href: ticketAddress(env.projectId, selection),
      open: () => env.openBoardRef({ kind: "ticket", ticketId, selection }),
    };
  };
  return (
    <div className="worked-dispatch">
      <div className="worked-dispatch-head">
        <PlaceLink
          className="worked-dispatch-heading"
          title={t("Open {name}", { name: title })}
          {...destination()}
        >
          <KanbanSquare aria-hidden="true" />
          <span className="truncate">{title}</span>
        </PlaceLink>
        <button
          type="button"
          className="icon worked-dispatch-toggle"
          aria-expanded={open}
          aria-label={t(open ? "Collapse" : "Show more")}
          onClick={() => setOpen(!open)}
        >
          <ChevronRight aria-hidden="true" />
        </button>
      </div>
      {open && (
        <ul className="worked-dispatch-list">
          {items.map((item) => (
            <li key={item.key}>
              <PlaceLink
                className="worked-dispatch-worker"
                title={t("Open {name}", { name: item.title ?? item.workerId })}
                {...destination(item.workerId)}
              >
                <span className="truncate">{item.title ?? item.workerId}</span>
                <ChevronRight aria-hidden="true" />
              </PlaceLink>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});

export const WorkedGroup = memo(function WorkedGroup({
  item,
  foldKey,
  matchKey,
  flashing,
  onExpand,
  openRecord,
  jumpResult,
  onOpenTask,
}: {
  item: Worked;
  foldKey: string;
  matchKey?: string;
  flashing: boolean;
  onExpand: () => void;
  openRecord?: (entryId: number, toolCallId: string) => void;
  jumpResult: (key: string) => void;
  onOpenTask: (taskId: BackgroundTaskId) => void;
}) {
  const { t, locale } = useI18n();
  const [choice, setChoice] = useState(() => workedFold(foldKey));
  const open = workedGroupOpen(item, choice, matchKey !== undefined);
  const showRecord = useCallback(
    (step: ToolStep) => {
      const target = toolRecordTarget(step);
      if (target) openRecord?.(target.entryId, target.toolCallId);
    },
    [openRecord],
  );
  const stepsRef = useRef<HTMLDivElement>(null);
  const shineRef = useShineGate<HTMLElement>();
  const pinnedRef = useRef(true);
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const node = stepsRef.current;
    if (open && item.live && node && pinnedRef.current) node.scrollTop = node.scrollHeight;
  });
  const summary = summarizeWork(item.steps, 3, locale);
  const failed = failedSteps(item.steps);
  const dispatched = dispatchedWorkers(item.steps);
  const diff = { added: 0, removed: 0 };
  for (const step of item.steps) {
    if (isThoughtStep(step) || step.status === "failed") continue;
    const stats = stepChanges(step);
    diff.added += stats.added;
    diff.removed += stats.removed;
  }
  const liveStep = item.live
    ? item.steps.findLast(
        (step): step is ToolStep =>
          isToolStep(step) && step.status !== "done" && step.status !== "failed",
      )
    : undefined;
  const liveHeading = liveStep && stepHeading(liveStep, locale);
  const liveAction =
    liveHeading && [liveHeading.label, liveHeading.detail].filter(Boolean).join(" · ");
  const latest = item.steps.findLast(isToolStep);
  const activity = [
    item.steps.length,
    item.liveThinking?.length,
    latest?.status,
    latest?.output.length,
  ].join(":");
  const longGroup = item.steps.length > 6;
  const toggle = () => {
    if (!open) onExpand();
    if (!open) pinnedRef.current = true;
    setChoice(!open);
    storeWorkedFold(foldKey, !open);
  };
  return (
    <section
      ref={shineRef}
      className="worked"
      tabIndex={-1}
      data-reading-key={toolAnchor(item.steps.find(isToolStep))}
      data-flash={flashing || undefined}
      data-transcript-key={item.key}
      data-match={matchKey === item.key || undefined}
    >
      <div className="worked-head">
        <button type="button" className="worked-toggle" aria-expanded={open} onClick={toggle}>
          <span className="worked-icon-swap" aria-hidden="true">
            {open ? (
              <ChevronRight className="rotate-90" />
            ) : (
              <>
                <Wrench className="worked-icon-default" />
                <ChevronRight className="worked-icon-chevron" />
              </>
            )}
          </span>
          <span className="worked-title" data-live={item.live || undefined}>
            {item.live
              ? (liveAction ?? t(item.liveThinking ? "Thinking" : "Working"))
              : summary || t("Worked")}
          </span>
          {(item.live || item.durationMs !== undefined) && (
            <>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">
                {item.live ? (
                  <LiveDuration startedAt={item.startedAt} />
                ) : (
                  duration(item.durationMs ?? 0)
                )}
              </span>
              {item.live && <QuietNote key={activity} />}
            </>
          )}
          {diff.added + diff.removed > 0 && (
            <span className="worked-diff" aria-hidden="true">
              <span data-added>+{diff.added}</span> <span data-removed>−{diff.removed}</span>
            </span>
          )}
          {failed > 0 && (
            <span className="worked-failed">{t("{count} failed", { count: failed })}</span>
          )}
          <span className="row-time" aria-hidden="true">
            {formatMessageTime(item.startedAt)}
          </span>
        </button>
      </div>
      {open && (
        <div className="worked-body">
          <div className="worked-rail" role="presentation" aria-hidden="true" onClick={toggle}>
            <div className="worked-rail-line" />
          </div>
          <div
            className="worked-steps"
            ref={stepsRef}
            data-live={item.live || undefined}
            data-scrolled={scrolled || undefined}
            onScroll={(event) => {
              const node = event.currentTarget;
              pinnedRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
              setScrolled(node.scrollTop > 1);
            }}
          >
            {item.steps.map((step) =>
              isThoughtStep(step) ? (
                <ThoughtNote key={step.key} step={step} reveal={matchKey === step.key} />
              ) : (
                <ToolView
                  key={step.key}
                  step={step}
                  matchKey={matchKey}
                  live={item.live}
                  onOpenRecord={openRecord ? showRecord : undefined}
                  jumpResult={jumpResult}
                  onOpenTask={onOpenTask}
                />
              ),
            )}
            {item.liveThinking && (
              <div className="worked-thought">
                <Thoughts text={item.liveThinking} active />
              </div>
            )}
            {longGroup && !item.live && (
              <button className="worked-collapse" type="button" onClick={toggle}>
                <ChevronRight className="-rotate-90" /> {t("Collapse")}
              </button>
            )}
          </div>
        </div>
      )}
      {Array.from(
        Map.groupBy(dispatched, (item) => item.ticketId),
        ([id, items]) => (
          <DispatchSummary key={id} ticketId={id} items={items} />
        ),
      )}
    </section>
  );
});
