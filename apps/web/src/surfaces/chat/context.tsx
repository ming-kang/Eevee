import type { AgentRef, BackgroundTaskId, ProjectId } from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { useLocale } from "../../i18n.ts";
import { navigate } from "../../router-store.ts";
import { Button, TaskStatusIcon, taskStatusLabel } from "../../ui/index.ts";
import { labels } from "./labels.ts";
import { commandTailLabel } from "./messages.ts";
import type { TaskItem } from "./timeline.ts";

export type Context = { projectId: ProjectId; owner: AgentRef; conversationId: number };

export function taskTarget({ projectId, owner }: Context, taskId: BackgroundTaskId) {
  return {
    projectId,
    view: "tasks" as const,
    taskId,
    ...(owner.kind === "worker" && { ticketId: owner.ticketId, workerId: owner.workerId }),
  };
}

export function TaskLink({ context, item }: { context: Context; item: TaskItem }) {
  const locale = useLocale();
  const t = labels[locale];
  const { task } = item;
  const issue = task.status !== "completed" || task.error || task.exitCode;
  return (
    <Button
      className="ct-task"
      data-entry-id={item.entryId}
      data-issue={Boolean(issue)}
      title={task.command}
      onClick={() => navigate(taskTarget(context, task.taskId))}
    >
      <TaskStatusIcon status={task.status} size={15} />
      <span>
        {commandTailLabel(task.command) || task.taskId}
        {issue ? (
          <span className="ct-result-state">
            {[
              taskStatusLabel(task.status, locale),
              task.exitCode === undefined ? undefined : `${t.exit} ${task.exitCode}`,
              task.error ?? task.cancelReason,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        ) : null}
      </span>
      <span className="ct-log">{t.log}</span>
      <ChevronRight size={13} aria-hidden="true" />
    </Button>
  );
}
