import type { AgentRef, BackgroundTaskRecord, TicketId } from "@eevee/protocol";
import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { useQuery } from "../../lib/use-query.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { useTasks } from "../../store/tasks-store.ts";
import { useTicket } from "../../store/ticket-store.ts";
import { Button, EmptyState, ErrorBanner, Spinner } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import { labels } from "./labels.ts";
import { TaskDetails } from "./TaskDetails.tsx";
import { type Filters, TaskHeading } from "./TaskHeading.tsx";
import { focusOpenTask, TaskRowView } from "./TaskRowView.tsx";
import { filterTasks, groupHeaderLabel, PAGE_SIZE, taskLookupId, taskWindow } from "./task-view.ts";

function TicketTasks({ ticketId, active }: SurfaceProps & { ticketId: TicketId }) {
  const route = useProjectRoute();
  const { ticket, error, refresh, loading } = useTicket(route.projectId, ticketId, { active });
  const t = labels[useLocale()];
  return (
    <div className="tk-surface panel-stack">
      <TaskHeading ticketId={ticketId} loading={loading} refresh={refresh} />
      <div className="tk-scroll">
        <div className="tk-sheet">
          {error !== undefined && <ErrorBanner error={error} onRetry={refresh} />}
          {!ticket && loading && <Spinner />}
          {ticket &&
            (ticket.workers.length === 0 ? (
              <EmptyState title={t.noWorkers} />
            ) : (
              <>
                <h2 className="tk-muted">{t.chooseWorker}</h2>
                <div className="tk-choices">
                  {ticket.workers.map((worker) => (
                    <Button
                      key={worker.id}
                      variant="subtle"
                      title={worker.title}
                      onClick={() => navigate({ ...route, workerId: worker.id })}
                    >
                      <span className="tk-id">{worker.id}</span>
                      <span>{worker.title}</span>
                    </Button>
                  ))}
                </div>
              </>
            ))}
        </div>
      </div>
    </div>
  );
}

const initial: Filters = { filter: "all", query: "" };

function savedLimit(key: string) {
  try {
    const saved = Number(sessionStorage.getItem(key));
    if (Number.isSafeInteger(saved) && saved >= PAGE_SIZE) return saved;
  } catch {}
  return PAGE_SIZE;
}

function TaskList({
  owner,
  active,
  scrollKey,
}: SurfaceProps & { owner: AgentRef; scrollKey: string }) {
  const route = useProjectRoute();
  const { projectId, taskId } = route;
  const { tasks, activeTasks, finishedTasks, loaded, loading, error, refresh, update } = useTasks(
    projectId,
    owner,
    { active },
  );
  const locale = useLocale();
  const t = labels[locale];
  const [filters, setFilters] = useState(initial);
  const { filter, query } = filters;
  const scroll = useRef<HTMLDivElement>(null);
  const pageKey = `eevee:task-window:${scrollKey}`;
  const [limit, setLimit] = useState(() => savedLimit(pageKey));
  const lookup = taskLookupId(query);
  const capped = finishedTasks.length >= 100;
  const listed = taskId && tasks.find((task) => task.id === taskId);
  const missing = !!taskId && loaded && !listed && error === undefined;
  const extra = useQuery(
    JSON.stringify([projectId, owner, taskId]),
    active && missing,
    async (signal) => {
      if (!taskId) return;
      return (await client.readTask(projectId, owner, taskId, { signal, mode: "tail", bytes: 1 }))
        .task;
    },
  );
  const selected = listed ?? extra.data;
  const running = active ? filterTasks(activeTasks, filter, query) : [];
  const recent = active ? filterTasks(finishedTasks, filter, query) : [];
  const matches = [...running, ...recent];
  if (active && missing && extra.data) matches.push(...filterTasks([extra.data], filter, query));
  const { rows, hasMore } = taskWindow(matches, limit, taskId);
  const found = !!selected;
  const visible = !!selected && rows.includes(selected);
  useLayoutEffect(() => {
    if (rows.length > limit) setLimit(rows.length);
    if (limit > PAGE_SIZE) {
      try {
        sessionStorage.setItem(pageKey, String(limit));
      } catch {}
    }
  }, [rows.length, limit, pageKey]);
  useScrollMemory(scrollKey, scroll, active && loaded, "start");
  useLayoutEffect(() => {
    if (!active || !loaded || !taskId) return;
    if (!found) scroll.current?.scrollTo(0, 0);
    else if (!visible) setFilters(initial);
    else focusOpenTask(taskId);
  }, [active, loaded, taskId, found, visible]);

  function toggle(task: BackgroundTaskRecord) {
    navigate({ ...route, taskId: task.id === taskId ? undefined : task.id }, { replace: true });
  }
  function changeFilters(next: Filters) {
    if (taskId && (!selected || !filterTasks([selected], next.filter, next.query).length)) {
      navigate({ ...route, taskId: undefined }, { replace: true });
    }
    setFilters(next);
    scroll.current?.scrollTo(0, 0);
  }
  function locate() {
    if (!lookup) return;
    setFilters({ filter: "all", query: lookup });
    if (taskId === lookup) focusOpenTask(lookup);
    else navigate({ ...route, taskId: lookup }, { replace: true });
  }
  if (!active) return null;
  const empty = query.trim()
    ? t.noMatches
    : filter === "active"
      ? t.noActive
      : filter === "failed"
        ? t.noFailed
        : t.noTasks;
  return (
    <div className="tk-surface panel-stack">
      <TaskHeading
        owner={owner}
        refresh={refresh}
        loading={loading}
        filters={filters}
        onChange={changeFilters}
        count={activeTasks.length}
        capped={capped}
        onLocate={locate}
      />
      <section
        className="tk-scroll"
        ref={scroll}
        aria-label={t.title}
        onKeyDown={(event) => {
          if (
            event.key !== "Escape" ||
            !selected ||
            event.defaultPrevented ||
            event.nativeEvent.isComposing ||
            !(event.target instanceof Element) ||
            event.target.closest("dialog,input,[role=dialog]")
          )
            return;
          event.preventDefault();
          focusOpenTask(selected.id);
          toggle(selected);
        }}
      >
        <div className="tk-sheet">
          {error !== undefined && <ErrorBanner error={error} onRetry={refresh} />}
          {((!loaded && error === undefined) || (missing && extra.loading)) && <Spinner />}
          {missing && extra.error !== undefined && (
            <div className="tk-missing">
              <ErrorBanner
                error={extra.error}
                title={`${t.notFound} · ${taskId}`}
                onRetry={extra.refresh}
              />
            </div>
          )}
          {loaded && !rows.length && !taskId && error === undefined && (
            <EmptyState
              title={empty}
              action={
                lookup && (
                  <Button variant="outline" onClick={locate}>
                    {t.lookup(lookup)}
                  </Button>
                )
              }
            />
          )}
          {rows.map((task) => {
            const expanded = task.id === taskId;
            return (
              <Fragment key={task.id}>
                {task === running[0] && (
                  <h2 className="tk-group">{groupHeaderLabel("active", locale)}</h2>
                )}
                {task === recent[0] && (
                  <h2 className="tk-group">{groupHeaderLabel(filter, locale)}</h2>
                )}
                <TaskRowView task={task} onToggle={toggle} expanded={expanded}>
                  {expanded && (
                    <TaskDetails
                      projectId={projectId}
                      owner={owner}
                      task={task}
                      active={active}
                      update={update}
                    />
                  )}
                </TaskRowView>
              </Fragment>
            );
          })}
          {hasMore && (
            <Button className="tk-more-tasks" onClick={() => setLimit(limit + PAGE_SIZE)}>
              {t.nextPage}
            </Button>
          )}
          {capped && <p className="tk-range tk-muted">{t.range}</p>}
        </div>
      </section>
    </div>
  );
}

export function TasksSurface({ active }: SurfaceProps) {
  const { projectId, ticketId, workerId } = useProjectRoute();
  if (ticketId && !workerId) return <TicketTasks ticketId={ticketId} active={active} />;
  const owner: AgentRef =
    ticketId && workerId ? { kind: "worker", ticketId, workerId } : { kind: "router" };
  const key = `tasks-scroll:${JSON.stringify([projectId, ticketId ?? "", workerId ?? ""])}`;
  return <TaskList key={key} active={active} owner={owner} scrollKey={key} />;
}
