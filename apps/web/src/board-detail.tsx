import type {
  ModelChoice,
  ModelProfile,
  ModelProfilesDocument,
  Ticket,
  TicketSummary,
  TicketWorker,
  UpdateTicketRequest,
} from "@eevee/protocol";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  ListChecks,
  Maximize2,
  Minimize2,
  Square,
  Trash2,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useState } from "react";
import { api, errorMessage, useAction, useQuery } from "./api.ts";
import type { BoardSelection } from "./board.ts";
import { TicketStatus, TicketToggle } from "./board-shared.tsx";
import { isStopShortcut } from "./composer-gates.ts";
import { newWorkerDraftKey, ticketDraftKey, workerDraftKey } from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { plainText } from "./markdown-text.ts";
import { thinkingLevelLabel } from "./model-picker-core.ts";
import { usePickerPopover } from "./picker-popover.ts";
import { mergeTicketDetail, ticketDetailKey } from "./project-events-core.ts";
import { TicketUsageBadge, useTicketUsage } from "./ticket-usage.tsx";
import { showToast } from "./toast.tsx";
import { ConfirmDialog, ErrorLine } from "./ui.tsx";
import { discardDraft } from "./use-draft.ts";
import { TicketSession } from "./worker-site.tsx";
import {
  defaultTicketRecipient,
  selectedTicketProgress,
  selectedTicketWorker,
  type TicketRecipient,
  ticketStopRequest,
  workerStopRequest,
} from "./worker-targets.ts";

function modelLabel(model: ModelChoice, full = false) {
  return [
    full ? `${model.provider}/${model.modelId}` : model.modelId,
    model.thinkingLevel && thinkingLevelLabel(model.thinkingLevel),
  ]
    .filter(Boolean)
    .join(" · ");
}

function RunProfile({ worker, profile }: { worker?: TicketWorker; profile?: ModelProfile }) {
  const { t } = useI18n();
  const label = worker?.profile ?? worker?.model?.modelId;
  if (!label) return null;
  const title = [label, profile?.description, worker?.model && modelLabel(worker.model, true)]
    .filter(Boolean)
    .join("\n");
  return (
    <span className="worker-profile-pill" title={title}>
      <span className="sr-only">{t("Model profile")}: </span>
      {label}
    </span>
  );
}

function TicketProfilePicker({
  projectId,
  ticket,
  action,
  data,
  error,
  defaultWorkerModel,
}: {
  projectId: string;
  ticket: Ticket;
  action: ReturnType<typeof useAction>;
  data?: ModelProfilesDocument;
  error?: string;
  defaultWorkerModel?: ModelChoice;
}) {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover("down", 340);
  const id = useId();
  const label = ticket.profile ?? t("Default");
  useLayoutEffect(() => {
    if (!open) return;
    const panel = popover.current;
    (
      panel?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ??
      panel?.querySelector("button")
    )?.focus();
  }, [open, popover]);

  function select(profile: string | null) {
    close(true);
    void action.run(async () => {
      await api.updateTicket(projectId, ticket.id, { profile });
    });
  }
  return (
    <>
      <button
        type="button"
        className="composer-hint picker-trigger board-profile-trigger"
        ref={trigger}
        aria-label={`${t("Model profile")}: ${label}`}
        aria-haspopup="dialog"
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        disabled={action.busy}
        onClick={() => setOpen(!open)}
      >
        <span className="truncate">{label}</span>
        <ChevronDown />
      </button>
      {open && (
        <div
          popover="manual"
          className="picker-surface picker-popover profile-popover"
          ref={popover}
          id={id}
          role="dialog"
          aria-label={t("Model profile")}
          style={position}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const buttons = Array.from(popover.current?.querySelectorAll("button") ?? []);
              const row =
                event.target instanceof HTMLButtonElement ? buttons.indexOf(event.target) : -1;
              buttons[
                (row + buttons.length + (event.key === "ArrowDown" ? 1 : -1)) % buttons.length
              ]?.focus();
            }
          }}
        >
          <div className="picker-scroll scroll">
            <button
              type="button"
              className="picker-row"
              aria-pressed={!ticket.profile}
              onClick={() => select(null)}
            >
              <span className="picker-check">{!ticket.profile && <Check />}</span>
              <span className="profile-row-heading grow">
                <span className="truncate">{t("Default")}</span>
                <span
                  className="profile-model truncate"
                  title={
                    defaultWorkerModel
                      ? modelLabel(defaultWorkerModel, true)
                      : t("Default Worker model")
                  }
                >
                  {defaultWorkerModel ? modelLabel(defaultWorkerModel) : t("Not set")}
                </span>
              </span>
            </button>
            {data?.profiles.map((profile) => (
              <button
                type="button"
                className="picker-row profile-row"
                key={profile.id}
                aria-pressed={ticket.profile === profile.id}
                onClick={() => select(profile.id)}
              >
                <span className="picker-check">{ticket.profile === profile.id && <Check />}</span>
                <span className="profile-row-details">
                  <span className="profile-row-heading">
                    <span className="truncate">{profile.id}</span>
                    <span
                      className="profile-model truncate"
                      title={modelLabel(profile.model, true)}
                    >
                      {modelLabel(profile.model)}
                    </span>
                  </span>
                  <span className="profile-description truncate" title={profile.description}>
                    {profile.description}
                  </span>
                </span>
              </button>
            ))}
            <ErrorLine message={error} />
          </div>
        </div>
      )}
    </>
  );
}

function TicketTodos({
  projectId,
  ticket,
  action,
}: {
  projectId: string;
  ticket: Ticket;
  action: ReturnType<typeof useAction>;
}) {
  const { t } = useI18n();
  if (!ticket.todos.length) return null;
  return (
    <ul className="ticket-todos" aria-label={t("To-dos")}>
      {ticket.todos.map((todo) => (
        <li key={todo.id} data-done={todo.done || undefined}>
          <label>
            <input
              type="checkbox"
              checked={todo.done}
              disabled={action.busy}
              onChange={(event) => {
                const done = event.target.checked;
                void action.run(async () => {
                  await api.updateTicket(projectId, ticket.id, {
                    todos: ticket.todos.map((item) =>
                      item.id === todo.id ? { ...item, done } : item,
                    ),
                    expectedRevision: ticket.revision,
                  });
                });
              }}
            />
            <span>{todo.text}</span>
          </label>
        </li>
      ))}
    </ul>
  );
}

type BoardDetailProps = {
  projectId: string;
  resultFocus?: BoardSelection["resultFocus"];
  expanded: boolean;
  inactive: boolean;
  start?: ReactNode;
  close: () => void;
  togglePlacement: () => void;
  quote: (text: string) => void;
};

function useTicketDetail(projectId: string, summary: TicketSummary) {
  const key = ticketDetailKey(summary);
  const [state, setState] = useState<{ key?: string; ticket?: Ticket; error?: string }>({});
  useEffect(() => {
    const controller = new AbortController();
    api.getTicket(projectId, summary.id, controller.signal).then(
      ({ ticket }) => {
        if (!controller.signal.aborted) setState({ key, ticket });
      },
      (error) => {
        if (!controller.signal.aborted)
          setState((previous) => ({ ...previous, error: errorMessage(error) }));
      },
    );
    return () => controller.abort();
  }, [projectId, summary.id, key]);
  if (!state.ticket || state.ticket.id !== summary.id) return { error: state.error };
  return { ticket: mergeTicketDetail(summary, state.ticket), error: state.error };
}

export function BoardDetail({
  ticket: summary,
  ...props
}: BoardDetailProps & { ticket: TicketSummary }) {
  const { projectId } = props;
  const { t } = useI18n();
  const { ticket, error } = useTicketDetail(projectId, summary);
  const failed = summary.failedTasks;
  useEffect(() => {
    if (failed === 0) return;
    const controller = new AbortController();
    api.markTicketSeen(projectId, summary.id, controller.signal).catch(() => {});
    return () => controller.abort();
  }, [projectId, summary.id, failed]);
  if (ticket) return <BoardDetailView {...props} ticket={ticket} />;
  return (
    <section
      className="pane board-detail"
      data-expanded={props.expanded}
      aria-label={t("Board detail")}
      aria-hidden={props.inactive || undefined}
      inert={props.inactive}
    >
      <header className={props.expanded ? "bar board-detail-tools" : "board-detail-tools"}>
        {props.start}
        <button
          type="button"
          className={props.expanded ? "button board-back" : "icon"}
          aria-label={t(props.expanded ? "Back to Router" : "Back to Board")}
          title={t(props.expanded ? "Back to Router" : "Back to Board")}
          onClick={props.close}
        >
          <ArrowLeft />
          {props.expanded && t("Router")}
        </button>
      </header>
      <div className="board-detail-title">
        <h2>{summary.title}</h2>
      </div>
      <ErrorLine message={error} />
    </section>
  );
}

function BoardDetailView({
  projectId,
  ticket,
  resultFocus,
  expanded,
  inactive,
  start,
  close,
  togglePlacement,
  quote,
}: BoardDetailProps & { ticket: Ticket }) {
  const { t } = useI18n();
  const action = useAction();
  const backLabel = t(expanded ? "Back to Router" : "Back to Board");
  const placementLabel = t(expanded ? "Dock to right" : "Expand to center");
  const [contextOpen, setContextOpen] = useState<boolean>();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [pendingStop, setPendingStop] = useState<UpdateTicketRequest>();
  const [recipient, setRecipient] = useState<TicketRecipient>(defaultTicketRecipient);
  const [dismissedFocus, setDismissedFocus] = useState<BoardSelection["resultFocus"]>();
  const selectRecipient = useCallback(
    (target: TicketRecipient) => {
      setDismissedFocus(resultFocus);
      setRecipient(target);
    },
    [resultFocus],
  );
  const body = ticket.body;
  const hasRun = ticket.workers.length > 0;
  const showContext = contextOpen ?? !hasRun;
  const active = ticket.status === "running" || ticket.status === "stopping";
  const selectedWorker = selectedTicketWorker(ticket.workers, recipient);
  const stopRequest = workerStopRequest(ticket, recipient);
  const stopWorker = stopRequest === undefined ? undefined : selectedWorker;
  const stopTicketRequest = ticketStopRequest(ticket);
  const canStop = stopWorker !== undefined;
  const progress = selectedTicketProgress(ticket, recipient);
  const usage = useTicketUsage(projectId)[ticket.id];
  const { data: profiles, error: profileError } = useQuery(api.getModelProfiles, 0, true, {
    cacheKey: "model-profiles",
    staleTimeMs: 30_000,
  });
  const { data: settings } = useQuery(api.getSettings, 0, true, {
    cacheKey: "settings",
    staleTimeMs: 30_000,
  });
  const defaultRouterModel = settings?.models?.router ?? undefined;
  const defaultWorkerModel = settings?.models?.worker ?? defaultRouterModel;
  const selectedProfile = profiles?.profiles.find(
    (profile) => profile.id.toLowerCase() === selectedWorker?.profile?.toLowerCase(),
  );
  const { run: perform, busy: performing } = action;
  const stop = useCallback(() => {
    if (!performing && stopRequest) {
      void perform(async () => {
        await api.updateTicket(projectId, ticket.id, stopRequest);
      });
    }
  }, [performing, perform, projectId, ticket.id, stopRequest]);
  useEffect(() => {
    if (inactive || !canStop) return;
    function shortcut(event: KeyboardEvent) {
      if (!isStopShortcut(event) || document.querySelector("dialog[open]")) return;
      if (
        !expanded &&
        !(event.target instanceof Element && event.target.closest(".board-detail"))
      ) {
        return;
      }
      event.preventDefault();
      stop();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [inactive, expanded, stop, canStop]);

  return (
    <section
      className="pane board-detail"
      data-expanded={expanded}
      aria-label={t("Board detail")}
      aria-hidden={inactive || undefined}
      inert={inactive}
    >
      <header className={expanded ? "bar board-detail-tools" : "board-detail-tools"}>
        {start}
        <button
          type="button"
          className={expanded ? "button board-back" : "icon"}
          aria-label={backLabel}
          title={backLabel}
          onClick={close}
        >
          <ArrowLeft />
          {expanded && t("Router")}
        </button>
        <div className="grow" />
        {(!hasRun || recipient.kind === "new") && (
          <TicketProfilePicker
            key={ticket.id}
            projectId={projectId}
            ticket={ticket}
            action={action}
            data={profiles}
            error={profileError}
            defaultWorkerModel={defaultWorkerModel}
          />
        )}
        {!active && ticket.activeTasks === 0 && (
          <button
            type="button"
            className="icon"
            aria-label={t("Delete ticket")}
            title={t("Delete ticket")}
            disabled={action.busy}
            onClick={() => setConfirmingDelete(true)}
          >
            <Trash2 />
          </button>
        )}
        {confirmingDelete && (
          <ConfirmDialog
            title={t("Delete ticket")}
            message={t("Delete this ticket?")}
            confirm={t("Delete")}
            onClose={() => setConfirmingDelete(false)}
            onConfirm={() => {
              setConfirmingDelete(false);
              void action.run(async () => {
                await api.deleteTicket(projectId, ticket.id);
                discardDraft(ticketDraftKey(projectId, ticket.id));
                discardDraft(newWorkerDraftKey(projectId, ticket.id));
                for (const worker of ticket.workers)
                  discardDraft(workerDraftKey(projectId, ticket.id, worker.conversationId));
                showToast("Ticket deleted");
                close();
              });
            }}
          />
        )}
        {stopWorker && (
          <button
            type="button"
            className="icon"
            aria-label={t("Stop Worker: {assignment}", { assignment: stopWorker.assignment })}
            title={t("Stop Worker: {assignment}", { assignment: stopWorker.assignment })}
            disabled={action.busy}
            onClick={stop}
          >
            <Square />
          </button>
        )}
        {recipient.kind === "router" && stopTicketRequest && (
          <button
            type="button"
            className="icon"
            aria-label={t("Stop ticket")}
            title={t("Stop ticket")}
            disabled={action.busy}
            onClick={() => setPendingStop(stopTicketRequest)}
          >
            <Square />
          </button>
        )}
        {pendingStop && (
          <ConfirmDialog
            title={t("Stop ticket")}
            message={t("Stop all Workers and background services for this ticket?")}
            confirm={t("Stop ticket")}
            onClose={() => setPendingStop(undefined)}
            onConfirm={() => {
              setPendingStop(undefined);
              void action.run(async () => {
                await api.updateTicket(projectId, ticket.id, pendingStop);
              });
            }}
          />
        )}
        <button
          type="button"
          className="icon"
          aria-label={placementLabel}
          title={placementLabel}
          onClick={togglePlacement}
        >
          {expanded ? <Minimize2 /> : <Maximize2 />}
        </button>
      </header>
      <div className="board-detail-title">
        <TicketToggle ticket={ticket} projectId={projectId} action={action} />
        <div className="board-detail-heading">
          <h2>{ticket.title}</h2>
          <div className="board-detail-meta">
            <TicketStatus status={ticket.status} />
            {ticket.todos.length > 0 && (
              <span className="ticket-todo-count" title={t("To-dos")}>
                <ListChecks aria-hidden="true" />
                {ticket.todos.filter((todo) => todo.done).length}/{ticket.todos.length}
              </span>
            )}
            <TicketUsageBadge usage={usage} detailed />
            {selectedWorker && <RunProfile worker={selectedWorker} profile={selectedProfile} />}
          </div>
        </div>
      </div>
      <ErrorLine message={action.error} />
      <div className={hasRun ? "board-context board-context-linked" : "board-context scroll"}>
        {body &&
          (hasRun ? (
            <div className="ticket-context">
              <button
                type="button"
                className="ticket-disclosure"
                aria-expanded={showContext}
                onClick={() => setContextOpen(!showContext)}
              >
                <ChevronRight />
                <span>{t("Ticket context")}</span>
                {!showContext && <span className="truncate ticket-summary">{plainText(body)}</span>}
              </button>
              {showContext && (
                <div className="ticket-context-body scroll">
                  <Markdown source={body} />
                </div>
              )}
            </div>
          ) : (
            <Markdown source={body} />
          ))}
        <TicketTodos projectId={projectId} ticket={ticket} action={action} />
        {progress?.trim() && (
          <div className="ticket-banner">
            <span className="ticket-banner-label">{t("Progress")}</span>
            {progress}
          </div>
        )}
      </div>
      <TicketSession
        key={ticket.id}
        resultFocus={dismissedFocus === resultFocus ? undefined : resultFocus}
        projectId={projectId}
        ticket={ticket}
        recipient={recipient}
        onRecipientChange={selectRecipient}
        profiles={profiles}
        defaultWorkerModel={defaultWorkerModel}
        defaultRouterModel={defaultRouterModel}
        quote={quote}
        inactive={inactive}
      />
    </section>
  );
}
