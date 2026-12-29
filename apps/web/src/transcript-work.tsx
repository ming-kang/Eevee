import type { BackgroundTaskId, TicketId } from "@eevee/protocol";
import { ChevronRight, KanbanSquare } from "lucide-react";
import { memo, useLayoutEffect, useRef, useState } from "react";
import { ticketAddress } from "./address.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { PlaceLink } from "./place-link.tsx";
import { useRichMarkdown } from "./rich-markdown.tsx";
import { TaskResultGroup } from "./task-notice.tsx";
import { ToolView } from "./tool-step.tsx";
import type { OpenRecord } from "./tool-step-action.ts";
import {
  isThoughtStep,
  isToolStep,
  type ThoughtStep,
  type TicketSource,
  type ToolStep,
  toolAnchor,
  type Worked,
} from "./transcript.ts";
import { useShineGate } from "./use-shine-gate.ts";
import {
  chatWorkOpen,
  type DispatchedWorker,
  dispatchedWorkers,
  failedSteps,
  stepChanges,
  stepHeading,
  summarizeWork,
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

const ThoughtNote = memo(function ThoughtNote({
  step,
  reveal,
  active,
}: {
  step: ThoughtStep;
  reveal: boolean;
  active?: boolean;
}) {
  return (
    <div
      className="worked-thought"
      data-reading-key={step.entryKey}
      data-transcript-key={step.key}
      data-match={reveal || undefined}
    >
      <Markdown source={step.thinking} streaming={active} richBlocks={false} />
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
  reveal?: { key: string };
  foldKey: string;
  matchKey?: string;
  flashing: boolean;
  onExpand: () => void;
  openRecord?: OpenRecord;
  jumpResult: (key: string) => void;
  onOpenTask: (taskId: BackgroundTaskId) => void;
}) {
  const { t, locale } = useI18n();
  const [choice, setChoice] = useState(() => workedFold(foldKey));
  const thoughtKey = `${foldKey}:thoughts`;
  const [thoughtChoice, setThoughtChoice] = useState(() => workedFold(thoughtKey) ?? false);
  const hasThoughts = !!item.liveThinking || item.steps.some(isThoughtStep);
  const [dismissed, dismiss] = useState<typeof reveal>();
  const showingTarget = !!reveal && dismissed !== reveal;
  const { tools, thoughts } = chatWorkOpen(
    item,
    !!choice,
    thoughtChoice,
    matchKey ?? (showingTarget ? reveal.key : undefined),
  );
  const hasTools = !!item.taskResults?.length || item.steps.some(isToolStep);
  const open = (hasTools && tools) || (hasThoughts && thoughts);
  const stepsRef = useRef<HTMLElement>(null);
  const shineRef = useShineGate<HTMLElement>();
  const pinnedRef = useRef(true);
  const anchor = useRef<{ step: Element; top: number }>(undefined);
  useLayoutEffect(() => {
    const node = stepsRef.current;
    const list = node?.firstElementChild;
    if (!open || !node || !list) return;
    const overflow = new ResizeObserver(() => {
      node.toggleAttribute("data-overflow", node.scrollHeight > node.clientHeight);
    });
    overflow.observe(node);
    overflow.observe(list);
    return () => overflow.disconnect();
  }, [open]);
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
    if (showingTarget) dismiss(reveal);
    if (channel === "tools") {
      setChoice(show);
    } else setThoughtChoice(show);
    storeWorkedFold(channel === "tools" ? foldKey : thoughtKey, show);
  }
  function collapse() {
    if (tools) toggle("tools");
    if (!item.followup && hasThoughts && thoughts) toggle("thoughts");
  }
  const thinking = !!item.liveThinking && !liveStep && !item.followup;
  const title = item.followup
    ? item.live
      ? t("Working in background…")
      : summary || t("Follow-up work")
    : item.live && !thinking
      ? (liveAction ?? t("Working"))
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
        {item.followup && !hasTools && !hasThoughts && (
          <span className="worked-status worked-title" data-live={item.live || undefined}>
            {title}
          </span>
        )}
        {(hasTools || (item.followup && hasThoughts)) && (
          <button
            type="button"
            className="worked-toggle"
            aria-expanded={tools}
            onClick={() => toggle("tools")}
            title={title !== summary && summary ? `${title} · ${summary}` : title}
          >
            <ChevronRight className="worked-chevron" aria-hidden="true" />
            <span className="worked-title" data-live={(item.live && !thinking) || undefined}>
              {title}
            </span>
            {diff.added + diff.removed > 0 && (
              <span className="worked-diff" aria-hidden="true">
                <span data-added>+{diff.added}</span> <span data-removed>−{diff.removed}</span>
              </span>
            )}
            {failed > 0 && (
              <span className="worked-failed">{t("{count} failed", { count: failed })}</span>
            )}
            {item.steps.some((step) => isToolStep(step) && step.status === "waiting") && (
              <span className="worked-waiting">{t("Waiting")}</span>
            )}
          </button>
        )}
        {hasThoughts && !item.followup && (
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
            // biome-ignore lint/a11y/noNoninteractiveTabindex: the bounded list must scroll by keyboard even with only thoughts.
            tabIndex={0}
            data-live={item.live || undefined}
            onScroll={(event) => {
              const node = event.currentTarget;
              pinnedRef.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 2;
            }}
          >
            <div className="worked-list">
              {tools && item.live && title !== summary && summary && (
                <div className="worked-summary">{summary}</div>
              )}
              {item.steps.map((step) =>
                isThoughtStep(step)
                  ? thoughts && (
                      <ThoughtNote
                        key={step.key}
                        step={step}
                        reveal={matchKey === step.key || (showingTarget && reveal.key === step.key)}
                      />
                    )
                  : tools && (
                      <ToolView
                        key={step.key}
                        step={step}
                        matchKey={matchKey}
                        flashing={flashing && reveal?.key === step.key}
                        live={item.live}
                        onOpenRecord={openRecord}
                        jumpResult={jumpResult}
                        onOpenTask={onOpenTask}
                      />
                    ),
              )}
              {tools && item.taskResults && (
                <TaskResultGroup
                  embedded
                  items={item.taskResults}
                  openTask={onOpenTask}
                  matchKey={matchKey}
                  reveal={showingTarget ? reveal : undefined}
                />
              )}
              {thoughts && item.liveThinking && (
                <>
                  {item.thinkingSources && <MessageOrigin sources={item.thinkingSources} />}
                  <ThoughtNote
                    step={{ key: "thought:streaming", thinking: item.liveThinking }}
                    active
                    reveal={matchKey === "thought:streaming"}
                  />
                </>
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
