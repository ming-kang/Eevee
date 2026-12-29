import type { BackgroundTaskId, TicketId } from "@eevee/protocol";
import { Bookmark, ChevronRight, KanbanSquare, Reply } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ticketAddress } from "./address.ts";
import { CopyButton } from "./copy-button.tsx";
import { clock, duration } from "./duration.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { PlaceLink } from "./place-link.tsx";
import { useRichMarkdown } from "./rich-markdown.tsx";
import { ToolView } from "./tool-step.tsx";
import {
  formatMessageTime,
  isThoughtStep,
  isToolStep,
  type ThoughtStep,
  type TicketSource,
  type ToolStep,
  toolAnchor,
  type Worked,
} from "./transcript.ts";
import { Thoughts } from "./transcript-awareness.tsx";
import { useShineGate } from "./use-shine-gate.ts";
import {
  chatWorkOpen,
  type DispatchedWorker,
  dispatchedWorkers,
  failedSteps,
  stepChanges,
  stepHeading,
  summarizeWork,
  workedGroupOpen,
} from "./work-summary.ts";
import { storeWorkedFold, workedFold } from "./worked-folds.ts";

const SHOWN_SOURCES = 2;

export function MessageOrigin({ sources }: { sources: readonly TicketSource[] }) {
  const { t } = useI18n();
  const rich = useRichMarkdown();
  if (!rich) return null;
  const titled = sources.map(({ ticketId, title }) => ({
    ticketId,
    title: rich.tickets.get(ticketId)?.title ?? title ?? ticketId,
  }));
  const rest = titled.slice(SHOWN_SOURCES);
  return (
    <div className="message-origin">
      <KanbanSquare role="img" aria-label={t("From ticket")} />
      {titled.slice(0, SHOWN_SOURCES).map(({ ticketId, title }) => (
        <PlaceLink
          key={ticketId}
          href={ticketAddress(rich.projectId, { id: ticketId })}
          title={title}
          open={() => rich.openBoardRef({ kind: "ticket", ticketId, selection: { id: ticketId } })}
        >
          {title}
        </PlaceLink>
      ))}
      {rest.length > 0 && (
        <span title={rest.map(({ title }) => title).join("\n")}>+{rest.length}</span>
      )}
    </div>
  );
}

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
  time,
  model,
  durationMs,
  speed,
  tokens,
}: {
  time: string;
  model?: string;
  durationMs?: number;
  speed?: number;
  tokens?: number;
}) {
  const { t, locale } = useI18n();
  const meta = formatAssistantMeta(t, locale, model, durationMs, speed, tokens);
  if (!meta.length) return <span className="tabular-nums">{time}</span>;
  return (
    <details className="message-detail tabular-nums">
      <summary title={t("Technical details")}>
        <span className="sr-only">{t("Technical details")} </span>
        {time} <ChevronRight aria-hidden="true" />
      </summary>
      <span>{meta.join(" · ")}</span>
    </details>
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
  inline,
  active,
}: {
  step: ThoughtStep;
  reveal: boolean;
  inline: boolean;
  active?: boolean;
}) {
  return (
    <div className="worked-thought" data-transcript-key={step.key} data-match={reveal || undefined}>
      {inline ? (
        <Markdown source={step.thinking} streaming={active} richBlocks={false} />
      ) : (
        <Thoughts text={step.thinking} reveal={reveal} active={active} />
      )}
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
  chat,
  reveal,
  foldKey,
  matchKey,
  flashing,
  onExpand,
  openRecord,
  jumpResult,
  onOpenTask,
}: {
  item: Worked;
  chat: boolean;
  reveal?: { key: string };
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
  const thoughtKey = `${foldKey}:thoughts`;
  const [thoughtChoice, setThoughtChoice] = useState(() => workedFold(thoughtKey) ?? false);
  const hasThoughts = chat && (!!item.liveThinking || item.steps.some(isThoughtStep));
  const [dismissed, dismiss] = useState<typeof reveal>();
  const showingTarget = !!reveal && dismissed !== reveal;
  const workerOpen = !chat && workedGroupOpen(item, choice, matchKey !== undefined);
  const { tools, thoughts } = chat
    ? chatWorkOpen(item, showingTarget || !!choice, thoughtChoice, matchKey)
    : { tools: workerOpen, thoughts: workerOpen };
  const open = tools || (hasThoughts && thoughts);
  const stepsRef = useRef<HTMLElement>(null);
  const shineRef = useShineGate<HTMLElement>();
  const pinnedRef = useRef(true);
  const anchor = useRef<{ step: Element; top: number }>(undefined);
  useLayoutEffect(() => {
    const node = stepsRef.current;
    const list = node?.firstElementChild;
    if (!chat || !open || !node || !list) return;
    const overflow = new ResizeObserver(() => {
      node.toggleAttribute("data-overflow", node.scrollHeight > node.clientHeight);
    });
    overflow.observe(node);
    overflow.observe(list);
    return () => overflow.disconnect();
  }, [chat, open]);
  useLayoutEffect(() => {
    const node = stepsRef.current;
    const held = anchor.current;
    anchor.current = undefined;
    if (!node || matchKey || showingTarget) return;
    if (held && node.contains(held.step)) {
      node.scrollTop += held.step.getBoundingClientRect().top - held.top;
    } else if (item.live && pinnedRef.current) node.scrollTop = node.scrollHeight;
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
  function toggle(channel: "tools" | "thoughts") {
    const show = channel === "tools" ? !tools : !thoughts;
    if (show) {
      onExpand();
      const node = stepsRef.current;
      if (!node) pinnedRef.current = true;
      else if (node.scrollTop > 0 && !(item.live && pinnedRef.current)) {
        const top = node.getBoundingClientRect().top;
        const step = Array.from(node.firstElementChild?.children ?? []).find(
          (child) => child.getBoundingClientRect().bottom > top,
        );
        if (step) anchor.current = { step, top: step.getBoundingClientRect().top };
      }
    }
    if (channel === "tools") {
      if (showingTarget) dismiss(reveal);
      setChoice(show);
    } else setThoughtChoice(show);
    storeWorkedFold(channel === "tools" ? foldKey : thoughtKey, show);
  }
  function collapse() {
    if (tools) toggle("tools");
    if (hasThoughts && thoughts) toggle("thoughts");
  }
  const thinking = !!item.liveThinking && !liveStep;
  const title =
    item.live && !(chat && thinking)
      ? (liveAction ?? t(thinking ? "Thinking" : "Working"))
      : summary || t("Worked");
  return (
    <section
      ref={shineRef}
      className="worked"
      tabIndex={-1}
      data-reading-key={toolAnchor(item.steps.find(isToolStep))}
      data-flash={(flashing && !reveal) || undefined}
      data-transcript-key={item.key}
      data-match={matchKey === item.key || undefined}
    >
      <div className="worked-head">
        <button
          type="button"
          className="worked-toggle"
          aria-expanded={tools}
          onClick={() => toggle("tools")}
          title={title !== summary && summary ? `${title} · ${summary}` : title}
        >
          <ChevronRight className="worked-chevron" aria-hidden="true" />
          <span
            className="worked-title"
            data-live={(item.live && !(chat && thinking)) || undefined}
          >
            {title}
          </span>
          {!chat && (item.live || (open && item.durationMs !== undefined)) && (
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
          {chat && item.steps.some((step) => isToolStep(step) && step.status === "waiting") && (
            <span className="worked-waiting">{t("Waiting")}</span>
          )}
          {!chat && (
            <span className="row-time" aria-hidden="true">
              {formatMessageTime(item.startedAt)}
            </span>
          )}
        </button>
        {hasThoughts && (
          <button
            type="button"
            className="worked-toggle worked-thinking"
            aria-expanded={thoughts}
            onClick={() => toggle("thoughts")}
          >
            <ChevronRight className="worked-chevron" aria-hidden="true" />
            <span className="worked-title" data-live={thinking || undefined}>
              {t(thinking ? "Thinking" : "Thoughts")}
            </span>
          </button>
        )}
      </div>
      {open && (
        <div className="worked-body">
          <div className="worked-rail" role="presentation" aria-hidden="true" onClick={collapse}>
            <div className="worked-rail-line" />
          </div>
          <section
            className="worked-steps"
            ref={stepsRef}
            aria-label={t("Worked")}
            tabIndex={chat ? 0 : undefined}
            data-live={item.live || undefined}
            onScroll={(event) => {
              const node = event.currentTarget;
              pinnedRef.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 2;
            }}
          >
            <div className="worked-list">
              {tools && chat && item.live && title !== summary && summary && (
                <div className="worked-summary">{summary}</div>
              )}
              {item.steps.map((step) =>
                isThoughtStep(step)
                  ? thoughts && (
                      <ThoughtNote
                        key={step.key}
                        step={step}
                        inline={chat}
                        reveal={matchKey === step.key}
                      />
                    )
                  : tools && (
                      <ToolView
                        key={step.key}
                        step={step}
                        matchKey={matchKey}
                        flashing={flashing && reveal?.key === step.key}
                        live={item.live}
                        chat={chat}
                        onOpenRecord={openRecord}
                        jumpResult={jumpResult}
                        onOpenTask={onOpenTask}
                      />
                    ),
              )}
              {thoughts && item.liveThinking && (
                <>
                  {item.thinkingSources && <MessageOrigin sources={item.thinkingSources} />}
                  <ThoughtNote
                    step={{ key: "thought:streaming", thinking: item.liveThinking }}
                    active
                    inline={chat}
                    reveal={matchKey === "thought:streaming"}
                  />
                </>
              )}
              {!chat && item.steps.length > 6 && !item.live && (
                <button className="worked-collapse" type="button" onClick={collapse}>
                  <ChevronRight className="-rotate-90" /> {t("Collapse")}
                </button>
              )}
            </div>
          </section>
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
