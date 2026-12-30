import type { AgentRef, ProjectId, Ticket, TicketWorker } from "@eevee/protocol";
import { ArrowLeft, ChevronRight, CircleX, MessageSquare } from "lucide-react";
import { useMemo, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { useTicket } from "../../store/ticket-store.ts";
import {
  Button,
  Dialog,
  EmptyState,
  ErrorBanner,
  MenuButton,
  type MenuItem,
  Spinner,
} from "../../ui/index.ts";
import { AgentTranscript } from "../chat/AgentTranscript.tsx";
import type { SurfaceProps } from "../contracts.ts";
import { TasksHeaderButton } from "../tasks/TasksHeaderButton.tsx";
import { CloseWorkerDialog } from "./CloseWorkerDialog.tsx";
import { labels } from "./labels.ts";
import { canCloseWorker, failureDescription, workerIdentity } from "./workers.ts";
import "./session.css";

type HeaderProps = {
  projectId: ProjectId;
  ticket: Ticket;
  worker: TicketWorker;
  owner: Extract<AgentRef, { kind: "worker" }>;
  refresh: () => void;
};

function WorkerHeader({ projectId, ticket, worker, owner, refresh }: HeaderProps) {
  const locale = useLocale();
  const t = labels[locale];
  const [dialog, setDialog] = useState<"close" | "failure">();
  const { ticketId, workerId } = owner;
  const { title, profile, failure, reply } = worker;
  const target = { projectId, ticketId, workerId };
  const detail = failure && failureDescription(failure, locale);
  const closeable = canCloseWorker(ticket, worker);
  const items: MenuItem[] = [];
  if (reply) {
    items.push({
      label: t.jumpToReply,
      icon: <MessageSquare size={15} aria-hidden="true" />,
      onSelect: () => navigate({ ...target, view: "ticket", entry: String(reply.entryId) }),
    });
  }
  if (closeable) {
    if (items.length) items.push("separator");
    items.push({
      label: t.close,
      icon: <CircleX size={15} aria-hidden="true" />,
      danger: true,
      onSelect: () => setDialog("close"),
    });
  }

  return (
    <>
      <header className="ws-toolbar ws-subbar">
        <div className="ws-identity">
          <span className="ws-id">{`#${workerId}`}</span>
          <h1 className="ws-heading">
            <span className="ws-truncate">{title}</span>
          </h1>
          {profile && <span className="ws-profile">{profile}</span>}
        </div>
        <TasksHeaderButton projectId={projectId} owner={owner} />
        {items.length > 0 && (
          <MenuButton
            items={items}
            size="sm"
            variant="ghost"
            label={t.actions}
            className="ws-more"
          />
        )}
      </header>
      {failure && (
        <Button
          className="ws-failure"
          title={detail}
          aria-label={`${t.details}: ${detail}`}
          onClick={() => setDialog("failure")}
        >
          {t.lastFailure}
          <span className="ws-truncate">{detail}</span>
          <ChevronRight size={15} aria-hidden="true" />
        </Button>
      )}
      {dialog === "failure" && failure && (
        <Dialog
          open
          title={t.lastFailure}
          onClose={() => setDialog(undefined)}
          footer={
            (failure.reason === "no_model" || failure.reason === "model_error") && (
              <Button
                variant="outline"
                onClick={() => navigate({ projectId, view: "settings", section: "models" })}
              >
                {t.modelSettings}
              </Button>
            )
          }
        >
          <div className="ws-confirm">
            <strong>{workerIdentity(worker)}</strong>
            <ErrorBanner error={detail} />
          </div>
        </Dialog>
      )}
      {dialog === "close" && closeable && (
        <CloseWorkerDialog target={target} refresh={refresh} dismiss={() => setDialog(undefined)} />
      )}
    </>
  );
}

export function WorkerSessionSurface({ active }: SurfaceProps) {
  const route = useProjectRoute();
  if (route.view !== "ticket" || !route.workerId) throw new Error("Expected a Worker");
  const { projectId, ticketId, workerId } = route;
  const { ticket, error, loading, refresh } = useTicket(projectId, ticketId, { active });
  const owner = useMemo(
    () => ({ kind: "worker", ticketId, workerId }) as const,
    [ticketId, workerId],
  );
  const t = labels[useLocale()];
  if (!active) return null;
  const worker = ticket?.workers.find((item) => item.id === workerId);
  if (!ticket || !worker) {
    return (
      <div className="ws-placeholder">
        {loading ? (
          <Spinner />
        ) : error !== undefined ? (
          <ErrorBanner error={error} onRetry={refresh} />
        ) : (
          <EmptyState
            title={t.missing}
            description={workerId}
            action={<Button onClick={refresh}>{t.refresh}</Button>}
          />
        )}
        <Button onClick={() => navigate({ projectId, view: "ticket", ticketId, tab: "workers" })}>
          <ArrowLeft size={16} aria-hidden="true" />
          {t.back}
        </Button>
      </div>
    );
  }
  return (
    <div className="ws-session">
      <WorkerHeader
        projectId={projectId}
        ticket={ticket}
        worker={worker}
        owner={owner}
        refresh={refresh}
      />
      {error !== undefined && <ErrorBanner error={error} onRetry={refresh} />}
      <AgentTranscript projectId={projectId} owner={owner} active={active} />
    </div>
  );
}
