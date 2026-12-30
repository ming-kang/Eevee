import type { AgentRef, BackgroundTaskId, ProjectId, TicketId } from "@eevee/protocol";
import { useLayoutEffect, useReducer, useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { useQuery } from "../../lib/use-query.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { lookupTask, useTaskList } from "../../store/task-list.ts";
import { useTicket } from "../../store/ticket-store.ts";
import { Button, ErrorBanner, Spinner } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import { labels } from "./labels.ts";
import { TaskDetails } from "./TaskDetails.tsx";
import { DetailHeading, type Filters, type Popup, TaskHeading } from "./TaskHeading.tsx";
import { TaskRowView } from "./TaskRowView.tsx";
import { listPosition, scopeKey } from "./task-memory.ts";
import { filterTasks, PAGE_SIZE, taskWindow } from "./task-view.ts";

function TicketTasks({ ticketId, active }: SurfaceProps & { ticketId: TicketId }) {
  const route = useProjectRoute();
  const { ticket, error, refresh, loading } = useTicket(route.projectId, ticketId, { active });
  const t = labels[useLocale()];
  return (
    <div className="tk-surface panel-stack">
      <header className="tk-toolbar">{ticketId}</header>
      <div className="tk-scroll">
        {error !== undefined && <ErrorBanner error={error} onRetry={refresh} />}
        {!ticket && loading && <Spinner />}
        {ticket?.workers.length === 0 && <div className="tk-empty">{t.noWorkers}</div>}
        {ticket?.workers.map((worker) => (
          <Button
            key={worker.id}
            className="tk-choice"
            title={worker.title}
            onClick={() => navigate({ ...route, workerId: worker.id, taskId: undefined })}
          >
            <span>{worker.id}</span>
            <span>{worker.title}</span>
          </Button>
        ))}
      </div>
    </div>
  );
}

type Props = {
  projectId: ProjectId;
  owner?: AgentRef;
  taskId?: BackgroundTaskId;
  select: (id?: BackgroundTaskId) => void;
  popup?: Popup;
};
type List = ReturnType<typeof useTaskList>;

function TaskList({ projectId, owner, select, popup, list }: { list: List } & Props) {
  const t = labels[useLocale()];
  const { activeTasks, finishedTasks, loaded, error, refresh } = list;
  const scroll = useRef<HTMLDivElement>(null);
  const [position] = useState(() => listPosition(scopeKey(projectId, owner)));
  const [filters, setFilters] = useState(position.filters);
  const [limit, setLimit] = useState(position.limit);
  const { finished, reason, query } = filters;
  const matches = filterTasks(
    finished ? finishedTasks : activeTasks,
    finished ? reason : "all",
    query,
  );
  const { rows, hasMore } = taskWindow(matches, limit);
  const empty =
    query.trim() || (finished && reason !== "all")
      ? t.noMatches
      : finished
        ? t.noFinished
        : t.noActive;
  function change(next: Filters) {
    setFilters(next);
    setLimit(PAGE_SIZE);
    position.filters = next;
    position.limit = PAGE_SIZE;
    position.scroll = 0;
    position.focus = undefined;
    scroll.current?.scrollTo(0, 0);
  }
  function open(id: BackgroundTaskId) {
    position.focus = id;
    position.scroll = scroll.current?.scrollTop ?? 0;
    select(id);
  }
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node || !loaded || document.activeElement?.closest(".tk-search")) return;
    node.scrollTop = position.scroll;
    const row =
      position.focus && node.querySelector<HTMLElement>(`[data-task-id="${position.focus}"]`);
    if (row) {
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: "nearest" });
    } else
      node.parentElement
        ?.querySelector<HTMLElement>(".tk-tabs [aria-pressed=true]")
        ?.focus({ preventScroll: true });
  }, [loaded, position]);
  return (
    <>
      <TaskHeading filters={filters} change={change} open={open} owner={owner} popup={popup} />
      <div
        ref={scroll}
        className="tk-scroll"
        onScroll={(event) => {
          position.scroll = event.currentTarget.scrollTop;
        }}
      >
        {error !== undefined && <ErrorBanner error={error} onRetry={refresh} />}
        {!loaded && !rows.length && error === undefined && <Spinner />}
        {loaded && !rows.length && error === undefined && <div className="tk-empty">{empty}</div>}
        {rows.map((task) => (
          <TaskRowView key={task.id} task={task} open={() => open(task.id)} />
        ))}
        {hasMore && (
          <Button
            className="tk-more-tasks"
            onClick={() => {
              position.limit = limit + PAGE_SIZE;
              setLimit(position.limit);
            }}
          >
            {t.nextPage}
          </Button>
        )}
        {finished && finishedTasks.length >= 100 && (!hasMore || query.trim()) && (
          <div className="tk-range">{t.range}</div>
        )}
      </div>
    </>
  );
}

export function TaskManager(props: Props) {
  const { projectId, owner, taskId, select, popup } = props;
  const t = labels[useLocale()];
  const list = useTaskList(projectId, owner, { active: true });
  const listed = taskId && list.tasks.find((task) => task.id === taskId);
  const extra = useQuery(
    JSON.stringify([scopeKey(projectId, owner), taskId, list.ownerRevision]),
    !!taskId && !listed && (list.loaded || list.error !== undefined),
    async (signal) => {
      if (taskId) return lookupTask(projectId, owner, taskId, signal);
    },
  );
  const selected = listed ?? extra.data;
  const manager = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = manager.current;
    if (!node || node.contains(document.activeElement)) return;
    node
      .querySelector<HTMLElement>(taskId ? ".tk-back" : ".tk-tabs [aria-pressed=true]")
      ?.focus({ preventScroll: true });
  }, [taskId]);
  return (
    <section
      aria-label={t.title}
      ref={manager}
      className="tk-manager"
      data-detail={!!taskId}
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          (event.target instanceof Element && event.target.closest("dialog"))
        )
          return;
        if (event.key === "Escape" && taskId) {
          event.preventDefault();
          select();
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
          event.preventDefault();
          const input = manager.current?.querySelector<HTMLInputElement>("input");
          if (input) {
            input.focus();
            input.select();
          } else manager.current?.querySelector<HTMLButtonElement>(".tk-find")?.click();
        }
      }}
    >
      {!taskId ? (
        <TaskList {...props} list={list} />
      ) : selected ? (
        <TaskDetails
          key={`${scopeKey(projectId, selected.owner)}/${taskId}`}
          projectId={projectId}
          task={selected}
          update={list.update}
          back={() => select()}
          popup={popup}
        />
      ) : (
        <>
          <DetailHeading id={taskId} back={() => select()} popup={popup} />
          {extra.error !== undefined ? (
            <ErrorBanner
              title={`${t.notFound} · ${taskId}`}
              error={extra.error}
              onRetry={extra.refresh}
            />
          ) : (
            <Spinner />
          )}
        </>
      )}
    </section>
  );
}

export const expandTasks = new EventTarget();

export function TasksSurface({ active }: SurfaceProps) {
  const route = useProjectRoute();
  const { projectId, ticketId, workerId, taskId } = route;
  const [version, reload] = useReducer((n) => n + 1, 0);
  useLayoutEffect(() => {
    expandTasks.addEventListener("expand", reload);
    return () => expandTasks.removeEventListener("expand", reload);
  }, []);
  if (!active) return null;
  if (ticketId && !workerId) return <TicketTasks ticketId={ticketId} active={active} />;
  const owner: AgentRef | undefined =
    ticketId && workerId ? { kind: "worker", ticketId, workerId } : undefined;
  return (
    <div className="tk-surface panel-stack">
      <TaskManager
        key={`${scopeKey(projectId, owner)}:${version}`}
        projectId={projectId}
        owner={owner}
        taskId={taskId}
        select={(id) => navigate({ ...route, taskId: id }, { replace: true })}
      />
    </div>
  );
}
