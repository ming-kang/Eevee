import { RefreshCw, Search, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { useQuery } from "../../lib/use-query.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { useProject } from "../../store/projects-store.ts";
import { EmptyState, ErrorBanner, IconButton, SegmentedControl, Spinner } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import { BoardQuestions } from "./BoardQuestions.tsx";
import {
  groupPending,
  groupTickets,
  historyWindow,
  selectedGroup,
  type TicketGroupId,
  ticketQuery,
} from "./board-model.ts";
import { labels } from "./labels.ts";
import {
  type BoardPreferences,
  placeTickets,
  readPreferences,
  savePreferences,
} from "./placement.ts";
import { TicketGroup } from "./TicketGroup.tsx";
import { useTicketActions } from "./use-ticket-actions.tsx";
import "./board.css";

function useBoard(active: boolean) {
  const { projectId, q, mode } = useProjectRoute();
  const query = ticketQuery(q ?? "");
  const project = useProject(projectId, { active });
  const [reload, setReload] = useState(0);
  const manual = useQuery(`${projectId}/board/${reload}`, active && reload > 0, async (signal) => ({
    previous: project,
    state: await client.getProjectState(projectId, signal),
  }));
  const state = manual.data?.previous === project ? manual.data.state : project;
  const { counts, tickets, questions, history } = state;
  const search = useQuery(
    JSON.stringify([
      projectId,
      query,
      counts?.totalTickets,
      counts?.openTickets,
      project.reconnects,
    ]),
    active && !!query && !project.removed,
    async (signal) => {
      await new Promise((resolve) => setTimeout(resolve, 180));
      signal.throwIfAborted();
      return client.searchTickets(projectId, { q: query, limit: 100 }, signal);
    },
  );
  const [preferences, setPreferences] = useState(() => readPreferences(projectId));
  function changePreferences(next: BoardPreferences) {
    savePreferences(projectId, next);
    setPreferences(next);
  }
  const index = useMemo(() => new Map(tickets.map((ticket) => [ticket.id, ticket])), [tickets]);
  const groups = useMemo(() => {
    if (query) {
      const hits = search.data?.tickets.map((ticket) => index.get(ticket.id) ?? ticket) ?? [];
      return groupTickets(hits, [], "rank");
    }
    const { open, closed } = groupTickets(tickets);
    return { open: placeTickets(open, preferences), closed };
  }, [index, preferences, query, search.data, tickets]);
  const pending = useMemo(() => groupPending(questions), [questions]);
  const group = selectedGroup(mode, query ? search.data?.tickets[0] : undefined);
  const totals = {
    open: query ? groups.open.length : (counts?.openTickets ?? 0),
    closed: query ? groups.closed.length : counts ? counts.totalTickets - counts.openTickets : 0,
  };
  const window =
    query ||
    (group === "open"
      ? "open"
      : `${reload}/${history?.tickets}/${historyWindow(groups.closed, totals.closed, project.reconnects)}`);
  function refresh() {
    if (query) search.refresh();
    else setReload((revision) => revision + 1);
  }
  return {
    ...pending,
    group,
    totals,
    index,
    query,
    window,
    preferences,
    changePreferences,
    rows: groups[group],
    cursor: query || group === "open" ? undefined : history,
    more: search.data?.more,
    removed: project.removed,
    ready: query ? !!search.data : !!counts,
    error: query ? search.error : (manual.error ?? project.error),
    refreshing: query ? search.loading : manual.loading,
    refresh,
  };
}

export function BoardSurface({ active }: SurfaceProps) {
  const route = useProjectRoute();
  const text = labels[useLocale()];
  const board = useBoard(active);
  const { requestAction, dialog } = useTicketActions(active, board.byTicket, board.refresh);
  const scroll = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useScrollMemory(
    `${route.projectId}/board/${board.group}/${board.query}`,
    scroll,
    active && board.ready,
  );
  function updateSearch(q: string) {
    navigate({ ...route, q: q || undefined }, { replace: true });
  }

  return (
    <div className="panel-scroll bd-scroll" ref={scroll}>
      <section className="bd-sheet">
        <header className="bd-heading">
          <h1>{text.tickets}</h1>
          <IconButton
            className="bd-refresh"
            aria-label={text.refresh}
            loading={board.refreshing}
            onClick={board.refresh}
          >
            <RefreshCw size={14} aria-hidden="true" />
          </IconButton>
          {active && <BoardQuestions pending={board.pending} tickets={board.index} />}
        </header>
        <div className="bd-filters">
          <SegmentedControl<TicketGroupId>
            label={text.status}
            value={board.group}
            options={[
              {
                value: "open",
                label: text.openGroup,
                count: board.ready ? board.totals.open : undefined,
              },
              {
                value: "closed",
                label: text.closedGroup,
                count: board.ready ? board.totals.closed : undefined,
              },
            ]}
            onChange={(mode) =>
              navigate({ ...route, mode: mode === "open" && !board.query ? undefined : mode })
            }
          />
          <div className="bd-search">
            <Search size={14} aria-hidden="true" />
            <input
              ref={search}
              type="search"
              aria-label={text.search}
              placeholder={text.search}
              value={route.q ?? ""}
              onChange={(event) => updateSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && route.q && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  updateSearch("");
                }
              }}
            />
            {route.q && (
              <IconButton
                size="sm"
                aria-label={text.clear}
                onClick={() => {
                  updateSearch("");
                  search.current?.focus();
                }}
              >
                <X size={15} aria-hidden="true" />
              </IconButton>
            )}
          </div>
        </div>
        {board.error != null && <ErrorBanner error={board.error} onRetry={board.refresh} />}
        {board.removed ? (
          <EmptyState title={text.removed} />
        ) : !board.ready ? (
          board.error == null && (
            <div className="bd-loading">
              <Spinner />
            </div>
          )
        ) : (
          <>
            {board.more && <p className="bd-notice">{text.moreResults}</p>}
            <TicketGroup
              key={`${board.group}:${board.window}`}
              active={active}
              closed={board.group === "closed"}
              searching={!!board.query}
              tickets={board.rows}
              total={board.totals[board.group]}
              cursor={board.cursor}
              windowKey={board.window}
              byTicket={board.byTicket}
              requestAction={requestAction}
              preferences={board.preferences}
              changePreferences={board.changePreferences}
            />
          </>
        )}
      </section>
      {dialog}
    </div>
  );
}
