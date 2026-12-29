import type { AgentRef, BackgroundTaskId, BackgroundTaskRecord, ProjectId } from "@eevee/protocol";
import { ArrowUpRight, SquareTerminal, X } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { useI18n } from "./i18n.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import { useNow } from "./project-events.tsx";
import { routerTaskIndicator, routerTaskIndicatorLabel } from "./project-events-core.ts";
import { type TaskList, useTaskList } from "./task-list.ts";
import { TaskGroup, TaskHeading, TaskReader } from "./task-reader.tsx";
import { taskQuickMenuModel } from "./task-reader-core.ts";
import { ErrorLine } from "./ui.tsx";
import { TaskRow } from "./worker-tasks.tsx";

export const ROUTER_OWNER: AgentRef = { kind: "router" };
const PRUNE_TICK_MS = 30_000;
const POPOVER_WIDTH = 376;

const RouterTasksContext = createContext<TaskList | null>(null);

export function RouterTasksProvider({
  projectId,
  enabled,
  children,
}: {
  projectId: ProjectId;
  enabled: boolean;
  children: ReactNode;
}) {
  const taskList = useTaskList({ projectId, owner: ROUTER_OWNER, enabled });
  return <RouterTasksContext.Provider value={taskList}>{children}</RouterTasksContext.Provider>;
}

function useRouterTasks(): TaskList {
  const taskList = useContext(RouterTasksContext);
  if (!taskList) throw new Error("Router tasks require RouterTasksProvider");
  return taskList;
}

export function RouterTasksButton({
  projectId,
  hidden = false,
  openTasks,
}: {
  projectId: ProjectId;
  hidden?: boolean;
  openTasks: (taskId?: BackgroundTaskId) => void;
}) {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover<HTMLElement>(
    "down",
    POPOVER_WIDTH,
    260,
    "end",
  );
  const panelId = useId();
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const taskList = useRouterTasks();
  const now = useNow(open && !hidden ? 1000 : PRUNE_TICK_MS);
  const indicator = useMemo(() => routerTaskIndicator(taskList.tasks, now), [taskList.tasks, now]);
  const label = routerTaskIndicatorLabel(indicator, t);
  const menu = useMemo(
    () => taskQuickMenuModel(taskList.tasks, taskList.loaded),
    [taskList.tasks, taskList.loaded],
  );

  useEffect(() => {
    if (hidden && open) setOpen(false);
  }, [hidden, open, setOpen]);
  useLayoutEffect(() => {
    if (open) titleRef.current?.focus({ preventScroll: true });
  }, [open]);

  if (!open && !taskList.tasks.length && !taskList.error) return null;

  const go = (taskId?: BackgroundTaskId) => {
    close();
    openTasks(taskId);
  };
  const renderRow = (task: BackgroundTaskRecord) => (
    <TaskRow
      key={task.id}
      task={task}
      projectId={projectId}
      owner={ROUTER_OWNER}
      now={now}
      enabled={open && !hidden}
      onStatus={taskList.update}
      onJump={() => go(task.id)}
    />
  );

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="router-tasks-trigger icon"
        data-tone={indicator.tone}
        data-failed={indicator.recentFailedCount > 0 || undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={label}
        title={label}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <SquareTerminal aria-hidden="true" />
        {indicator.activeCount > 0 && (
          <span className="router-tasks-count" aria-hidden="true">
            {indicator.activeCount}
          </span>
        )}
      </button>
      {open && (
        <section
          id={panelId}
          ref={popover}
          popover="manual"
          role="dialog"
          aria-labelledby={titleId}
          className="picker-surface picker-popover router-tasks-popover"
          style={position}
        >
          <TaskHeading activeCount={indicator.activeCount} titleId={titleId} titleRef={titleRef}>
            <button
              type="button"
              className="icon"
              aria-label={t("Close")}
              title={t("Close")}
              onClick={() => close(true)}
            >
              <X />
            </button>
          </TaskHeading>
          <div className="router-tasks-body scroll">
            <ErrorLine message={taskList.error} />
            {menu.kind === "loading" ? (
              <p className="task-reader-empty">{t("Loading…")}</p>
            ) : menu.kind === "empty" ? (
              <p className="task-reader-empty">{t("No tasks yet.")}</p>
            ) : (
              <>
                {menu.active.length > 0 ? (
                  <TaskGroup title={t("Active")} tasks={menu.active} renderRow={renderRow} />
                ) : (
                  <p className="task-reader-empty">{t("No active tasks.")}</p>
                )}
                <TaskGroup
                  title={t("Recently finished")}
                  tasks={menu.recent}
                  renderRow={renderRow}
                />
              </>
            )}
          </div>
          <div className="router-tasks-foot">
            <button type="button" className="router-tasks-all" onClick={() => go()}>
              <span>{t("View all tasks")}</span>
              <ArrowUpRight aria-hidden="true" />
            </button>
          </div>
        </section>
      )}
    </>
  );
}

export function RouterTasksPage({
  projectId,
  hidden,
  focus,
}: {
  projectId: ProjectId;
  hidden: boolean;
  focus?: { taskId: BackgroundTaskId };
}) {
  const taskList = useRouterTasks();
  return (
    <TaskReader
      projectId={projectId}
      owner={ROUTER_OWNER}
      taskList={taskList}
      enabled={!hidden}
      hidden={hidden}
      focus={focus}
    />
  );
}
