import type { ProjectId, Ticket } from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.ts";
import { type Problem, toActionProblem, toProblem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { useViewState } from "./navigation.ts";
import { useNow, useProjectSignal } from "./project-events.tsx";
import {
  applyTimelineEarlierPage,
  applyTimelineRefresh,
  buildTimeline,
  describeEvent,
  EMPTY_TIMELINE_WINDOW,
  loadTimelineRefresh,
  relativeTime,
  type TimelineItem,
  type TimelineRun,
  type TimelineTarget,
  type TimelineWindow,
  taskLabel,
  ticketTimelineStale,
  timelineItemTarget,
  timelineItemTone,
} from "./project-events-core.ts";
import { TicketResultHistory, TicketResultLink } from "./ticket-results.tsx";
import { ticketResultWorker } from "./ticket-results-core.ts";
import { Empty, ErrorLine } from "./ui.tsx";
import { workerDisplayName } from "./worker-targets.ts";

const PAGE_SIZE = 100;
const RELATIVE_TIME_TICK_MS = 30_000;

function itemKey(item: TimelineItem): string {
  if (item.kind === "task") return `task:${item.taskId}`;
  return `event:${item.event.seq}`;
}

function itemAt(item: TimelineItem): number {
  if (item.kind === "task") return (item.ended ?? item.started)?.at ?? 0;
  return item.event.at;
}

function TimelineGroup({
  group,
  title,
  viewKey,
  initiallyOpen,
  open,
  now,
}: {
  group: TimelineRun;
  title: string;
  viewKey: string;
  initiallyOpen: boolean;
  now: number;
  open: (target: TimelineTarget) => void;
}) {
  const { t, locale } = useI18n();
  const [isOpen, setOpen] = useViewState(viewKey, initiallyOpen);
  return (
    <section className="timeline-run" data-failed={group.failed || undefined} aria-label={title}>
      <button
        type="button"
        className="ticket-disclosure timeline-run-head"
        aria-expanded={isOpen}
        onClick={() => setOpen(!isOpen)}
      >
        <ChevronRight />
        <span className="truncate">{title}</span>
        <span className="timeline-time">
          {relativeTime(group.at, Math.max(now, group.at), locale)}
        </span>
      </button>
      {isOpen && (
        <ol className="timeline-items">
          {[...group.items].reverse().map((item) => {
            const target = timelineItemTarget(item);
            const resultWorker = ticketResultWorker(item);
            const label =
              item.kind === "task"
                ? taskLabel(item, t)
                : describeEvent(item.event, t) +
                  (item.kind === "progress" && item.count > 1
                    ? ` ${t("×{count}", { count: item.count })}`
                    : "");
            const at = itemAt(item);
            const content = (
              <>
                <span className="timeline-dot" aria-hidden="true" />
                <span className="timeline-label" title={label}>
                  {label}
                </span>
                <span className="timeline-time">{relativeTime(at, Math.max(now, at), locale)}</span>
              </>
            );
            return (
              <li key={itemKey(item)} data-tone={timelineItemTone(item)}>
                {resultWorker !== undefined ? (
                  <TicketResultLink
                    workerId={resultWorker}
                    label={
                      item.kind === "event" &&
                      item.event.type === "run.ended" &&
                      item.event.data.reportRef
                        ? `${resultWorker} · ${label}`
                        : label
                    }
                    at={at}
                    now={now}
                  />
                ) : target ? (
                  <button type="button" className="timeline-item" onClick={() => open(target)}>
                    {content}
                  </button>
                ) : (
                  <div className="timeline-item">{content}</div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

export function TicketTimeline({
  projectId,
  ticket,
  open,
}: {
  projectId: ProjectId;
  ticket: Ticket;
  open: (target: TimelineTarget) => void;
}) {
  const { id: ticketId } = ticket;
  const { t } = useI18n();
  const now = useNow(RELATIVE_TIME_TICK_MS);
  const [windowState, setWindowState] = useState<TimelineWindow>(EMPTY_TIMELINE_WINDOW);
  const windowRef = useRef(windowState);
  windowRef.current = windowState;
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem>();
  const [failedAction, setFailedAction] = useState<"earlier" | "refresh">();
  const refreshController = useRef<AbortController | undefined>(undefined);
  const earlierController = useRef<AbortController | undefined>(undefined);

  const fetchPage = useCallback(
    (before: number | undefined, signal?: AbortSignal) =>
      api.listTicketEvents(projectId, ticketId, {
        limit: PAGE_SIZE,
        ...(before === undefined ? {} : { before }),
        ...(signal ? { signal } : {}),
      }),
    [projectId, ticketId],
  );

  const refresh = useCallback(async () => {
    refreshController.current?.abort();
    const controller = new AbortController();
    refreshController.current = controller;
    const { signal } = controller;
    try {
      const stopAtSeq = windowRef.current.events.at(-1)?.seq;
      const result = await loadTimelineRefresh((before) => fetchPage(before, signal), stopAtSeq);
      if (signal.aborted) return;
      setWindowState((current) => applyTimelineRefresh(current, result));
      setLoaded(true);
      setError(undefined);
      setFailedAction(undefined);
    } catch (cause) {
      if (!signal.aborted) {
        const problem = toProblem(cause);
        if (problem.offline) return;
        setError(problem);
        setFailedAction("refresh");
      }
    }
  }, [fetchPage]);

  useEffect(() => {
    setWindowState(EMPTY_TIMELINE_WINDOW);
    windowRef.current = EMPTY_TIMELINE_WINDOW;
    setLoaded(false);
    setBusy(false);
    setError(undefined);
    setFailedAction(undefined);
    void refresh();
    return () => {
      refreshController.current?.abort();
      earlierController.current?.abort();
    };
  }, [refresh]);

  useProjectSignal((signal) => {
    if (ticketTimelineStale(signal, ticketId)) void refresh();
  });

  const { events, more, trimmed } = windowState;
  const runs = useMemo(() => buildTimeline(events), [events]);

  const loadEarlier = () => {
    const oldest = events[0]?.seq;
    if (oldest === undefined || busy) return;
    earlierController.current?.abort();
    const controller = new AbortController();
    earlierController.current = controller;
    setBusy(true);
    fetchPage(oldest, controller.signal)
      .then(
        (page) => {
          if (controller.signal.aborted) return;
          setWindowState((current) => applyTimelineEarlierPage(current, page));
          setLoaded(true);
          setError(undefined);
          setFailedAction(undefined);
        },
        (cause) => {
          if (!controller.signal.aborted) {
            setError(toActionProblem(cause));
            setFailedAction("earlier");
          }
        },
      )
      .finally(() => {
        if (earlierController.current === controller) setBusy(false);
      });
  };

  const groupTitle = ({ workerId }: TimelineRun) => {
    const worker = ticket.workers.find(({ id }) => id === workerId);
    return worker ? workerDisplayName(worker) : (workerId ?? t("Ticket"));
  };

  if (!loaded && !error) return null;
  return (
    <div className="ticket-timeline">
      <ErrorLine message={error} />
      {error && (
        <button
          type="button"
          className="button"
          onClick={() => {
            if (failedAction === "earlier") loadEarlier();
            else void refresh();
          }}
        >
          {t("Retry")}
        </button>
      )}
      {loaded && !runs.length && !trimmed && <Empty>{t("No events yet.")}</Empty>}
      {runs.map((group, index) => (
        <TimelineGroup
          key={group.workerId ?? 0}
          group={group}
          title={groupTitle(group)}
          viewKey={`timeline:${ticketId}:${group.workerId ?? "ticket"}`}
          initiallyOpen={index === 0}
          now={now}
          open={open}
        />
      ))}
      {more ? (
        <button
          type="button"
          className="transcript-action timeline-earlier"
          disabled={busy}
          onClick={loadEarlier}
        >
          {t("Load earlier events")}
        </button>
      ) : (
        trimmed && <p className="timeline-trimmed">{t("Older events were trimmed.")}</p>
      )}
      <TicketResultHistory
        key={`${projectId}:${ticketId}`}
        projectId={projectId}
        ticketId={ticketId}
        events={events}
        now={now}
      />
    </div>
  );
}
