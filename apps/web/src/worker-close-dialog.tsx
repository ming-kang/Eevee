import type { ProjectId, TicketId, TicketWorker } from "@eevee/protocol";
import { useState } from "react";
import { api } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { ConfirmDialog } from "./ui.tsx";
import {
  type CloseDialogState,
  closeWorkerAttempt,
  startCloseConfirmation,
} from "./worker-close-core.ts";
import { workerDisplayName } from "./worker-targets.ts";
import { TASK_STATUS_LABELS } from "./worker-tasks-core.ts";

export function WorkerCloseDialog({
  projectId,
  ticketId,
  worker,
  onClose,
  onClosed,
}: {
  projectId: ProjectId;
  ticketId: TicketId;
  worker: Pick<TicketWorker, "id" | "title">;
  onClose: () => void;
  onClosed?: () => void;
}) {
  const { t } = useI18n();
  const [dialog, setDialog] = useState<CloseDialogState>(startCloseConfirmation);
  const stopTasks = dialog.step === "confirm_stop_tasks";

  async function close() {
    const outcome = await closeWorkerAttempt(
      (options) => api.closeWorker(projectId, ticketId, worker.id, options),
      stopTasks,
    );
    if (!outcome.closed) return setDialog(outcome.dialog);
    onClosed?.();
    onClose();
  }

  return (
    <ConfirmDialog
      title={t("Close {name}?", { name: workerDisplayName(worker) })}
      message={
        <>
          {stopTasks && (
            <>
              {t("Active background tasks prevent closing this Worker:")}
              {dialog.tasks.map((task) => (
                <span key={task.id}>
                  <br />
                  <code>{task.id}</code> {t(TASK_STATUS_LABELS[task.status])} — {task.command}
                </span>
              ))}
              <br />
            </>
          )}
          {t("A closed Worker can’t be reopened.")}
        </>
      }
      confirm={stopTasks ? t("Stop tasks and close") : t("Close")}
      cancel={stopTasks ? t("Keep Worker") : t("Cancel")}
      onClose={onClose}
      onConfirm={close}
    />
  );
}
