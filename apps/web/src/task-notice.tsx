import type { BackgroundTaskId, TaskNotification } from "@eevee/protocol";
import { ArrowUpRight, SquareTerminal } from "lucide-react";
import { useI18n } from "./i18n.tsx";
import { ProblemDetails } from "./problem-details.tsx";
import { taskOutcome } from "./worker-tasks-core.ts";

export function TaskNotice({
  task,
  open,
}: {
  task: TaskNotification;
  open?: (id: BackgroundTaskId) => void;
}) {
  const { t, locale } = useI18n();
  const { taskId, status, command, error } = task;
  const content = (
    <>
      <SquareTerminal aria-hidden="true" />
      <span className="task-notice-state">{taskOutcome(task, locale)}</span>
      <code>{command}</code>
    </>
  );
  return (
    <>
      {open ? (
        <button
          className="task-notice"
          type="button"
          onClick={() => open(taskId)}
          title={t("Show task")}
        >
          {content}
          <ArrowUpRight aria-hidden="true" />
        </button>
      ) : (
        <div className="task-notice">{content}</div>
      )}
      {status === "interrupted" && (
        <p>{t("Eevee restarted, so this command may still be running or be half done.")}</p>
      )}
      {status === "failed" && <ProblemDetails detail={error} />}
    </>
  );
}
