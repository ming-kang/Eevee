import type { RouterQuestion, TicketId } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { Trash2 } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { getRoute, useProjectRoute } from "../../router-store.ts";
import { Button, Dialog, errorToast } from "../../ui/index.ts";
import { type Confirmation, commitTicket, TicketPreviews, type TicketTarget } from "./actions.ts";
import { labels } from "./labels.ts";

export type RequestAction = (ticketId: TicketId, action: TicketTarget["action"]) => void;

export function useTicketActions(
  active: boolean,
  byTicket: ReadonlyMap<TicketId, RouterQuestion[]>,
  refresh: () => void,
) {
  const route = useProjectRoute();
  const text = labels[useLocale()];
  const [previews] = useState(() => new TicketPreviews());
  const [confirm, setConfirm] = useState<Confirmation & { changed: boolean }>();
  const [saving, setSaving] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const write = useRef<AbortController | undefined>(undefined);

  useLayoutEffect(() => {
    if (!active || getRoute() !== route) return;
    setConfirm(undefined);
    setSaving(false);
    return () => {
      previews.cancel();
      write.current?.abort();
      write.current = undefined;
    };
  }, [active, previews, route]);

  async function preview(target: TicketTarget, changed = false) {
    if (write.current || !active) return;
    setConfirm(undefined);
    try {
      const result = await previews.prepare(target, client.getTicket);
      if (!result || getRoute() !== route) return;
      if (result.closed !== (target.action !== "close")) {
        errorToast(text.action[target.action], text.statusChanged);
        refresh();
        return;
      }
      setConfirm({ ...result, changed });
    } catch (error) {
      if (getRoute() === route) errorToast(text.action[target.action], error);
    }
  }

  async function submit(target: Confirmation) {
    if (write.current || !active) return;
    const request = new AbortController();
    write.current = request;
    setSaving(true);
    try {
      await commitTicket(client, target, request.signal);
      if (request.signal.aborted || getRoute() !== route) return;
      setConfirm(undefined);
      refresh();
    } catch (error) {
      if (request.signal.aborted || getRoute() !== route) return;
      const changed = isApiError(error, "revision_conflict");
      errorToast(changed ? text.conflict : text.action[target.action], error);
      if (changed) {
        write.current = undefined;
        void preview(target, true);
      }
    } finally {
      if (!request.signal.aborted) {
        write.current = undefined;
        setSaving(false);
      }
    }
  }

  function dismiss() {
    if (!write.current) setConfirm(undefined);
  }

  const requestAction: RequestAction = (ticketId, action) => {
    void preview({ projectId: route.projectId, ticketId, action });
  };
  const dialog = active && confirm && (
    <Dialog
      open
      danger={confirm.action === "delete"}
      initialFocusRef={cancelRef}
      title={text.action[confirm.action]}
      onClose={dismiss}
      footer={
        <>
          <Button ref={cancelRef} disabled={saving} onClick={dismiss}>
            {text.cancel}
          </Button>
          <Button
            danger={confirm.action === "delete"}
            variant="solid"
            loading={saving}
            onClick={() => submit(confirm)}
          >
            {confirm.action === "delete" && <Trash2 size={15} />}
            <span>{text.action[confirm.action]}</span>
          </Button>
        </>
      }
    >
      <div className="bd-confirm">
        {confirm.changed && <p role="alert">{text.conflict}</p>}
        <strong>
          <span>{confirm.ticketId}</span> {confirm.title}
        </strong>
        <p>{text.description[confirm.action]}</p>
        {confirm.action === "close" && confirm.hasOpenWorkers && <p>{text.closeWorkers}</p>}
        {confirm.action === "close" && byTicket.has(confirm.ticketId) && <p>{text.withdraw}</p>}
      </div>
    </Dialog>
  );
  return { requestAction, dialog };
}
