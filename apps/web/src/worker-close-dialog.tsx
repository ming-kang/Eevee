import type { ProjectId, TicketId, TicketWorker } from "@eevee/protocol";
import { useState } from "react";
import { api, useAction } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { ConfirmDialog } from "./ui.tsx";
import {
  type CloseDialogState,
  closeWorkerAttempt,
  startCloseConfirmation,
} from "./worker-close-core.ts";
import { workerDisplayName } from "./worker-targets.ts";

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
  const action = useAction();
  const [dialog, setDialog] = useState<CloseDialogState>(startCloseConfirmation);

  function run(stopTasks = false) {
    if (action.busy) return;
    void action.run(async () => {
      const outcome = await closeWorkerAttempt(
        (options) => api.closeWorker(projectId, ticketId, worker.id, options),
        stopTasks,
      );
      setDialog(outcome.dialog);
      if (outcome.closed) {
        onClosed?.();
        onClose();
      }
    });
  }

  const failure = action.error ? (
    <>
      <br />
      <span role="alert">{action.error.text}</span>
    </>
  ) : null;
  const message =
    dialog.step === "confirm_stop_tasks" ? (
      <>
        {t("Active background tasks prevent closing this Worker:")}
        <br />
        {dialog.tasks.map((task, index) => (
          <span key={task.id}>
            {index > 0 && <br />}
            <code>{task.id}</code> {task.status} — {task.command}
          </span>
        ))}
        <br />
        {t("A closed Worker can’t be reopened.")}
        {failure}
      </>
    ) : (
      <>
        {t("A closed Worker can’t be reopened.")}
        {failure}
      </>
    );

  return (
    <ConfirmDialog
      title={t("Close {name}?", { name: workerDisplayName(worker) })}
      message={message}
      confirm={dialog.step === "confirm_stop_tasks" ? t("Stop tasks and close") : t("Close")}
      cancel={dialog.step === "confirm_stop_tasks" ? t("Keep Worker") : t("Cancel")}
      onClose={onClose}
      onConfirm={() => run(dialog.step === "confirm_stop_tasks")}
    />
  );
}
