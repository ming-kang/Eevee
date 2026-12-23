import type { TaskNotification } from "@eevee/protocol";
import { useI18n } from "./i18n.tsx";
import { ProblemDetails } from "./problem-details.tsx";
import { TASK_OUTCOMES } from "./worker-tasks-core.ts";

export function TaskNotice({ task }: { task: TaskNotification }) {
  const { t } = useI18n();
  const { status, exitCode, command, error } = task;
  return (
    <div className="task-notice">
      <p className="status" data-status={status}>
        {t(TASK_OUTCOMES[status])}
        {status === "failed" && exitCode !== undefined && (
          <span className="tabular-nums"> · {t("Exit code {code}", { code: exitCode })}</span>
        )}
      </p>
      <code>{command}</code>
      {status === "interrupted" && (
        <p>{t("Eevee restarted, so this command may still be running or be half done.")}</p>
      )}
      {status === "failed" && <ProblemDetails detail={error} />}
    </div>
  );
}
