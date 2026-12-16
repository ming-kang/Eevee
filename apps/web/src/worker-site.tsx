import {
  formatReportId,
  isClosedTicket,
  type ModelChoice,
  type Ticket,
  type TicketWorker,
} from "@eevee/protocol";
import { ArrowLeft, Square } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { TICKET_STATUS_LABELS, type TicketPanel } from "./board.ts";
import { isStopShortcut } from "./composer-gates.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import { useI18n } from "./i18n.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { useTaskList } from "./task-list.ts";
import { TicketComposer } from "./ticket-composer.tsx";
import { RunProfile, TicketProfilePicker } from "./ticket-profile.tsx";
import { reportRecordView } from "./ticket-results-core.ts";
import { TicketStopDialog } from "./ticket-tasks.tsx";
import { ErrorLine } from "./ui.tsx";
import { workerDisplayName } from "./worker-targets.ts";
import { RunTasks } from "./worker-tasks.tsx";

type SessionProps = {
  projectId: string;
  ticket: Ticket;
  panel: TicketPanel;
  setPanel: (panel?: TicketPanel) => void;
  defaultWorkerModel?: ModelChoice;
  quote: (text: string) => void;
  inactive: boolean;
};

function Execution({
  projectId,
  ticket,
  panel,
  worker,
  quote,
  inactive,
  defaultWorkerModel,
}: Omit<SessionProps, "setPanel"> & { worker: TicketWorker }) {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [task, setTask] = useState<{ taskId: string }>();
  const { conversationId } = worker;
  const { id: ticketId } = ticket;
  const record = panel.kind === "record" ? panel : undefined;
  const owner = useMemo(
    () => ({ kind: "ticket" as const, ticketId, conversationId }),
    [ticketId, conversationId],
  );
  const connect = useCallback(
    (signal: AbortSignal) => {
      void attempt;
      return api.streamTicketRun(projectId, ticketId, conversationId, { signal });
    },
    [attempt, projectId, ticketId, conversationId],
  );
  const live = useConversation(connect, !inactive && !record);
  const taskList = useTaskList({ projectId, owner, enabled: !inactive && !record });
  const entries = useCallback(
    (maxEntryId: number, signal?: AbortSignal) =>
      api.listTicketRunEntries(projectId, ticketId, conversationId, {
        maxEntryId,
        order: "descending",
        limit: 60,
        signal,
      }),
    [projectId, ticketId, conversationId],
  );
  const readRecord = useCallback(
    async (signal: AbortSignal) =>
      record && reportRecordView(record, await entries(record.entryId, signal)),
    [record, entries],
  );
  const saved = useQuery(readRecord, attempt, !!record);
  const view = record ? saved.data : live.view;
  const error = record ? saved.error : live.error;
  const loadEarlier = useCallback(
    async (before: number) => ({ entries: (await entries(before - 1)).entries.toReversed() }),
    [entries],
  );
  useEffect(() => {
    setTask(panel.kind === "task" ? panel : undefined);
  }, [panel]);
  return (
    <>
      <div className="pane worker-execution">
        <ErrorLine message={error || worker.failure?.detail || worker.failure?.reason} />
        {error && (
          <button
            type="button"
            className="button self-start"
            onClick={() => setAttempt((value) => value + 1)}
          >
            {t("Retry")}
          </button>
        )}
        {!record && (
          <RunTasks
            projectId={projectId}
            owner={owner}
            taskList={taskList}
            focusTask={task}
            enabled={!inactive}
          />
        )}
        {view === null ? (
          <p className="ticket-result-unavailable">
            {t("The original execution record is unavailable.")}
          </p>
        ) : (
          <Transcript
            projectId={projectId}
            view={view}
            hidden={inactive}
            quote={quote}
            empty={t("No run messages yet.")}
            loadEarlier={loadEarlier}
            onOpenTask={record ? undefined : (taskId) => setTask({ taskId })}
          />
        )}
      </div>
      {!record && (
        <TicketComposer
          projectId={projectId}
          ticket={ticket}
          recipient={{ kind: "worker", conversationId }}
          view={live.view}
          inactive={inactive}
          fallbackModel={worker.model ?? defaultWorkerModel}
        />
      )}
    </>
  );
}

export function TicketSession(props: SessionProps) {
  const { projectId, ticket, panel, setPanel, inactive, defaultWorkerModel } = props;
  const { t } = useI18n();
  const action = useAction();
  const [confirmingStop, setConfirmingStop] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  const current = useRef<TicketPanel | undefined>(panel);
  useLayoutEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    current.current = panel;
    return () => {
      current.current = undefined;
    };
  }, [panel]);
  const { data: profiles, error } = useQuery(api.getModelProfiles, 0, panel.kind !== "record", {
    cacheKey: "model-profiles",
    staleTimeMs: 30_000,
  });
  const worker =
    panel.kind === "new"
      ? undefined
      : ticket.workers.find(
          (item) =>
            item.conversationId === panel.conversationId &&
            (panel.kind !== "record" || item.n === panel.run),
        );
  const profileId = panel.kind === "new" ? ticket.profile : worker?.profile;
  const profile = profiles?.profiles.find(
    (item) => item.id.toLowerCase() === profileId?.toLowerCase(),
  );
  const canStop = worker?.status === "running" && ticket.status === "running";
  useEffect(() => {
    if (inactive || !canStop) return;
    function shortcut(event: KeyboardEvent) {
      if (!isStopShortcut(event) || document.querySelector("dialog[open]")) return;
      if (!(event.target instanceof Element && event.target.closest(".worker-site"))) return;
      event.preventDefault();
      setConfirmingStop(true);
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [inactive, canStop]);
  const record = panel.kind === "record";
  return (
    <section
      className="worker-site pane"
      aria-label={worker ? workerDisplayName(worker) : t("New Worker")}
    >
      <header className="worker-site-header">
        <button
          ref={back}
          className="icon"
          type="button"
          title={t("Back to ticket")}
          aria-label={t("Back to ticket")}
          onClick={() => setPanel()}
        >
          <ArrowLeft />
        </button>
        {record ? (
          <h3 className="truncate">
            {formatReportId(panel.run)} · {t("Execution record")}
          </h3>
        ) : (
          <select
            className="worker-target-picker"
            aria-label={t("Worker")}
            value={panel.kind === "new" ? "new" : panel.conversationId}
            onChange={(event) => {
              const id = event.target.value;
              setPanel(
                id === "new" ? { kind: "new" } : { kind: "run", conversationId: Number(id) },
              );
            }}
          >
            {ticket.workers.map((item) => (
              <option key={item.conversationId} value={item.conversationId}>
                {workerDisplayName(item)} · {t(TICKET_STATUS_LABELS[item.status])}
              </option>
            ))}
            {panel.kind !== "new" && !worker && (
              <option value={panel.conversationId}>{t("Unavailable Worker")}</option>
            )}
            <option value="new" disabled={ticket.status === "stopping" || isClosedTicket(ticket)}>
              {t("New Worker")}
            </option>
          </select>
        )}
        {panel.kind === "new" && (
          <TicketProfilePicker
            projectId={projectId}
            ticket={ticket}
            action={action}
            data={profiles}
            error={error}
            defaultWorkerModel={defaultWorkerModel}
          />
        )}
        {worker && canStop && (
          <button
            type="button"
            className="icon"
            aria-label={t("Stop Worker: {title}", { title: worker.title })}
            title={t("Stop Worker: {title}", { title: worker.title })}
            onClick={() => setConfirmingStop(true)}
          >
            <Square />
          </button>
        )}
      </header>
      <ErrorLine message={action.error} />
      {worker && confirmingStop && (
        <TicketStopDialog
          projectId={projectId}
          ticket={ticket}
          worker={worker}
          onClose={() => setConfirmingStop(false)}
        />
      )}
      {worker && (
        <div className="worker-site-meta">
          {record ? workerDisplayName(worker) : <RunProfile worker={worker} profile={profile} />}
          {worker.status === "running" && worker.progress && (
            <span className="truncate" title={worker.progress}>
              {worker.progress}
            </span>
          )}
        </div>
      )}
      {panel.kind === "new" ? (
        <TicketComposer
          key="new"
          projectId={projectId}
          ticket={ticket}
          recipient={panel}
          inactive={inactive}
          fallbackModel={profile?.model ?? defaultWorkerModel}
          onCreated={(conversationId) => {
            if (current.current === panel) setPanel({ kind: "run", conversationId });
          }}
        />
      ) : worker ? (
        <PanelBoundary resetKeys={[worker.conversationId, record]}>
          <Execution
            key={`${projectId}:${worker.conversationId}:${record}`}
            {...props}
            worker={worker}
            defaultWorkerModel={profile?.model ?? defaultWorkerModel}
          />
        </PanelBoundary>
      ) : (
        <ErrorLine message={t("Selected Worker is unavailable. Its draft was not reassigned.")} />
      )}
    </section>
  );
}
