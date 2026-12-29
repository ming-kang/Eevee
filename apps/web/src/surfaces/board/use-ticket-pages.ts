import type {
  ProjectHistoryCursor,
  ProjectHistoryPage,
  ProjectId,
  TicketSummary,
} from "@eevee/protocol";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { useProjectRoute } from "../../router-store.ts";
import { onProjectRemoved } from "../../store/project-removal.ts";
import { groupTickets, pageAfterResize, pageRange } from "./board-model.ts";
import { labels } from "./labels.ts";
import type { BoardPreferences } from "./placement.ts";

type Page = { key: string; page: number; size: number; older: ProjectHistoryPage };
const openPages = new Map<ProjectId, Page>();
const closedPages = new Map<ProjectId, Page>();
onProjectRemoved((projectId) => {
  openPages.delete(projectId);
  closedPages.delete(projectId);
});

export type PageProps = {
  active: boolean;
  closed: boolean;
  searching: boolean;
  tickets: TicketSummary[];
  total: number;
  cursor?: ProjectHistoryCursor;
  windowKey: string;
  preferences: BoardPreferences;
  changePreferences: (value: BoardPreferences) => void;
};

export function useTicketPages({
  active,
  tickets,
  total,
  closed,
  searching,
  cursor,
  windowKey,
  preferences,
  changePreferences,
}: PageProps) {
  const { projectId } = useProjectRoute();
  const text = labels[useLocale()];
  const { size } = preferences;
  const cache = closed ? closedPages : openPages;
  const stored = searching ? undefined : cache.get(projectId);
  const saved = stored?.key === windowKey ? stored : undefined;
  const [requested, setPage] = useState(() =>
    saved ? pageAfterResize(total, saved.page, saved.size, size) : 1,
  );
  const [older, setOlder] = useState<ProjectHistoryPage>(
    () => saved?.older ?? { tickets: [], history: cursor },
  );
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<{ error: unknown; page: number }>();
  const request = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    if (!active) return;
    setLoading(false);
    return () => {
      request.current?.abort();
      request.current = undefined;
    };
  }, [active]);

  const rows = useMemo(
    () => (older.tickets.length ? groupTickets(tickets, older.tickets).closed : tickets),
    [tickets, older.tickets],
  );
  const range = pageRange(total, requested, size);
  const visible = rows.slice(range.start, range.end);
  const incomplete = range.end > rows.length;
  useLayoutEffect(() => {
    if (!active || searching) return;
    cache.set(projectId, { key: windowKey, page: range.page, size, older });
  }, [active, cache, projectId, windowKey, range.page, size, older, searching]);

  async function go(page: number) {
    if (request.current || !active) return;
    setFailure(undefined);
    if (pageRange(total, page, size).end <= rows.length) {
      setPage(page);
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    try {
      if (!older.history) throw new Error(text.historyError);
      const batch = await client.getProjectHistory(projectId, older.history, controller.signal);
      if (controller.signal.aborted) return;
      if (
        !batch.tickets.length ||
        (batch.history && batch.history.tickets >= older.history.tickets)
      ) {
        throw new Error(text.historyError);
      }
      setOlder({ tickets: [...older.tickets, ...batch.tickets], history: batch.history });
      setPage(page);
    } catch (error) {
      if (!controller.signal.aborted) setFailure({ error, page });
    } finally {
      if (!controller.signal.aborted) {
        request.current = undefined;
        setLoading(false);
      }
    }
  }

  function resize(nextSize: number) {
    setPage(pageAfterResize(total, range.page, size, nextSize));
    changePreferences({ ...preferences, size: nextSize });
    setFailure(undefined);
  }

  return { ...range, size, visible, incomplete, go, resize, loading, failure };
}
