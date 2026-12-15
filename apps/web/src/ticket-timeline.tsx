import type { EeveeEvent } from "@eevee/protocol";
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
  taskLabel,
  timelineItemTone,
} from "./project-events-core.ts";
import { Empty, ErrorLine } from "./ui.tsx";

const PAGE_SIZE = 100;
const RELATIVE_TIME_TICK_MS = 30_000;

type TimelineTarget =
  | { readonly kind: "report" }
  | { readonly kind: "run" }
  | { readonly kind: "task"; readonly taskId: string };

function itemTarget(item: TimelineItem): TimelineTarget | undefined {
  if (item.kind === "task") return { kind: "task", taskId: item.taskId };
  if (item.kind === "progress") return undefined;
  if (item.event.type === "run.ended") return { kind: "report" };
  if (item.event.type === "run.steered") return { kind: "run" };
  return undefined;
}

function itemKey(item: TimelineItem): string {
  if (item.kind === "task") return `task:${item.taskId}`;
  return `event:${item.event.seq}`;
}

function itemAt(item: TimelineItem): number {
  if (item.kind === "task") return (item.ended ?? item.started)?.at ?? 0;
  return item.event.at;
}

export function TicketTimeline({
  projectId,
  ticketId,
  open,
}: {
  projectId: string;
  ticketId: string;
  open: (target: TimelineTarget) => void;
}) {
  const { t, locale } = useI18n();
  const now = useNow(RELATIVE_TIME_TICK_MS);
  const [events, setEvents] = useState<EeveeEvent[]>([]);
  const [more, setMore] = useState(false);
  const [trimmed, setTrimmed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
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
  if (!loaded) return <ErrorLine message={error} />;
  if (!runs.length) return <Empty>{t("No events yet.")}</Empty>;
  return (
    <div className="ticket-timeline scroll">
      <ErrorLine message={error} />
      {runs.map((group, index) => {
        const key = String(group.run ?? 0);
        const isOpen = index === 0 ? !collapsed.has(key) : expanded.has(key);
        const toggle = () => {
          if (index === 0) {
            setCollapsed((current) => {
              const next = new Set(current);
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            });
          } else {
            setExpanded((current) => {
              const next = new Set(current);
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            });
          }
        };
        return (
          <section
            key={key}
            className="timeline-run"
            data-failed={group.failed || undefined}
            aria-label={group.run ? t("Run {run}", { run: group.run }) : t("Ticket")}
          >
            <button
              type="button"
              className="ticket-disclosure timeline-run-head"
              aria-expanded={isOpen}
              onClick={toggle}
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
                  const target = itemTarget(item);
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
                      <span className="timeline-time">
                        {relativeTime(at, Math.max(now, at), locale)}
                      </span>
                    </>
                  );
                  return (
                    <li key={itemKey(item)} data-tone={timelineItemTone(item)}>
                      {target ? (
                        <button
                          type="button"
                          className="timeline-item"
                          onClick={() => open(target)}
                        >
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
      })}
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
    </div>
  );
}
