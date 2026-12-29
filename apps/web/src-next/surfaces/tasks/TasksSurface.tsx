import type { AgentRef, BackgroundTaskId, ProjectId, TicketId } from "@eevee/protocol";
import { useRef } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { useTaskLog, useTasks } from "../../store/tasks-store.ts";
import { useTicket } from "../../store/ticket-store.ts";
import { Button, EmptyState, ErrorBanner, Spinner, TaskStatusBadge } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";

function TicketTasks({
  projectId,
  ticketId,
  active,
}: SurfaceProps & { projectId: ProjectId; ticketId: TicketId }) {
  const { ticket, error, refresh } = useTicket(projectId, ticketId, { active });
  const locale = useLocale();
  if (error) return <ErrorBanner error={error} onRetry={refresh} />;
  if (!ticket) return <Spinner />;
  return (
    <div className="panel-scroll panel-list">
      {ticket.workers.length === 0 && (
        <EmptyState title={pickLabel(locale, "暂无成员", "No workers")} />
      )}
      {ticket.workers.map((worker) => (
        <button
          className="panel-row"
          type="button"
          key={worker.id}
          onClick={() => navigate({ projectId, view: "tasks", ticketId, workerId: worker.id })}
        >
          <span>{worker.title}</span>
          <span className="panel-meta">{worker.id}</span>
        </button>
      ))}
    </div>
  );
}

function Output({
  projectId,
  owner,
  taskId,
  active,
}: SurfaceProps & { projectId: ProjectId; owner: AgentRef; taskId: BackgroundTaskId }) {
  const { error, task, text } = useTaskLog(projectId, owner, taskId, { enabled: active });
  const locale = useLocale();
  return (
    <div className="panel-inset">
      {error !== undefined && <ErrorBanner error={error} />}
      {task ? (
        <pre style={{ whiteSpace: "pre-wrap", fontSize: "var(--reading-size)" }}>
          {text || pickLabel(locale, "暂无输出", "No output yet")}
        </pre>
      ) : (
        !error && <Spinner />
      )}
    </div>
  );
}

function TaskList({ owner, active }: SurfaceProps & { owner: AgentRef }) {
  const route = useProjectRoute();
  const { projectId, taskId } = route;
  const { activeTasks, finishedTasks, loaded, error, refresh } = useTasks(projectId, owner, {
    active,
  });
  const locale = useLocale();
  const scroll = useRef<HTMLDivElement>(null);
  useScrollMemory(`${projectId}/tasks/${route.workerId ?? "router"}`, scroll, active && loaded);
  const rows = [...activeTasks, ...finishedTasks];
  return (
    <div className="panel-scroll" ref={scroll}>
      <div className="panel-inset panel-toolbar">
        <strong>
          {route.workerId ?? "Router"} · {activeTasks.length}{" "}
          {pickLabel(locale, "运行中", "active")}
        </strong>
        <Button size="sm" variant="outline" onClick={refresh}>
          {pickLabel(locale, "刷新", "Refresh")}
        </Button>
      </div>
      {error !== undefined && <ErrorBanner error={error} onRetry={refresh} />}
      {!loaded && !error && <Spinner />}
      {loaded && !rows.length && <EmptyState title={pickLabel(locale, "暂无任务", "No tasks")} />}
      <div className="panel-list">
        {rows.map((task) => (
          <div key={task.id}>
            <button
              className="panel-row"
              style={{ width: "100%" }}
              type="button"
              aria-expanded={taskId === task.id}
              onClick={() =>
                navigate({ ...route, taskId: taskId === task.id ? undefined : task.id })
              }
            >
              <div>
                {task.command}
                <div className="panel-meta">{task.id}</div>
              </div>
              <TaskStatusBadge status={task.status} />
            </button>
            {taskId === task.id && (
              <Output projectId={projectId} owner={owner} taskId={taskId} active={active} />
            )}
          </div>
        ))}
      </div>
      {loaded && taskId && !rows.some((task) => task.id === taskId) && (
        <Output projectId={projectId} owner={owner} taskId={taskId} active={active} />
      )}
    </div>
  );
}

export function TasksSurface({ active }: SurfaceProps) {
  const { projectId, ticketId, workerId } = useProjectRoute();
  if (ticketId && !workerId)
    return <TicketTasks projectId={projectId} ticketId={ticketId} active={active} />;
  const owner: AgentRef =
    ticketId && workerId ? { kind: "worker", ticketId, workerId } : { kind: "router" };
  return <TaskList active={active} owner={owner} />;
}
