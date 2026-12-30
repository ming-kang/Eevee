import { isActiveTaskStatus } from "@eevee/protocol";
import { CircleStop } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import type { OwnedTask } from "../../store/task-list.ts";
import { Button, Dialog, ErrorBanner, TaskStatusIcon, taskStatusLabel } from "../../ui/index.ts";
import { labels } from "./labels.ts";
import { DetailHeading, type Popup, WorkerLink } from "./TaskHeading.tsx";
import { TaskOutput, type TaskTarget } from "./TaskOutput.tsx";
import { RunningTime } from "./TaskRowView.tsx";
import { timeTaken } from "./task-output.ts";
import { taskResultMeta } from "./task-view.ts";

type ActionProps = TaskTarget & { update: (task: OwnedTask) => void };

function StopButton({ projectId, task, update }: ActionProps) {
  const { owner } = task;
  const t = labels[useLocale()];
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!confirming) return;
    const back = button.current?.closest(".tk-manager")?.querySelector<HTMLElement>(".tk-back");
    return () =>
      queueMicrotask(() => {
        if (document.activeElement === document.body) back?.focus({ preventScroll: true });
      });
  }, [confirming]);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [failure, setFailure] = useState<unknown>();
  function cancel() {
    if (pending) return;
    setConfirming(false);
    setFailure(undefined);
  }
  async function stop() {
    setPending(true);
    setFailure(undefined);
    try {
      const result = await client.killTask(projectId, owner, task.id);
      update({ ...result.task, owner });
      setConfirming(false);
    } catch (error) {
      setFailure(error);
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <Button
        size="sm"
        danger
        variant="outline"
        ref={button}
        className="tk-stop"
        disabled={task.status === "stopping"}
        aria-label={t.stop}
        title={t.stop}
        onClick={() => setConfirming(true)}
      >
        <CircleStop size={14} />
        <span>{t.stop}</span>
      </Button>
      <Dialog
        danger
        width="sm"
        className="tk-confirm"
        open={confirming}
        initialFocusRef={cancelRef}
        title={t.confirmStop(task.id)}
        onClose={cancel}
        footer={
          <>
            <Button ref={cancelRef} disabled={pending} onClick={cancel}>
              {t.cancel}
            </Button>
            <Button
              danger
              variant="solid"
              loading={pending}
              disabled={task.status === "stopping"}
              onClick={stop}
            >
              <CircleStop size={15} />
              {t.stop}
            </Button>
          </>
        }
      >
        <pre className="tk-command-full">{task.command}</pre>
        <p>{t.stopHint}</p>
        {failure !== undefined && <ErrorBanner title={t.stopFailed} error={failure} />}
      </Dialog>
    </>
  );
}

export function TaskDetails(props: ActionProps & { back: () => void; popup?: Popup }) {
  const { task, back, popup } = props;
  const { owner } = task;
  const result = taskResultMeta(task);
  const locale = useLocale();
  const t = labels[locale];
  const active = isActiveTaskStatus(task.status);
  return (
    <>
      <DetailHeading id={task.id} back={back} popup={popup}>
        <div className="tk-spacer" />
        {active && <StopButton {...props} />}
      </DetailHeading>
      <div className="tk-meta" role="status" data-status={task.status}>
        <TaskStatusIcon status={task.status} />
        {taskStatusLabel(task.status, locale)}
        {result.kind === "exitCode" && <span>{t.exitCode(result.exitCode)}</span>}
        {active ? <RunningTime task={task} /> : <span>{timeTaken(task, locale)}</span>}
        {owner.kind === "worker" ? (
          <WorkerLink owner={owner} />
        ) : (
          <span className="tk-router">Router</span>
        )}
        <time>
          {new Date(task.startedAt).toLocaleString(locale, {
            month: "numeric",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23",
          })}
        </time>
      </div>
      {task.error && <div className="tk-error">{task.error}</div>}
      <TaskOutput {...props} />
    </>
  );
}
