import { type EeveeEvent, formatReportId, type Ticket } from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, errorMessage } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { useNow, useProjectSignal } from "./project-events.tsx";
import {
  buildTimeline,
  describeEvent,
  mergeTimelineEvents,
  relativeTime,
  type TimelineItem,
  type TimelineRun,
  type TimelineTarget,
  taskLabel,
  timelineItemTarget,
  timelineItemTone,
} from "./project-events-core.ts";
import { TicketResultDisclosure, TicketResultHistory } from "./ticket-results.tsx";
import { ticketResultRun } from "./ticket-results-core.ts";
import { Empty, ErrorLine } from "./ui.tsx";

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
  initiallyOpen,
  projectId,
  ticketId,
  open,
  now,
  currentSpecVersion,
}: {
  group: TimelineRun;
  initiallyOpen: boolean;
  now: number;
  projectId: string;
  ticketId: string;
  open: (target: TimelineTarget) => void;
  currentSpecVersion: number;
}) {
  const { t, locale } = useI18n();
  const [isOpen, setOpen] = useState(initiallyOpen);
  return (
    <section
      className="timeline-run"
      data-failed={group.failed || undefined}
      aria-label={group.run ? t("Run {run}", { run: group.run }) : t("Ticket")}
    >
      <button
        type="button"
        className="ticket-disclosure timeline-run-head"
        aria-expanded={isOpen}
        onClick={() => setOpen((current) => !current)}
      >
        <ChevronRight />
        <span>{group.run ? t("Run {run}", { run: group.run }) : t("Ticket")}</span>
        <span className="timeline-time">
          {relativeTime(group.at, Math.max(now, group.at), locale)}
        </span>
      </button>
      {isOpen && (
        <ol className="timeline-items">
          {[...group.items].reverse().map((item) => {
            const target = timelineItemTarget(item);
            const resultRun = ticketResultRun(item);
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
                {resultRun !== undefined ? (
                  <TicketResultDisclosure
                    projectId={projectId}
                    ticketId={ticketId}
                    run={resultRun}
                    label={
                      item.kind === "event" &&
                      item.event.type === "run.ended" &&
                      item.event.data.reportRef
                        ? `${formatReportId(resultRun)} · ${label}`
                        : label
                    }
                    at={at}
                    now={now}
                    currentSpecVersion={currentSpecVersion}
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
  projectId: string;
  ticket: Ticket;
  open: (target: TimelineTarget) => void;
}) {
  const { id: ticketId, specVersion: currentSpecVersion } = ticket;
  const { t } = useI18n();
  const now = useNow(RELATIVE_TIME_TICK_MS);
  const [events, setEvents] = useState<EeveeEvent[]>([]);
  const [more, setMore] = useState(false);
  const [trimmed, setTrimmed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(
    async (before: number | undefined, signal?: AbortSignal) => {
      const page = await api.listTicketEvents(projectId, ticketId, {
        limit: PAGE_SIZE,
        ...(before === undefined ? {} : { before }),
        ...(signal ? { signal } : {}),
      });
      if (signal?.aborted) return;
      setEvents((current) => mergeTimelineEvents(current, page.events));
      setMore(page.more);
      setTrimmed(!page.more && page.trimmedBefore !== undefined);
      setLoaded(true);
      setError("");
    },
    [projectId, ticketId],
  );
  useEffect(() => {
    const controller = new AbortController();
    load(undefined, controller.signal).catch((cause) => {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    });
    return () => controller.abort();
  }, [load]);
  useProjectSignal((signal) => {
    if (signal.type === "event") {
      if (signal.event.ticketId === ticketId)
        setEvents((current) => mergeTimelineEvents(current, [signal.event]));
    } else {
      load(undefined).catch((cause) => setError(errorMessage(cause)));
    }
  });
  const runs = useMemo(() => buildTimeline(events), [events]);
  const loadEarlier = () => {
    const oldest = events[0]?.seq;
    if (oldest === undefined || busy) return;
    setBusy(true);
    load(oldest)
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };
  if (!loaded && !error) return null;
  return (
    <div className="ticket-timeline scroll">
      <ErrorLine message={error} />
      {error && (
        <button
          type="button"
          className="button"
          onClick={() => {
            if (loaded && more) loadEarlier();
            else void load(undefined).catch((cause) => setError(errorMessage(cause)));
          }}
        >
          {t("Retry")}
        </button>
      )}
      {loaded && !runs.length && !trimmed && <Empty>{t("No events yet.")}</Empty>}
      {runs.map((group, index) => (
        <TimelineGroup
          key={group.run ?? 0}
          group={group}
          initiallyOpen={index === 0}
          now={now}
          projectId={projectId}
          ticketId={ticketId}
          open={open}
          currentSpecVersion={currentSpecVersion}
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
        currentSpecVersion={currentSpecVersion}
      />
    </div>
  );
}
