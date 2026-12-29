import { ListChecks } from "lucide-react";
import { useState } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { navigate } from "../../router-store.ts";
import { useTasks } from "../../store/tasks-store.ts";
import {
  Button,
  Dialog,
  EmptyState,
  ErrorBanner,
  Spinner,
  TaskStatusIcon,
} from "../../ui/index.ts";
import type { TasksHeaderButtonProps } from "../contracts.ts";

export function TasksHeaderButton({ projectId }: TasksHeaderButtonProps) {
  const [open, setOpen] = useState(false);
  const locale = useLocale();
  const title = pickLabel(locale, "后台任务", "Background tasks");
  const { activeTasks, finishedTasks, error, refresh, loaded } = useTasks(projectId, {
    kind: "router",
  });
  const items = [...activeTasks, ...finishedTasks.slice(0, 6)];
  return (
    <>
      <Button
        size="sm"
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <ListChecks size={16} />
        {activeTasks.length}
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={title}
        footer={
          <Button
            variant="subtle"
            onClick={() => {
              setOpen(false);
              navigate({ projectId, view: "tasks" });
            }}
          >
            {pickLabel(locale, "全部任务", "All tasks")}
          </Button>
        }
      >
        {error !== undefined && <ErrorBanner error={error} onRetry={refresh} />}
        {!error && !loaded && <Spinner />}
        {loaded && !items.length && (
          <EmptyState title={pickLabel(locale, "暂无任务", "No tasks")} />
        )}
        <div className="panel-list">
          {items.map((task) => (
            <button
              key={task.id}
              className="panel-row"
              type="button"
              onClick={() => {
                setOpen(false);
                navigate({ projectId, view: "tasks", taskId: task.id });
              }}
            >
              <span>{task.command}</span>
              <TaskStatusIcon status={task.status} />
            </button>
          ))}
        </div>
      </Dialog>
    </>
  );
}
