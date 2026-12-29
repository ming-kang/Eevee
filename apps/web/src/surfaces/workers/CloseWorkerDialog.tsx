import { CircleStop, CircleX } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { getRoute, useProjectRoute } from "../../router-store.ts";
import {
  Button,
  Dialog,
  ErrorBanner,
  pushToast,
  Spinner,
  taskStatusLabel,
} from "../../ui/index.ts";
import { labels } from "./labels.ts";
import { type BlockedClose, confirmClose, prepareClose, type WorkerTarget } from "./workers.ts";

type Props = {
  target: WorkerTarget;
  dismiss: () => void;
  refresh: () => void;
};

export function CloseWorkerDialog({ target, dismiss, refresh }: Props) {
  const locale = useLocale();
  const t = labels[locale];
  const route = useProjectRoute();
  const { projectId, ticketId, workerId } = target;
  const preview = useQuery(`close:${projectId}:${ticketId}:${workerId}`, true, (signal) =>
    prepareClose(client.getTicket, target, signal),
  );
  const [blocked, setBlocked] = useState<BlockedClose>();
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => request.current?.abort(), []);
  const blockedStep = blocked !== undefined;
  useLayoutEffect(() => {
    if (blockedStep) cancelRef.current?.focus({ preventScroll: true });
  }, [blockedStep]);
  const confirmation = blocked ?? preview.data;
  const changed = !preview.loading && !confirmation && preview.error === undefined;

  function cancel() {
    if (busy) return;
    if (changed) refresh();
    dismiss();
  }

  async function submit() {
    if (!confirmation || request.current || getRoute() !== route) return;
    const controller = new AbortController();
    request.current = controller;
    const current = () => !controller.signal.aborted && getRoute() === route;
    setBusy(true);
    setError(undefined);
    try {
      const result = await confirmClose(client.closeWorker, confirmation, controller.signal);
      if (!current() || !result) return;
      if (!result.closed) {
        setBlocked(result);
        return;
      }
      dismiss();
      refresh();
      pushToast({ title: t.closed, tone: "success" });
    } catch (cause) {
      if (current()) {
        setBlocked(undefined);
        setError(cause);
      }
    } finally {
      if (current()) {
        request.current = undefined;
        setBusy(false);
      }
    }
  }

  return (
    <Dialog
      open
      danger
      initialFocusRef={cancelRef}
      width={blocked ? "md" : "sm"}
      title={blocked ? t.stopConfirm : t.confirm}
      onClose={cancel}
      footer={
        <>
          <Button ref={cancelRef} disabled={busy} onClick={cancel}>
            {blocked ? t.keep : t.cancel}
          </Button>
          {confirmation && (
            <Button danger variant="solid" loading={busy} onClick={submit}>
              {blocked ? <CircleStop size={15} /> : <CircleX size={15} />}
              {blocked ? t.stopAll : t.close}
            </Button>
          )}
        </>
      }
    >
      <div className="ws-confirm">
        {preview.loading && <Spinner />}
        {preview.error !== undefined && (
          <ErrorBanner error={preview.error} onRetry={preview.refresh} />
        )}
        {changed && <ErrorBanner error={t.changed} />}
        {confirmation && (
          <>
            <strong>
              {confirmation.title} · {confirmation.workerId}
            </strong>
            {blocked && (
              <>
                <p className="ws-warning" title={blocked.reason}>
                  {t.blocked}
                </p>
                <ul>
                  {blocked.tasks.map((task) => (
                    <li key={task.id}>
                      {task.id} · {taskStatusLabel(task.status, locale)}
                      <code>{task.command}</code>
                    </li>
                  ))}
                </ul>
              </>
            )}
            <p>{confirmation.activity === "idle" ? t.closeWarning : t.stopWarning}</p>
          </>
        )}
        {error !== undefined && <ErrorBanner error={error} />}
      </div>
    </Dialog>
  );
}
