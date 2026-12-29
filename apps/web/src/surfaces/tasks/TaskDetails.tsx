import { type BackgroundTaskRecord, isActiveTaskStatus } from "@eevee/protocol";
import { ArrowUpRight, CircleStop } from "lucide-react";
import { useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { getRoute, navigate } from "../../router-store.ts";
import { Button, Dialog, ErrorBanner, errorToast } from "../../ui/index.ts";
import { labels } from "./labels.ts";
import { TaskOutput, type TaskTarget } from "./TaskOutput.tsx";
import { focusOpenTask } from "./TaskRowView.tsx";

type ActionProps = TaskTarget & { update: (task: BackgroundTaskRecord) => void };

function StopButton({ projectId, owner, task, update }: ActionProps) {
  const t = labels[useLocale()];
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [failure, setFailure] = useState<unknown>();
  function cancel() {
    if (pending) return;
    setConfirming(false);
    setFailure(undefined);
  }
  async function stop() {
    const route = getRoute();
    setPending(true);
    setFailure(undefined);
    try {
      const result = await client.killTask(projectId, owner, task.id);
      update(result.task);
      setConfirming(false);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (getRoute() === route) focusOpenTask(task.id);
        });
      });
    } catch (error) {
      setFailure(error);
      errorToast(t.stopFailed, error);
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
        {failure !== undefined && <ErrorBanner error={failure} />}
      </Dialog>
    </>
  );
}

export function TaskDetails(props: ActionProps & { active: boolean }) {
  const { task, owner, projectId } = props;
  const locale = useLocale();
  const t = labels[locale];
  const [revision, setRevision] = useState(0);
  const start = new Date(task.startedAt);
  const time = start.toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return (
    <>
      <div className="tk-meta">
        <span className="tk-id" title={task.id}>
          {task.id}
        </span>
        <time title={start.toLocaleString(locale)}>{t.started(time)}</time>
        {owner.kind === "worker" && (
          <Button
            className="tk-worker"
            size="sm"
            title={t.openWorker(owner.workerId)}
            onClick={() =>
              navigate({
                projectId,
                view: "ticket",
                ticketId: owner.ticketId,
                workerId: owner.workerId,
              })
            }
          >
            <span>{owner.workerId}</span>
            <ArrowUpRight size={13} />
          </Button>
        )}
        {isActiveTaskStatus(task.status) && <StopButton {...props} />}
      </div>
      {task.error && <div className="tk-error">{task.error}</div>}
      <TaskOutput key={revision} {...props} reconnect={() => setRevision((value) => value + 1)} />
    </>
  );
}
