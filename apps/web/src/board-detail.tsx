import {
  type ConversationViewPayload,
  type ModelChoice,
  type ModelProfile,
  type ModelProfilesDocument,
  parseConversationView,
  type Ticket,
  type TicketSummary,
} from "@eevee/protocol";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  ListChecks,
  Maximize2,
  Minimize2,
  Square,
  Trash2,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, errorMessage, useAction, useQuery } from "./api.ts";
import type { BoardSelection } from "./board.ts";
import { TicketStatus, TicketToggle } from "./board-shared.tsx";
import { isStopShortcut } from "./composer-gates.ts";
import { pendingUserInputs, queuedRowText } from "./composer-queue.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import { ticketDraftKey } from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { plainText } from "./markdown-text.ts";
import { MessageComposer } from "./message-composer.tsx";
import { thinkingLevelLabel } from "./model-picker-core.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import { ticketDetailKey } from "./project-events-core.ts";
import { TicketResultDetails } from "./ticket-results.tsx";
import { TicketTimeline } from "./ticket-timeline.tsx";
import { TicketUsageBadge, useTicketUsage } from "./ticket-usage.tsx";
import { showToast } from "./toast.tsx";
import { AssistantFooter } from "./transcript-work.tsx";
import { ConfirmDialog, ErrorLine } from "./ui.tsx";
import { discardDraft, useDraft } from "./use-draft.ts";
import { RunTasks } from "./worker-tasks.tsx";

function modelLabel(model: ModelChoice, full = false) {
  return [
    full ? `${model.provider}/${model.modelId}` : model.modelId,
    model.thinkingLevel && thinkingLevelLabel(model.thinkingLevel),
  ]
    .filter(Boolean)
    .join(" · ");
}

function RunProfile({ ticket, profile }: { ticket: Ticket; profile?: ModelProfile }) {
  const { t } = useI18n();
  const run = ticket.run;
  const label = run?.profile ?? run?.model?.modelId;
  if (!label) return null;
  const title = [label, profile?.description, run?.model && modelLabel(run.model, true)]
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

function TicketComposer({
  projectId,
  ticket,
  inactive,
  view,
  fallbackModel,
  onSent,
}: {
  projectId: string;
  ticket: Ticket;
  inactive: boolean;
  view?: ConversationViewPayload;
  fallbackModel?: ModelChoice;
  onSent: () => void;
}) {
  const { t } = useI18n();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const input = useDraft(ticketDraftKey(projectId, ticket.id));
  const queued = pendingUserInputs(parseConversationView(view).queuedInputs);
  return (
    <MessageComposer
      projectId={projectId}
      hidden={inactive}
      textarea={textarea}
      input={input}
      view={view}
      fallbackModel={ticket.run?.model ?? fallbackModel}
      onSent={onSent}
      target={{
        name: "ticket",
        group: "Worker composer",
        label: "Message Worker",
        placeholder: ticket.run ? "Message Worker…" : "Instructions to start…",
        sendLabel: ticket.run ? "Send to ticket" : "Send ticket",
        send: ({ text = "", ...options }) =>
          api.sendTicket(projectId, ticket.id, { content: text, ...options }),
        compact: ticket.run
          ? (request) => api.compactTicket(projectId, ticket.id, request)
          : undefined,
      }}
    >
      {queued.length > 0 && (
        <ul
          className="composer-queue queue-tray worker-queue"
          aria-label={t("Pending messages")}
          aria-live="polite"
        >
          {queued.map((row) => (
            <li key={row.id}>
              <Clock aria-hidden="true" />
              <span className="queue-tray-text">{queuedRowText(row, t("Attachment"))}</span>
            </li>
          ))}
        </ul>
      )}
    </MessageComposer>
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

type RunView = "report" | "run" | "timeline";

const RUN_VIEW_LABELS = { report: "Report", run: "Run", timeline: "Timeline" } as const;

function TicketSession({
  projectId,
  ticket,
  resultFocus,
  quote,
  inactive,
  fallbackModel,
}: {
  projectId: string;
  ticket: Ticket;
  resultFocus?: BoardSelection["resultFocus"];
  quote: (text: string) => void;
  inactive: boolean;
  fallbackModel?: ModelChoice;
}) {
  const { t } = useI18n();
  const [choice, setChoice] = useState<{ view: RunView; focus?: BoardSelection["resultFocus"] }>();
  const linkedResult = choice?.focus === resultFocus ? undefined : resultFocus?.run;
  const chosenView = linkedResult !== undefined ? "timeline" : choice?.view;
  const setChosenView = (view: RunView) => setChoice({ view, focus: resultFocus });
  const active = ticket.status === "running" || ticket.status === "stopping";
  const report = active ? undefined : ticket.report?.text;
  const runView: RunView =
    chosenView === "report" && !report ? "run" : (chosenView ?? (report ? "report" : "run"));
  const connect = useCallback(
    (signal: AbortSignal) => api.streamTicketRun(projectId, ticket.id, { signal }),
    [projectId, ticket.id],
  );
  const hasRun = ticket.run !== undefined;
  const { view, error } = useConversation(connect, hasRun && !inactive);
  const loadEarlier = useCallback(
    async (before: number) => {
      const result = await api.listTicketRunEntries(projectId, ticket.id, {
        maxEntryId: before - 1,
        order: "descending",
        limit: 60,
      });
      return { entries: [...result.entries].reverse() };
    },
    [projectId, ticket.id],
  );
  const owner = useMemo(() => ({ kind: "ticket" as const, ticketId: ticket.id }), [ticket.id]);
  const [taskFocus, setTaskFocus] = useState<{ taskId: string; at: number }>();
  const openTask = useCallback((taskId: string) => setTaskFocus({ taskId, at: Date.now() }), []);

  return (
    <>
      {hasRun && (
        <PanelBoundary resetKeys={[projectId, ticket.id]}>
          <div className="pane worker-execution">
            <ErrorLine message={error} />
            <RunTasks
              key={`${projectId}:${ticket.id}`}
              projectId={projectId}
              owner={owner}
              focusTask={taskFocus}
            />
            <nav className="worker-views" aria-label={t("Run views")}>
              {(report
                ? (["report", "run", "timeline"] as const)
                : (["run", "timeline"] as const)
              ).map((option) => (
                <button
                  key={option}
                  type="button"
                  className="tab"
                  aria-pressed={runView === option}
                  onClick={() => setChosenView(option)}
                >
                  {t(RUN_VIEW_LABELS[option])}
                </button>
              ))}
            </nav>
            {runView === "report" && report ? (
              <div className="worker-report scroll">
                <Markdown source={report} />
                <AssistantFooter text={report} quote={quote} />
              </div>
            ) : linkedResult !== undefined ? (
              <div className="ticket-timeline scroll" key={linkedResult}>
                <button
                  type="button"
                  className="transcript-action timeline-earlier"
                  onClick={() => setChosenView("timeline")}
                >
                  <ArrowLeft /> {t("Back to timeline")}
                </button>
                <TicketResultDetails
                  projectId={projectId}
                  ticketId={ticket.id}
                  run={linkedResult}
                />
              </div>
            ) : runView === "timeline" ? (
              <TicketTimeline
                key={`${projectId}:${ticket.id}`}
                projectId={projectId}
                ticketId={ticket.id}
                open={(target) => {
                  if (target.kind === "task") openTask(target.taskId);
                  else setChosenView("run");
                }}
              />
            ) : (
              <Transcript
                key={view?.conversation.id}
                projectId={projectId}
                view={view}
                quote={quote}
                empty={t("No run messages yet.")}
                loadEarlier={loadEarlier}
                onOpenTask={openTask}
              />
            )}
          </div>
        </PanelBoundary>
      )}
      {ticket.status !== "stopping" && (
        <TicketComposer
          projectId={projectId}
          ticket={ticket}
          inactive={inactive}
          view={view}
          fallbackModel={fallbackModel}
          onSent={() => setChosenView("run")}
        />
      )}
    </>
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
  const ticket: Ticket = {
    ...state.ticket,
    title: summary.title,
    status: summary.status,
    profile: summary.profile,
    progress: summary.progress,
    todos: summary.todos,
    activeTasks: summary.activeTasks,
    failedTasks: summary.failedTasks,
  };
  return { ticket, error: state.error };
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
  const body = ticket.body;
  const hasRun = ticket.run !== undefined;
  const showContext = contextOpen ?? !hasRun;
  const active = ticket.status === "running" || ticket.status === "stopping";
  const failure = ticket.run?.failure;
  const usage = useTicketUsage(projectId)[ticket.id];
  const { data: profiles, error: profileError } = useQuery(api.getModelProfiles, 0, true, {
    cacheKey: "model-profiles",
    staleTimeMs: 30_000,
  });
  const { data: settings } = useQuery(api.getSettings, 0, !hasRun, {
    cacheKey: "settings",
    staleTimeMs: 30_000,
  });
  const defaultWorkerModel = settings?.models?.worker ?? settings?.models?.router ?? undefined;
  const selected = profiles?.profiles.find(
    (profile) =>
      profile.id.toLowerCase() === (ticket.run?.profile ?? ticket.profile)?.toLowerCase(),
  );
  const { run: perform, busy: performing } = action;
  const stop = useCallback(() => {
    if (!performing && ticket.status === "running") {
      void perform(async () => {
        await api.updateTicket(projectId, ticket.id, { status: "stopped" });
      });
    }
  }, [performing, perform, projectId, ticket.id, ticket.status]);
  useEffect(() => {
    if (inactive || ticket.status !== "running") return;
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
  }, [inactive, expanded, stop, ticket.status]);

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
        {!hasRun && (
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
                showToast("Ticket deleted");
                close();
              });
            }}
          />
        )}
        {ticket.status === "running" && (
          <button
            type="button"
            className="icon"
            aria-label={t("Stop ticket")}
            title={t("Stop ticket")}
            disabled={action.busy}
            onClick={stop}
          >
            <Square />
          </button>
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
            {hasRun && <RunProfile ticket={ticket} profile={selected} />}
          </div>
        </div>
      </div>
      <ErrorLine message={action.error || failure?.detail || failure?.reason} />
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
        {ticket.progress?.trim() && (
          <div className="ticket-banner">
            <span className="ticket-banner-label">{t("Progress")}</span>
            {ticket.progress}
          </div>
        )}
      </div>
      <TicketSession
        key={ticket.id}
        resultFocus={resultFocus}
        projectId={projectId}
        ticket={ticket}
        quote={quote}
        inactive={inactive}
        fallbackModel={ticket.profile ? selected?.model : defaultWorkerModel}
      />
    </section>
  );
}
