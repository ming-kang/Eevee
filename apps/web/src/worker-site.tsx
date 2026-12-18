import {
  type BackgroundTaskId,
  formatEeveeRef,
  type ProjectId,
  type Ticket,
  type TicketWorker,
  WorkerId,
} from "@eevee/protocol";
import { ArrowLeft, Ellipsis, Square } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useQuery } from "./api.ts";
import { type TicketPanel, workerStatusLabel } from "./board.ts";
import { isStopShortcut } from "./composer-gates.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import { useI18n } from "./i18n.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import type { MessageFocus, Quote } from "./quote.ts";
import { useTaskList } from "./task-list.ts";
import { RunProfile } from "./ticket-profile.tsx";
import { reportRecordView } from "./ticket-results-core.ts";
import { TicketStopDialog } from "./ticket-tasks.tsx";
import { CopyButton, ErrorLine } from "./ui.tsx";
import { workerDisplayName } from "./worker-targets.ts";
import { RunTasks } from "./worker-tasks.tsx";

type SessionProps = {
  path?: ReactNode;
  projectId: ProjectId;
  ticket: Ticket;
  panel: TicketPanel;
  setPanel: (panel?: TicketPanel) => void;
  quote: Quote;
  messageFocus?: MessageFocus;
  inactive: boolean;
};

function Execution({
  projectId,
  ticket,
  panel,
  worker,
  messageFocus,
  quote,
  inactive,
}: {
  projectId: ProjectId;
  ticket: Ticket;
  panel: TicketPanel;
  worker: TicketWorker;
  quote: Quote;
  messageFocus?: MessageFocus;
  inactive: boolean;
}) {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [task, setTask] = useState<{ taskId: BackgroundTaskId }>();
  const { id: workerId } = worker;
  const { id: ticketId } = ticket;
  const record = panel.kind === "record" ? panel : undefined;
  const owner = useMemo(
    () => ({ kind: "ticket" as const, ticketId, workerId }),
    [ticketId, workerId],
  );
  const connect = useCallback(
    (signal: AbortSignal) => {
      void attempt;
      return api.streamWorker(projectId, ticketId, workerId, { signal });
    },
    [attempt, projectId, ticketId, workerId],
  );
  const live = useConversation(connect, !inactive && !record);
  const taskList = useTaskList({ projectId, owner, enabled: !inactive && !record });
  const entries = useCallback(
    (maxEntryId: number, signal?: AbortSignal) =>
      api.listWorkerEntries(projectId, ticketId, workerId, {
        maxEntryId,
        order: "descending",
        limit: 60,
        signal,
      }),
    [projectId, ticketId, workerId],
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
    async (before: number) => {
      const page = await entries(before - 1);
      return { entries: page.entries.toReversed(), more: !!page.nextCursor };
    },
    [entries],
  );
  useEffect(() => {
    setTask(panel.kind === "task" ? panel : undefined);
  }, [panel]);
  return (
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
          ticketId={ticketId}
          messageFocus={messageFocus}
          view={view}
          hidden={inactive}
          quote={quote}
          empty={t("No run messages yet.")}
          loadEarlier={loadEarlier}
          onOpenTask={record ? undefined : (taskId) => setTask({ taskId })}
        />
      )}
    </div>
  );
}

function WorkerMoreMenu({ worker, onStop }: { worker: TicketWorker; onStop: () => void }) {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover(
    "down",
    186,
    180,
    "end",
  );
  useLayoutEffect(() => {
    if (open) popover.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [open, popover]);
  const label = t("Stop Worker: {title}", { title: worker.title });
  return (
    <>
      <button
        type="button"
        className="icon"
        ref={trigger}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={t("More actions")}
        title={t("More actions")}
        onClick={() => setOpen(!open)}
      >
        <Ellipsis />
      </button>
      {open && (
        <div
          popover="manual"
          className="picker-surface picker-popover worker-more-menu"
          ref={popover}
          style={position}
          role="menu"
          aria-label={t("More actions")}
        >
          <button
            type="button"
            className="picker-row"
            role="menuitem"
            aria-label={label}
            onClick={() => {
              close(true);
              onStop();
            }}
          >
            <Square />
            {t("Stop Worker")}
          </button>
        </div>
      )}
    </>
  );
}

export function TicketSession(props: SessionProps) {
  const { projectId, ticket, panel, setPanel, inactive, quote } = props;
  const { t } = useI18n();
  const [confirmingStop, setConfirmingStop] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, []);
  const worker = ticket.workers.find((item) => item.id === panel.workerId);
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
      aria-label={worker ? workerDisplayName(worker) : t("Unavailable Worker")}
    >
      <header className="worker-site-header">
        <button
          ref={back}
          className="icon"
          type="button"
          title={t("Back")}
          aria-label={t("Back")}
          onClick={() => setPanel()}
        >
          <ArrowLeft />
        </button>
        {props.path ??
          (record ? (
            <h3 className="truncate">
              {panel.workerId} · {t("Execution record")}
            </h3>
          ) : (
            <select
              className="worker-target-picker"
              aria-label={t("Worker")}
              value={panel.workerId}
              onChange={(event) =>
                setPanel({ kind: "run", workerId: WorkerId.parse(event.target.value) })
              }
            >
              {ticket.workers.map((item) => (
                <option key={item.id} value={item.id}>
                  {workerDisplayName(item)} · {t(workerStatusLabel(item))}
                </option>
              ))}
              {!worker && <option value={panel.workerId}>{t("Unavailable Worker")}</option>}
            </select>
          ))}
        {worker && (
          <CopyButton
            label="Copy link"
            successToast="Link copied"
            getText={() => formatEeveeRef({ kind: "worker", projectId, workerId: worker.id })}
          />
        )}
        {worker && canStop && (
          <WorkerMoreMenu worker={worker} onStop={() => setConfirmingStop(true)} />
        )}
      </header>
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
          {record ? workerDisplayName(worker) : <RunProfile worker={worker} />}
          {worker.status === "running" && worker.progress && (
            <span className="truncate" title={worker.progress}>
              {worker.progress}
            </span>
          )}
        </div>
      )}
      {worker ? (
        <PanelBoundary resetKeys={[worker.id, record]}>
          <Execution
            key={`${projectId}:${worker.id}:${record}`}
            projectId={projectId}
            ticket={ticket}
            panel={panel}
            worker={worker}
            messageFocus={props.messageFocus}
            quote={quote}
            inactive={inactive}
          />
        </PanelBoundary>
      ) : (
        <ErrorLine message={t("Selected Worker is unavailable.")} />
      )}
    </section>
  );
}
