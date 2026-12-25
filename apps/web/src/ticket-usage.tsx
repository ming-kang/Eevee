import type { ProjectId, TicketId, TicketUsage } from "@eevee/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { useProjectState } from "./project-events.tsx";
import { ticketUsageLabel, ticketUsageStale } from "./ticket-usage-core.ts";

export function useTicketUsage(projectId: ProjectId): Readonly<Record<string, TicketUsage>> {
  const [revision, setRevision] = useState(0);
  const running = useRef(new Map<TicketId, number>());
  const state = useProjectState();
  const previous = useRef(state);
  useEffect(() => {
    if (previous.current === state) return;
    previous.current = state;
    if (ticketUsageStale(state, running.current)) setRevision((value) => value + 1);
  }, [state]);
  const load = useCallback(
    (signal: AbortSignal) => api.getProjectTicketUsage(projectId, signal),
    [projectId],
  );
  const { data } = useQuery(load, revision, true, { cacheKey: `ticket-usage:${projectId}` });
  return data?.projectId === projectId ? data.tickets : {};
}

export function TicketUsageBadge({
  usage,
  detailed = false,
}: {
  usage: TicketUsage | undefined;
  detailed?: boolean;
}) {
  const { t, locale } = useI18n();
  const label = ticketUsageLabel(usage);
  if (!usage || !label) return null;
  const number = new Intl.NumberFormat(locale);
  const title = [
    t("Usage"),
    `${t("Input")}: ${number.format(usage.input)}`,
    `${t("Output")}: ${number.format(usage.output)}`,
    `${t("Cache read")}: ${number.format(usage.cacheRead)}`,
    `${t("Cache write")}: ${number.format(usage.cacheWrite)}`,
    `${t("Total tokens")}: ${number.format(usage.totalTokens)}`,
    ...(label.cost ? [`${t("Cost")}: ${label.cost}`] : []),
  ].join("\n");
  const text = detailed
    ? [t("{count} tokens", { count: label.tokens }), label.cost].filter(Boolean).join(" · ")
    : (label.cost ?? t("{count} tokens", { count: label.tokens }));
  return (
    <span className="ticket-usage" title={title}>
      <span className="sr-only">{t("Usage")}: </span>
      {text}
    </span>
  );
}
