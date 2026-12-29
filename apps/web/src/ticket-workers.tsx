import {
  type BackgroundTaskId,
  liveStateOf,
  type ProjectId,
  type Ticket,
  type TicketId,
  type TicketWorker,
  WorkerId,
} from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";
import { ArrowLeft, ChevronRight, CircleX, SquareTerminal, Undo2 } from "lucide-react";
import { Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActionMenu } from "./action-menu.tsx";
import { ticketAddress } from "./address.ts";
import { api } from "./api.ts";
import { type BoardSelection, WORKER_ACTIVITY_LABELS, workerActivityState } from "./board.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import { useOverlay } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import { lazyPart } from "./lazy-part.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { PlaceLink } from "./place-link.tsx";
import type { MessageFocus, Quote } from "./quote.ts";
import { failureSummary } from "./run-feedback.ts";
import { Select } from "./select.tsx";
import type { SettingsSection } from "./settings.tsx";
import { useTaskList } from "./task-list.ts";
import { TaskReader } from "./task-reader.tsx";
import { RunProfile } from "./ticket-profile.tsx";
import { ticketWorkerSelection } from "./ticket-reading.ts";
import type { ReturnToReading } from "./transcript-viewport.ts";
import { Empty, ErrorLine, Loading } from "./ui.tsx";
import { WorkerCloseDialog } from "./worker-close-dialog.tsx";
import { canCloseWorker, workerDisplayName, workerFailureSettings } from "./worker-targets.ts";

export function TicketWorkers({
  projectId,
  ticketId,
  workers,
  openWorker,
}: {
  projectId: ProjectId;
  ticketId: TicketId;
  workers: readonly TicketWorker[];
  openWorker: (selection: BoardSelection) => void;
}) {
  const { t } = useI18n();
  if (!workers.length) return null;
  return (
    <ul className="ticket-workers">
      {workers.map((worker) => {
        const status = workerActivityState(worker);
        const target = ticketWorkerSelection(ticketId, worker);
        const note = worker.failure
          ? failureSummary(worker.failure, t)
          : target.entryId === undefined
            ? undefined
            : worker.reply?.summary;
        return (
          <li key={worker.id} data-status={status}>
            <PlaceLink
              href={ticketAddress(projectId, target)}
              className="ticket-work-row"
              open={() => openWorker(target)}
            >
              <span className="ticket-worker-name">{worker.title}</span>
              <span className="ticket-status" data-status={status}>
                {t(WORKER_ACTIVITY_LABELS[status])}
              </span>
              <ChevronRight aria-hidden="true" />
              {note && (
                <span className="ticket-worker-note" title={note}>
                  {note}
                </span>
              )}
            </PlaceLink>
          </li>
        );
      })}
    </ul>
  );
}

export function WorkerDetail(props: {
  projectId: ProjectId;
  ticket: Ticket;
  selection: BoardSelection;
  navigate: (next: BoardSelection, push?: boolean) => void;
  leaveWorker: () => void;
  quote: Quote;
  openSettings: (section?: SettingsSection, provider?: string) => void;
  inactive: boolean;
  onClosed: () => void;
}) {
  const { ticket, selection, leaveWorker } = props;
  const { t } = useI18n();
  const worker = ticket.workers.find((item) => item.id === selection.workerId);
  if (!worker)
    return (
      <div className="worker-detail-unavailable">
        <Empty>{t("Unavailable Worker")}</Empty>
        <button type="button" className="button" onClick={leaveWorker}>
          {t("Back")}
        </button>
      </div>
    );
  return <WorkerSession key={worker.id} {...props} worker={worker} />;
}

const WorkerToolDetail = lazyPart(async () => ({
  default: (await import("./history-tool-detail.tsx")).HistoryToolDetail,
}));

type WorkerReader =
  | { kind: "tasks"; focus?: { taskId: BackgroundTaskId } }
  | { kind: "record"; entryId: number; callId: string; name: string };

function WorkerSession({
  projectId,
  ticket,
  worker,
  selection,
  navigate,
  leaveWorker,
  quote,
  openSettings,
  inactive,
  onClosed,
}: {
  projectId: ProjectId;
  ticket: Ticket;
  worker: TicketWorker;
  selection: BoardSelection;
  navigate: (next: BoardSelection, push?: boolean) => void;
  leaveWorker: () => void;
  quote: Quote;
  openSettings: (section?: SettingsSection, provider?: string) => void;
  inactive: boolean;
  onClosed: () => void;
}) {
  const { t } = useI18n();
  const [closing, setClosing] = useState(false);
  const [resume, setResume] = useState<ReturnToReading>();
  const { entryId, taskId } = selection;
  const linkedTask = useMemo(
    () => (taskId ? { kind: "tasks" as const, focus: { taskId } } : undefined),
    [taskId],
  );
  const [local, setLocal] = useState<{ entryId?: number; reader: WorkerReader }>();
  if (local && (taskId || local.entryId !== entryId)) setLocal(undefined);
  const reader = linkedTask ?? local?.reader;
  const taskView = reader?.kind === "tasks" ? reader : undefined;
  const record = reader?.kind === "record" ? reader : undefined;
  const back = useRef<HTMLButtonElement>(null);
  const taskButton = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement>(null);
  const openReader = useCallback(
    (reader: WorkerReader) => {
      opener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setLocal({ entryId, reader });
      back.current?.focus({ preventScroll: true });
    },
    [entryId],
  );
  const openTask = useCallback(
    (taskId?: BackgroundTaskId) =>
      openReader({ kind: "tasks", focus: taskId ? { taskId } : undefined }),
    [openReader],
  );
  const openRecord = useCallback(
    (entryId: number, callId: string, name: string) =>
      openReader({ kind: "record", entryId, callId, name }),
    [openReader],
  );
  useLayoutEffect(() => {
    const target = opener.current;
    if (reader || !target || inactive) return;
    opener.current = null;
    (target.isConnected && target !== document.body
      ? target
      : (taskButton.current ?? back.current)
    )?.focus({ preventScroll: true });
  }, [reader, inactive]);
  function returnToConversation() {
    if (taskId) {
      opener.current = taskButton.current ?? back.current;
      navigate({ id: ticket.id, workerId }, false);
    } else setLocal(undefined);
  }
  useOverlay(!!local && !inactive, returnToConversation);
  const { id: workerId } = worker;
  const owner = useMemo(
    () => ({ kind: "worker" as const, ticketId: ticket.id, workerId }),
    [ticket.id, workerId],
  );
  const taskList = useTaskList({ projectId, owner, enabled: !inactive });
  const [attempt, setAttempt] = useState(0);
  const connect = useCallback(
    (signal: AbortSignal, from?: number) => {
      void attempt;
      return api.streamAgent(projectId, owner, { signal, from });
    },
    [attempt, projectId, owner],
  );
  const live = useConversation(connect, !inactive);
  const entries = useCallback(
    (options: ListEntriesOptions) => api.listAgentEntries(projectId, owner, options),
    [projectId, owner],
  );
  const failure = useMemo(
    () =>
      worker.failure && live.view && !liveStateOf(live.view)?.runFailure
        ? failureSummary(worker.failure, t)
        : undefined,
    [live.view, worker.failure, t],
  );
  const focus = useMemo<MessageFocus | undefined>(
    () =>
      entryId === undefined
        ? undefined
        : {
            kind: "message",
            conversationId: WorkerId.number(workerId),
            key: `${entryId}:0`,
          },
    [entryId, workerId],
  );
  const state = workerActivityState(worker);
  const settings = workerFailureSettings([worker]);

  const backLabel = t(reader ? "Back to Worker conversation" : "Back");
  return (
    <div className="worker-detail">
      <div className="worker-detail-toolbar">
        <button
          ref={back}
          type="button"
          className={record ? "worker-record-back" : "icon"}
          aria-label={backLabel}
          title={backLabel}
          onClick={reader ? returnToConversation : leaveWorker}
        >
          <ArrowLeft />
          {record && <span>{backLabel}</span>}
        </button>
        {record ? (
          <h2 className="worker-record-name" title={record.name}>
            {record.name}
          </h2>
        ) : (
          <>
            <div className="worker-identity">
              {ticket.workers.length > 1 ? (
                <Select
                  className="worker-target-picker"
                  ariaLabel={`${t("Switch Worker")}: ${worker.title}`}
                  value={workerId}
                  minWidth={250}
                  onChange={(next) => navigate({ id: ticket.id, workerId: next }, false)}
                  options={ticket.workers.map((item) => ({
                    value: item.id,
                    label: item.title,
                    title: workerDisplayName(item),
                    hint: `${item.id} · ${t(WORKER_ACTIVITY_LABELS[workerActivityState(item)])}`,
                  }))}
                />
              ) : (
                <span className="worker-name" title={worker.title}>
                  {worker.title}
                </span>
              )}
              <span className="worker-number">{workerId}</span>
            </div>
            <div className="worker-meta">
              <span className="ticket-status" data-status={state}>
                {t(WORKER_ACTIVITY_LABELS[state])}
              </span>
              <RunProfile worker={worker} />
            </div>
            {(taskList.tasks.length > 0 || taskList.error) && (
              <button
                type="button"
                hidden={!!taskView}
                className="worker-tasks-button"
                ref={taskButton}
                title={t("Background tasks")}
                onClick={() => openTask()}
              >
                <SquareTerminal aria-hidden="true" />
                <span>{t("Background tasks")}</span>
                {taskList.tasks.length > 0 && (
                  <span className="tabular-nums">{taskList.tasks.length}</span>
                )}
              </button>
            )}
            {!taskView && resume && (
              <button
                type="button"
                className="icon"
                title={t("Back to reading")}
                aria-label={t("Back to reading")}
                onClick={resume.restore}
              >
                <Undo2 aria-hidden="true" />
              </button>
            )}
            {canCloseWorker(worker) && (
              <ActionMenu
                label={t("Actions for {name}", { name: worker.title })}
                groups={[
                  [{ label: "Close Worker", icon: <CircleX />, run: () => setClosing(true) }],
                ]}
              />
            )}
          </>
        )}
      </div>
      {!reader && worker.failure && settings.length > 0 && (
        <div className="worker-detail-failure-actions">
          {settings.map(({ section, provider }) => (
            <button
              type="button"
              className="button"
              key={`${section}:${provider}`}
              onClick={() => openSettings(section, provider)}
            >
              {t(section === "providers" ? "Open provider settings" : "Open model settings")}
            </button>
          ))}
        </div>
      )}
      {taskView && (
        <TaskReader
          projectId={projectId}
          owner={owner}
          taskList={taskList}
          focus={taskView.focus}
          enabled={!inactive}
          hidden={inactive}
        />
      )}
      <div className="worker-detail-transcript" hidden={!!reader}>
        <ErrorLine message={live.error || failure} />
        {live.error && (
          <button
            type="button"
            className="button self-start"
            onClick={() => setAttempt((value) => value + 1)}
          >
            {t("Retry")}
          </button>
        )}
        <PanelBoundary resetKeys={[workerId]}>
          <Transcript
            key={workerId}
            projectId={projectId}
            remember
            mode="worker"
            ticketId={ticket.id}
            messageFocus={focus}
            onReturn={setResume}
            view={live.view}
            hidden={inactive || !!reader}
            quote={quote}
            openSettings={openSettings}
            empty={t("No run messages yet.")}
            readEntries={entries}
            onOpenTask={openTask}
            openRecord={openRecord}
            taskOwner={owner}
          />
        </PanelBoundary>
      </div>
      {record && (
        <section className="worker-call scroll" aria-label={record.name}>
          <PanelBoundary resetKeys={[record]}>
            <Suspense fallback={<Loading />}>
              <WorkerToolDetail
                projectId={projectId}
                owner={owner}
                entryId={record.entryId}
                callId={record.callId}
                quote={quote}
              />
            </Suspense>
          </PanelBoundary>
        </section>
      )}
      {closing && (
        <WorkerCloseDialog
          projectId={projectId}
          ticketId={ticket.id}
          worker={worker}
          onClose={() => setClosing(false)}
          onClosed={onClosed}
        />
      )}
    </div>
  );
}
