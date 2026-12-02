import { CloseIcon, OpenInNewIcon } from "@earendil-works/elanor-icons-react";
import { IconButton } from "@earendil-works/elanor-react";
import type {
  BackgroundTaskRecord,
  ProjectId,
  ProjectTaskItem,
  TicketDisplayStatus,
  TicketId,
  TicketView,
} from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import {
  formatDurationMs,
  isTaskActive,
  taskStatusLabel,
  taskStatusPhase,
  taskStatusStage,
} from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { sortTicketsByPriority, ticketVisualStage } from "../../lib/workbench-state.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { ChatDuration } from "../transcript/ChatDuration.tsx";
import { TaskTerminalPane } from "./TicketTasksPanel.tsx";

type OverviewTab = "tickets" | "tasks";

type TicketGroup = {
  readonly id: "needs_you" | "active" | "draft" | "closed";
  readonly items: readonly TicketView[];
};

function groupTickets(tickets: readonly TicketView[]): readonly TicketGroup[] {
  const needsYou: TicketView[] = [];
  const active: TicketView[] = [];
  const draft: TicketView[] = [];
  const closed: TicketView[] = [];

  for (const tv of sortTicketsByPriority(tickets)) {
    const status: TicketDisplayStatus = tv.displayStatus;
    if (status === "needs_you") needsYou.push(tv);
    else if (status === "active") active.push(tv);
    else if (status === "draft") draft.push(tv);
    else closed.push(tv);
  }

  const groups: TicketGroup[] = [];
  if (needsYou.length > 0) groups.push({ id: "needs_you", items: needsYou });
  if (active.length > 0) groups.push({ id: "active", items: active });
  if (draft.length > 0) groups.push({ id: "draft", items: draft });
  if (closed.length > 0) groups.push({ id: "closed", items: closed });
  return groups;
}

export function ProjectInspectorOverview({
  projectId,
  tickets,
  onSelectInspectedTicket,
  onOpenTicketInStage,
  onClose,
}: {
  readonly projectId: ProjectId;
  readonly tickets: readonly TicketView[];
  readonly onSelectInspectedTicket: (ticketId: TicketId) => void;
  readonly onOpenTicketInStage: (ticketId: TicketId) => void;
  readonly onClose: () => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<OverviewTab>("tickets");
  const [fetchedTasks, setFetchedTasks] = useState<readonly ProjectTaskItem[]>([]);
  const [taskOverrides, setTaskOverrides] = useState<Record<string, BackgroundTaskRecord>>({});
  const [selectedTaskKey, setSelectedTaskKey] = useState<string | null>(null);
  const [tasksLoading, setTasksLoading] = useState(false);

  const groups = useMemo(() => groupTickets(tickets), [tickets]);
  const ticketsById = useMemo(() => new Map(tickets.map((tv) => [tv.ticket.id, tv])), [tickets]);

  // Combine tasks already carried on live TicketViews with fetched project tasks.
  const stateTasks = useMemo<ProjectTaskItem[]>(() => {
    const list: ProjectTaskItem[] = [];
    for (const tv of tickets) {
      for (const task of tv.tasks) {
        list.push({ ...task, ticketId: tv.ticket.id });
      }
    }
    return list;
  }, [tickets]);

  const loadProjectTasks = useCallback(async () => {
    setTasksLoading(true);
    try {
      const res = await api.listProjectTasks(projectId, { limit: 40 });
      setFetchedTasks(res.tasks);
    } catch {
      // Fall back to live tasks already embedded in ProjectState.
    } finally {
      setTasksLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void projectId;
    setFetchedTasks([]);
    setTaskOverrides({});
    setSelectedTaskKey(null);
  }, [projectId]);

  useEffect(() => {
    if (tab !== "tasks") return;
    void loadProjectTasks();
  }, [tab, loadProjectTasks]);

  const mergedTasks = useMemo(() => {
    const byKey = new Map<string, ProjectTaskItem>();
    for (const item of fetchedTasks) {
      byKey.set(`${item.ticketId}:${item.id}`, item);
    }
    for (const item of stateTasks) {
      byKey.set(`${item.ticketId}:${item.id}`, item);
    }
    for (const [key, rec] of Object.entries(taskOverrides)) {
      const existing = byKey.get(key);
      if (existing) byKey.set(key, { ...rec, ticketId: existing.ticketId });
    }
    return [...byKey.values()].sort(
      (a, b) => taskStatusPhase(a.status) - taskStatusPhase(b.status) || b.startedAt - a.startedAt,
    );
  }, [fetchedTasks, stateTasks, taskOverrides]);

  const activeTaskCount = useMemo(
    () => mergedTasks.filter((task) => isTaskActive(task.status)).length,
    [mergedTasks],
  );

  const activeTask = useMemo(() => {
    if (mergedTasks.length === 0) return undefined;
    if (selectedTaskKey) {
      const found = mergedTasks.find((item) => `${item.ticketId}:${item.id}` === selectedTaskKey);
      if (found) return found;
    }
    return mergedTasks[0];
  }, [mergedTasks, selectedTaskKey]);

  const groupTitle = (id: TicketGroup["id"]): string => {
    switch (id) {
      case "needs_you":
        return t("ticket.status.needsYou");
      case "active":
        return t("ticket.status.active");
      case "draft":
        return t("ticket.status.draft");
      case "closed":
        return t("inspector.overview.closed");
    }
  };

  return (
    <div className="ev-inspector-inner">
      <header className="ev-inspector-header">
        <div className="ev-inspector-tabs" role="tablist" aria-label={t("inspector.title")}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "tickets"}
            className="ev-inspector-tab"
            data-active={tab === "tickets" || undefined}
            onClick={() => setTab("tickets")}
          >
            <span>{t("nav.tickets")}</span>
            {tickets.length > 0 && (
              <span className="ev-inspector-tab-count ev-num">{tickets.length}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "tasks"}
            className="ev-inspector-tab"
            data-active={tab === "tasks" || undefined}
            onClick={() => setTab("tasks")}
          >
            {activeTaskCount > 0 && <span className="ev-dot" data-stage="working" />}
            <span>{t("inspector.tab.tasks")}</span>
            {mergedTasks.length > 0 && (
              <span className="ev-inspector-tab-count ev-num">{mergedTasks.length}</span>
            )}
          </button>
        </div>

        <div className="ev-stage-header-actions">
          <EvTooltip content={t("common.close")} side="bottom">
            <IconButton aria-label={t("common.close")} onClick={onClose}>
              <CloseIcon width={16} height={16} />
            </IconButton>
          </EvTooltip>
        </div>
      </header>

      <div className={`ev-inspector-scroll${tab === "tasks" ? " ev-inspector-scroll-fill" : ""}`}>
        {tab === "tickets" ? (
          groups.length === 0 ? (
            <div className="ev-inspector-empty">{t("inspector.noTicketSelected")}</div>
          ) : (
            <div className="ev-overview-groups">
              {groups.map((group) => (
                <section key={group.id} className="ev-overview-group">
                  <div className="ev-overview-group-head">
                    <span className="ev-nav-section-title">
                      {groupTitle(group.id)}
                      <span className="ev-nav-section-count ev-num">{group.items.length}</span>
                    </span>
                  </div>
                  <div className="ev-inspector-picker">
                    {group.items.map((item) => {
                      const totalTodos = item.ticket.todos.length;
                      const doneTodos = item.ticket.todos.filter(
                        (todo) => todo.status === "completed",
                      ).length;
                      return (
                        <div key={item.ticket.id} className="ev-overview-ticket-row">
                          <button
                            type="button"
                            className="ev-overview-ticket-main"
                            onClick={() => onSelectInspectedTicket(item.ticket.id)}
                          >
                            <span className="ev-dot" data-stage={ticketVisualStage(item)} />
                            <span className="ev-truncate ev-flex-1">{item.ticket.title}</span>
                            {totalTodos > 0 && (
                              <span className="ev-overview-meta-pill ev-mono ev-num">
                                {doneTodos}/{totalTodos}
                              </span>
                            )}
                            {item.activeTaskCount > 0 && (
                              <span
                                className="ev-overview-meta-pill ev-mono ev-num"
                                data-tone="info"
                              >
                                {item.activeTaskCount}t
                              </span>
                            )}
                            {item.pendingInboxCount > 0 && (
                              <span
                                className="ev-overview-meta-pill ev-mono ev-num"
                                data-tone="warning"
                              >
                                {item.pendingInboxCount}
                              </span>
                            )}
                          </button>
                          <EvTooltip content={t("inspector.openInStage")} side="left">
                            <IconButton
                              aria-label={t("inspector.openInStage")}
                              className="ev-overview-open-btn"
                              onClick={() => onOpenTicketInStage(item.ticket.id)}
                            >
                              <OpenInNewIcon width={14} height={14} />
                            </IconButton>
                          </EvTooltip>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          )
        ) : mergedTasks.length === 0 ? (
          <div className="ev-inspector-empty">
            {tasksLoading ? t("common.loading") : t("tasks.empty")}
          </div>
        ) : (
          <div className="ev-tasks-panel ev-tasks-master-detail">
            <div
              className="ev-task-picker-list"
              role="listbox"
              aria-label={t("inspector.tab.tasks")}
            >
              {mergedTasks.map((task) => {
                const taskKey = `${task.ticketId}:${task.id}`;
                const selected =
                  activeTask && `${activeTask.ticketId}:${activeTask.id}` === taskKey;
                const tv = ticketsById.get(task.ticketId);
                const statusText = taskStatusLabel(task.status, task.exitCode);
                return (
                  <EvTooltip
                    key={taskKey}
                    side="left"
                    content={
                      <span className="ev-tooltip-stack">
                        <span className="ev-tooltip-title ev-mono">{task.command}</span>
                        <span className="ev-tooltip-sub">
                          @{task.ticketId}
                          {tv ? ` · ${tv.ticket.title}` : ""} · {statusText}
                        </span>
                      </span>
                    }
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={Boolean(selected)}
                      className="ev-task-select-row"
                      data-selected={selected || undefined}
                      onClick={() => setSelectedTaskKey(taskKey)}
                    >
                      <span className="ev-dot" data-stage={taskStatusStage(task.status)} />
                      <span className="ev-mono ev-truncate ev-task-cmd">{task.command}</span>
                      <span className="ev-overview-meta-pill ev-mono">
                        {task.ticketId.slice(-6)}
                      </span>
                      <span className="ev-task-status ev-mono ev-num">
                        {task.endedAt !== undefined ? (
                          formatDurationMs(task.endedAt - task.startedAt)
                        ) : isTaskActive(task.status) ? (
                          <ChatDuration startMs={task.startedAt} />
                        ) : (
                          statusText
                        )}
                      </span>
                    </button>
                  </EvTooltip>
                );
              })}
            </div>

            {activeTask && (
              <TaskTerminalPane
                key={`${activeTask.ticketId}:${activeTask.id}`}
                projectId={projectId}
                ticketId={activeTask.ticketId}
                task={activeTask}
                onTaskUpdate={(updated) => {
                  const key = `${activeTask.ticketId}:${updated.id}`;
                  setTaskOverrides((prev) => ({ ...prev, [key]: updated }));
                }}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
