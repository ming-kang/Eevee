import { isClosedTicket, type ProjectId, TicketId, ticketTitle } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { CircleCheck, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import type { ProjectRoute } from "../../route.ts";
import { getRoute, navigate } from "../../router-store.ts";
import {
  Button,
  Dialog,
  ErrorBanner,
  errorToast,
  MenuButton,
  type MenuItem,
  pushToast,
  Spinner,
} from "../../ui/index.ts";
import { labels } from "./labels.ts";

type Action = "closeTicket" | "openTicket" | "deleteTicket";
type Target = Readonly<{
  projectId: ProjectId;
  ticketId: TicketId;
  title: string;
  revision: number;
  requestId: string;
}>;
type Confirmation = { action: Action; target?: Target; error?: unknown };
type Props = {
  route: Extract<ProjectRoute, { view: "ticket" }>;
  closed: boolean;
  updatedAt: number;
  refresh: () => void;
};

function TicketHeading({ ticketId, updatedAt }: { ticketId: TicketId; updatedAt: number }) {
  const locale = useLocale();
  const t = labels[locale];
  const date = new Date(updatedAt);
  return (
    <>
      <span>
        {t.ticket} #{TicketId.number(ticketId)}
      </span>
      {updatedAt > 0 && Number.isFinite(date.getTime()) && (
        <time dateTime={date.toISOString()}>
          {t.updated(date.toLocaleString(locale, { dateStyle: "short", timeStyle: "short" }))}
        </time>
      )}
    </>
  );
}

export function TicketActions({ route, closed, updatedAt, refresh }: Props) {
  const t = labels[useLocale()];
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [busy, setBusy] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | undefined>(undefined);
  const sequence = useRef(0);
  useEffect(() => () => request.current?.abort(), []);

  async function change(action: Action, target?: Target) {
    if (getRoute() !== route || (target && busy)) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const id = ++sequence.current;
    const { signal } = controller;
    const current = () => id === sequence.current && !signal.aborted && getRoute() === route;
    setBusy(true);
    try {
      if (!target) {
        const { projectId, ticketId } = route;
        const { ticket } = await client.getTicket(projectId, ticketId, signal);
        if (!current()) return;
        if (ticket.id !== ticketId || isClosedTicket(ticket) !== (action !== "closeTicket")) {
          refresh();
          throw new Error(t.changed);
        }
        setConfirmation({
          action,
          target: {
            projectId,
            ticketId,
            title: ticketTitle(ticket.content) || ticketId,
            revision: ticket.revision,
            requestId: crypto.randomUUID(),
          },
        });
        return;
      }

      const { projectId, ticketId, revision, requestId } = target;
      await client[action](projectId, ticketId, { revision, requestId }, signal);
      if (!current()) return;
      setConfirmation(undefined);
      pushToast({ title: t[action].success, tone: "success" });
      if (action === "deleteTicket") navigate({ projectId, view: "board" });
      else refresh();
    } catch (error) {
      if (!current()) return;
      const conflict = isApiError(error, "revision_conflict");
      const outdated = conflict || isApiError(error, "ticket_not_found");
      if (outdated) refresh();
      setConfirmation({ action, target: outdated ? undefined : target, error });
      errorToast(conflict ? t.changed : t[action].failed, error);
    } finally {
      if (current()) setBusy(false);
    }
  }

  const items: MenuItem[] = [
    closed
      ? {
          label: t.openTicket.label,
          icon: <RotateCcw size={15} />,
          onSelect: () => change("openTicket"),
        }
      : {
          label: t.closeTicket.label,
          icon: <CircleCheck size={15} />,
          onSelect: () => change("closeTicket"),
        },
  ];
  if (closed) {
    items.push("separator", {
      label: t.deleteTicket.label,
      icon: <Trash2 size={15} />,
      danger: true,
      onSelect: () => change("deleteTicket"),
    });
  }

  const dismiss = () => {
    if (!busy) setConfirmation(undefined);
  };
  const { target, error } = confirmation ?? {};
  return (
    <>
      <MenuButton
        label={t.actions}
        heading={<TicketHeading ticketId={route.ticketId} updatedAt={updatedAt} />}
        items={items}
        size="sm"
        variant="ghost"
      >
        {busy && !confirmation ? <Spinner /> : undefined}
      </MenuButton>
      {confirmation && (
        <Dialog
          open
          danger={confirmation.action === "deleteTicket"}
          initialFocusRef={cancelRef}
          title={t[confirmation.action].label}
          width="sm"
          onClose={dismiss}
          footer={
            <>
              <Button ref={cancelRef} disabled={busy} onClick={dismiss}>
                {target ? t.cancel : t.dismiss}
              </Button>
              {target && (
                <Button
                  danger={confirmation.action === "deleteTicket"}
                  variant="solid"
                  loading={busy}
                  onClick={() => change(confirmation.action, target)}
                >
                  {confirmation.action === "deleteTicket" && <Trash2 size={15} />}
                  {t[confirmation.action].label}
                </Button>
              )}
            </>
          }
        >
          <div className="td-confirm">
            {target && (
              <>
                <div>
                  <strong>{target.title}</strong>
                  <div className="td-meta">
                    {target.ticketId} · {t.revision(target.revision)}
                  </div>
                </div>
                <p>{t[confirmation.action].description}</p>
              </>
            )}
            {error !== undefined && (
              <ErrorBanner
                error={error}
                title={isApiError(error, "revision_conflict") ? t.changed : undefined}
              />
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}
