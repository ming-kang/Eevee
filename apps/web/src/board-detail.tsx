import {
  type ProjectId,
  type QuestionId,
  type RouterQuestion,
  type Ticket,
  type TicketId,
  type TicketSummary,
  type TicketWorker,
  ticketTitle,
} from "@eevee/protocol";
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  MessageSquareText,
  Pencil,
  Trash2,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ticketAddress, webLink } from "./address.ts";
import { api, useAction, useQuery } from "./api.ts";
import {
  type BoardSelection,
  nextTicketTab,
  TICKET_TABS,
  type TicketPanel,
  type TicketTab,
  ticketAnchor,
  ticketState,
  WORKER_ACTIVITY_LABELS,
  workerActivityState,
} from "./board.ts";
import { TicketStateIcon, TicketStatus } from "./board-shared.tsx";
import { CopyButton } from "./copy-button.tsx";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { useReadingMemory } from "./navigation.ts";
import { useProjectSignal } from "./project-events.tsx";
import { ticketStale } from "./project-events-core.ts";
import type { Annotation, Quote, QuoteAnchor } from "./quote.ts";
import { RelativeTime } from "./relative-time.tsx";
import { failureSummary } from "./run-feedback.ts";
import { SelectionQuote } from "./selection-quote.tsx";
import type { SettingsSection } from "./settings.tsx";
import { startTicketDraft, ticketDraftEdit, ticketDraftOutdated } from "./ticket-draft.ts";
import { TicketFold } from "./ticket-fold.tsx";
import { TicketMentions } from "./ticket-mentions.tsx";
import { unseenFailedTasks } from "./ticket-reads.ts";
import { ReportActions, TicketResultDetails } from "./ticket-results.tsx";
import { TicketTasks } from "./ticket-tasks.tsx";
import { TicketTimeline } from "./ticket-timeline.tsx";
import { TicketUsageBadge, useTicketUsage } from "./ticket-usage.tsx";
import { TicketWorkers } from "./ticket-workers.tsx";
import { ConfirmDialog, ErrorLine } from "./ui.tsx";
import { useOpenedTicket, useTicketReads } from "./use-ticket-reads.ts";
import {
  type CloseDialogState,
  closeDialogAfterResult,
  startCloseConfirmation,
} from "./worker-close-core.ts";
import { TicketSession } from "./worker-site.tsx";
import { canContinueTicket, workerDisplayName, workerFailureSettings } from "./worker-targets.ts";
import { ChangesContext } from "./workspace-changes.ts";

type OpenSource = (source: QuoteAnchor, excerpt?: string, deliveredAt?: number) => void;

type BoardDetailProps = {
  projectId: ProjectId;
  ticket: TicketSummary;
  selection: BoardSelection;
  navigate: (next: BoardSelection, push?: boolean) => void;
  questions: readonly RouterQuestion[];
  openQuestion: (id: QuestionId) => void;
  openSource: OpenSource;
  quote: Quote;
  continueWork: (item: Annotation) => void;
  openSettings: (section?: SettingsSection, provider?: string) => void;
  inactive: boolean;
  close: () => void;
  forget: () => void;
  neighbors: { readonly previous?: TicketSummary; readonly next?: TicketSummary };
};

function useTicketDetail(projectId: ProjectId, ticketId: TicketId) {
  const load = useCallback(
    async (signal: AbortSignal) => (await api.getTicket(projectId, ticketId, signal)).ticket,
    [projectId, ticketId],
  );
  const [refresh, setRefresh] = useState(0);
  const reload = useCallback(() => setRefresh((value) => value + 1), []);
  useProjectSignal((signal) => {
    if (ticketStale(signal, ticketId)) reload();
  });
  const { data: ticket, error } = useQuery(load, refresh);
  return { ticket, error, retry: reload };
}

function TicketControls({
  ticket,
  projectId,
  deleted,
  onChanged,
  editing,
  onToggleEdit,
}: {
  ticket: Ticket;
  projectId: ProjectId;
  deleted: () => void;
  onChanged: () => void;
  editing: boolean;
  onToggleEdit: () => void;
}) {
  const { t } = useI18n();
  const action = useAction();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [closeDialog, setCloseDialog] = useState<CloseDialogState>({ step: "idle" });
  const openWorkers = ticket.workers.filter((worker) => worker.closedAt === undefined);
  const close = (stopTasks = false) =>
    action.run(async () => {
      try {
        const result = await api.closeTicketCascade(
          projectId,
          ticket.id,
          stopTasks ? { stopTasks: true } : undefined,
        );
        setCloseDialog(closeDialogAfterResult(result));
      } finally {
        onChanged();
      }
    });
  const closed = ticket.closedAt !== undefined;
  const name = ticketTitle(ticket.content) || t("Untitled");
  return (
    <>
      <ErrorLine message={action.error} />
      {closed ? (
        <button
          type="button"
          className="button"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              await api.openTicket(projectId, ticket.id);
              onChanged();
            })
          }
        >
          {t("Reopen")}
        </button>
      ) : (
        <>
          <button
            type="button"
            className="button"
            disabled={action.busy}
            onClick={() => setCloseDialog(startCloseConfirmation())}
          >
            {t("Close")}
          </button>
          <button
            type="button"
            className="icon"
            title={t("Edit ticket")}
            aria-label={t("Edit ticket")}
            aria-pressed={editing}
            onClick={onToggleEdit}
          >
            <Pencil />
          </button>
        </>
      )}
      <button
        type="button"
        className="icon"
        title={t("Delete ticket")}
        aria-label={t("Delete ticket")}
        disabled={action.busy}
        onClick={() => setConfirmingDelete(true)}
      >
        <Trash2 />
      </button>
      {closeDialog.step === "confirm_close" && (
        <ConfirmDialog
          title={t("Close {name}?", { name })}
          message={
            openWorkers.length
              ? t(
                  "This also closes its open Workers: {workers}. A closed Worker can’t be reopened.",
                  { workers: openWorkers.map(workerDisplayName).join(", ") },
                )
              : undefined
          }
          confirm={t("Close")}
          onClose={() => setCloseDialog({ step: "idle" })}
          onConfirm={() => {
            setCloseDialog({ step: "idle" });
            void close(false);
          }}
        />
      )}
      {closeDialog.step === "confirm_stop_tasks" && (
        <ConfirmDialog
          title={t("Close {name}?", { name })}
          message={
            <>
              {t("Active background tasks prevent closing this Worker:")}
              <br />
              {closeDialog.tasks.map((task, index) => (
                <span key={`${task.workerId ?? ""}:${task.id}`}>
                  {index > 0 && <br />}
                  <code>{task.id}</code> {task.status} — {task.command}
                </span>
              ))}
              <br />
              {t("A closed Worker can’t be reopened.")}
            </>
          }
          confirm={t("Stop tasks and close")}
          cancel={t("Keep Worker")}
          onClose={() => setCloseDialog({ step: "idle" })}
          onConfirm={() => {
            setCloseDialog({ step: "idle" });
            void close(true);
          }}
        />
      )}
      {confirmingDelete && (
        <ConfirmDialog
          title={t("Delete “{name}”?", { name })}
          message={t("This can’t be undone.")}
          confirm={t("Delete")}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={() => {
            setConfirmingDelete(false);
            void action.run(async () => {
              await api.deleteTicket(projectId, ticket.id);
              deleted();
            });
          }}
        />
      )}
    </>
  );
}

function TicketMarkdownEditor({
  ticket,
  projectId,
  onSaved,
  onRefresh,
  onCancel,
}: {
  ticket: Ticket;
  projectId: ProjectId;
  onSaved: () => void;
  onRefresh: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const action = useAction();
  const [draft, setDraft] = useState(() => startTicketDraft(ticket.content));
  const outdated = ticketDraftOutdated(draft, ticket.content);
  return (
    <div className="ticket-markdown-editor">
      <ErrorLine message={action.error} />
      {outdated && (
        <div className="ticket-draft-conflict" role="status">
          <p>{t("This Ticket changed while you were editing. Your draft is kept.")}</p>
          <details>
            <summary>{t("Show the latest text")}</summary>
            <pre>{ticket.content}</pre>
          </details>
          <div className="ticket-editor-actions">
            <button
              type="button"
              className="button"
              disabled={action.busy}
              onClick={() => {
                action.clear();
                setDraft(startTicketDraft(ticket.content));
              }}
            >
              {t("Discard my draft")}
            </button>
            <button
              type="button"
              className="button"
              disabled={action.busy}
              onClick={() => {
                action.clear();
                setDraft({ ...draft, base: ticket.content });
              }}
            >
              {t("Keep mine and replace the latest text")}
            </button>
          </div>
        </div>
      )}
      <textarea
        className="ticket-markdown-input"
        aria-label={t("Ticket Markdown")}
        value={draft.text}
        rows={Math.min(32, Math.max(12, draft.text.split("\n").length + 2))}
        onChange={(event) => setDraft({ ...draft, text: event.target.value })}
      />
      <div className="ticket-editor-actions">
        <button
          type="button"
          className="button"
          disabled={action.busy || outdated || !draft.text.trim()}
          onClick={() =>
            void action.run(async () => {
              try {
                const edit = ticketDraftEdit(draft);
                if (edit) await api.editTicket(projectId, ticket.id, edit);
                onSaved();
              } catch (cause) {
                onRefresh();
                throw cause;
              }
            })
          }
        >
          {t("Save")}
        </button>
        <button type="button" className="button" disabled={action.busy} onClick={onCancel}>
          {t("Cancel")}
        </button>
      </div>
    </div>
  );
}

function TicketTabs({
  id,
  current,
  select,
}: {
  id: string;
  current: TicketTab;
  select: (tab: TicketTab) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="ticket-tabs" role="tablist" aria-label={t("Board detail")}>
      {(Object.keys(TICKET_TABS) as TicketTab[]).map((tab) => (
        <button
          key={tab}
          type="button"
          role="tab"
          id={`${id}-${tab}`}
          aria-controls={`${id}-panel`}
          aria-selected={tab === current}
          tabIndex={tab === current ? 0 : -1}
          onClick={() => select(tab)}
          onKeyDown={(event) => {
            const next = nextTicketTab(event.key, tab);
            if (!next) return;
            event.preventDefault();
            document.getElementById(`${id}-${next}`)?.focus();
            select(next);
          }}
        >
          {t(TICKET_TABS[tab])}
        </button>
      ))}
    </div>
  );
}

function WorkerButton({
  worker,
  open,
}: {
  worker: TicketWorker;
  open: (panel: TicketPanel) => void;
}) {
  const { t } = useI18n();
  const state = workerActivityState(worker);
  const note = worker.failure ? failureSummary(worker.failure, t) : worker.reply?.summary;
  return (
    <button
      type="button"
      className="ticket-progress-worker"
      onClick={() => open({ kind: "run", workerId: worker.id })}
    >
      <span className="ticket-progress-heading">
        {workerDisplayName(worker)}
        <ChevronRight />
      </span>
      <span className="ticket-progress-text">
        {[t(WORKER_ACTIVITY_LABELS[state]), note].filter(Boolean).join(" · ")}
      </span>
    </button>
  );
}

function TicketOverview({
  ticket,
  projectId,
  selection,
  open,
  continueWork,
  openSettings,
  openSource,
}: Pick<
  BoardDetailProps,
  "projectId" | "selection" | "continueWork" | "openSettings" | "openSource"
> & {
  ticket: Ticket;
  open: (panel: TicketPanel) => void;
}) {
  const { t } = useI18n();
  const tasks = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!selection.tasks) return;
    tasks.current?.focus({ preventScroll: true });
    tasks.current?.scrollIntoView({ block: "nearest" });
  }, [selection.tasks]);
  const openWorkers = ticket.workers.filter((worker) => worker.closedAt === undefined);
  const failed = openWorkers.filter((worker) => worker.failure);
  return (
    <>
      {failed.length > 0 && (
        <section className="ticket-attention" aria-label={t("Failed")}>
          {failed.map((worker) => (
            <WorkerButton key={worker.id} worker={worker} open={open} />
          ))}
          <div className="ticket-attention-actions">
            {workerFailureSettings(failed).map(({ section, provider }) => (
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
        </section>
      )}
      {canContinueTicket(ticket) && (
        <button
          type="button"
          className="button justify-self-start"
          onClick={() =>
            continueWork({
              source: ticketAnchor(ticket),
              excerpt: ticketTitle(ticket.content) || ticket.id,
            })
          }
        >
          {t("Continue this work")}
        </button>
      )}
      {openWorkers.length > 0 && (
        <section className="ticket-progress" aria-label={t("Active Workers")}>
          {openWorkers.map((worker) => (
            <WorkerButton key={worker.id} worker={worker} open={open} />
          ))}
        </section>
      )}
      {(ticket.activeTasks > 0 || selection.tasks) && (
        <div ref={tasks} tabIndex={-1}>
          {ticket.activeTasks > 0 ? (
            <TicketTasks projectId={projectId} ticket={ticket} open={open} />
          ) : (
            <p className="ticket-result-loading loading">{t("No background tasks.")}</p>
          )}
        </div>
      )}
      <div className="ticket-context-body ticket-markdown">
        <Markdown source={ticket.content} />
      </div>
      <div className="ticket-folds">
        <TicketFold id={`mentions:${ticket.id}`} title={t("Related conversations")}>
          <TicketMentions
            projectId={projectId}
            ticket={ticket}
            openMessage={(conversationId, key) =>
              openSource({ kind: "message", conversationId, key })
            }
          />
        </TicketFold>
      </div>
    </>
  );
}

export function BoardDetail(props: BoardDetailProps) {
  const {
    projectId,
    ticket: summary,
    selection,
    navigate,
    questions,
    openQuestion,
    openSource,
    quote,
    openSettings,
    inactive,
    close,
    forget,
    neighbors,
  } = props;
  const { t } = useI18n();
  const id = useId();
  const findChange = useContext(ChangesContext);
  const { ticket, error, retry } = useTicketDetail(projectId, summary.id);
  const { panel, section, result } = selection;
  const tabbed = !result;
  const tab: TicketTab = section ?? "overview";
  const [editing, setEditing] = useState(false);
  const usage = useTicketUsage(projectId)[summary.id];
  const pending = questions.filter(
    (item) => item.ticketId === summary.id && item.status === "pending",
  );
  const waitingForUser = pending.length > 0;
  const scope = useRef<HTMLDivElement>(null);
  const reader = useReadingMemory<HTMLDivElement>("ticket-sheet");
  const sheet = useCallback(
    (node: HTMLDivElement | null) => {
      scope.current = node;
      reader(node);
    },
    [reader],
  );
  const back = useRef<HTMLButtonElement>(null);
  const root: BoardSelection = { id: summary.id };
  function open(next: TicketPanel) {
    navigate({ ...selection, panel: next, result: undefined, messageFocus: undefined }, !panel);
  }
  function closePanel() {
    navigate({ ...root, section }, false);
  }
  function selectTab(next: TicketTab) {
    if (next === tab) return;
    scope.current?.scrollTo({ top: 0 });
    navigate({ ...root, section: next === "overview" ? undefined : next, panel }, false);
  }
  const failed = unseenFailedTasks(summary, useTicketReads(projectId));
  const [failures, setFailures] = useState(failed);
  if (failed > failures) setFailures(failed);
  useOpenedTicket(projectId, summary, !inactive);
  useLayoutEffect(() => {
    if (inactive || panel || selection.tasks || editing) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest("dialog[open]")) return;
    const inSheet = active instanceof HTMLElement && Boolean(scope.current?.contains(active));
    if (!inSheet && active !== document.body && active !== null) return;
    if (scope.current) scope.current.scrollTop = 0;
    if (
      inSheet &&
      (active.role === "tab" ||
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement ||
        active.isContentEditable)
    )
      return;
    back.current?.focus({ preventScroll: true });
  }, [selection, panel, inactive, editing]);
  const title = ticket ? ticketTitle(ticket.content) || t("Untitled") : summary.title;
  const shown = ticket ?? summary;
  const resultWorker = result && ticket?.workers.find((worker) => worker.id === result.workerId);
  const heading = result
    ? resultWorker
      ? workerDisplayName(resultWorker)
      : result.workerId
    : title;

  function content(ticket: Ticket): ReactNode {
    if (result)
      return (
        <TicketResultDetails
          key={result.workerId}
          projectId={projectId}
          ticket={ticket}
          workerId={result.workerId}
        />
      );
    switch (section) {
      case "workers":
        return (
          <TicketWorkers
            projectId={projectId}
            ticket={ticket}
            current={panel?.workerId}
            open={open}
            result={(workerId) => navigate({ ...root, result: { workerId } })}
            onClosed={retry}
          />
        );
      case "timeline":
        return <TicketTimeline projectId={projectId} ticket={ticket} open={open} />;
      default:
        return editing ? (
          <TicketMarkdownEditor
            key={ticket.id}
            ticket={ticket}
            projectId={projectId}
            onSaved={() => {
              setEditing(false);
              retry();
            }}
            onRefresh={retry}
            onCancel={() => setEditing(false)}
          />
        ) : (
          <TicketOverview {...props} ticket={ticket} open={open} />
        );
    }
  }

  return (
    <section
      className="pane board-detail"
      data-panel={ticket && panel?.kind}
      aria-label={t("Board detail")}
      aria-hidden={inactive || undefined}
      inert={inactive}
    >
      <div className="pane ticket-sheet">
        <header className="board-detail-tools">
          <button
            ref={back}
            type="button"
            className="icon"
            aria-label={t("Back")}
            title={t("Back")}
            onClick={close}
          >
            <ArrowLeft />
          </button>
          {tabbed ? (
            <span className="ticket-origin">{summary.id}</span>
          ) : (
            <button
              type="button"
              className="ticket-origin"
              title={title}
              onClick={() => navigate(root)}
            >
              {title}
            </button>
          )}
          {tabbed &&
            (
              [
                ["Previous ticket", neighbors.previous, ChevronUp],
                ["Next ticket", neighbors.next, ChevronDown],
              ] as const
            ).map(([label, target, Icon]) => (
              <button
                key={label}
                type="button"
                className="icon"
                aria-label={t(label)}
                title={target ? `${t(label)}\n${target.title}` : t(label)}
                disabled={!target}
                onClick={() => target && navigate({ id: target.id, section }, false)}
              >
                <Icon />
              </button>
            ))}
          {ticket && tabbed && (
            <button
              type="button"
              className="icon"
              title={t("Ask Router")}
              aria-label={t("Ask Router")}
              onClick={() => quote(title, ticketAnchor(ticket))}
            >
              <MessageSquareText />
            </button>
          )}
          {ticket && (
            <CopyButton
              label="Copy link"
              text={webLink(ticketAddress(projectId, { id: ticket.id, section, result, panel }))}
            />
          )}
          {ticket && tabbed && (
            <TicketControls
              ticket={ticket}
              projectId={projectId}
              deleted={forget}
              onChanged={retry}
              editing={editing}
              onToggleEdit={() => setEditing((value) => !value)}
            />
          )}
        </header>
        <ErrorLine message={error} />
        {error && (
          <button type="button" className="button self-start" onClick={retry}>
            {t("Retry")}
          </button>
        )}
        <div ref={sheet} className="ticket-sheet-scroll scroll">
          <div className="ticket-sheet-measure">
            <div className="board-detail-title">
              {tabbed && <TicketStateIcon state={ticketState(shown, waitingForUser)} />}
              <div className="board-detail-heading">
                <h2>{heading}</h2>
                {tabbed && (
                  <div className="board-detail-meta">
                    <TicketStatus state={ticketState(shown, waitingForUser)} />
                    <RelativeTime at={shown.updatedAt} />
                    {summary.todoProgress.total > 0 && (
                      <span className="ticket-todo-count" title={t("To-dos")}>
                        {summary.todoProgress.completed}/{summary.todoProgress.total}
                      </span>
                    )}
                    <TicketUsageBadge usage={usage} detailed />
                  </div>
                )}
              </div>
            </div>
            {tabbed && waitingForUser && (
              <div className="ticket-questions">
                {pending.map((item) => (
                  <button key={item.id} type="button" onClick={() => openQuestion(item.id)}>
                    <span>{item.items[0]?.question}</span>
                    <span className="ticket-question-answer">
                      {t("Answer")}
                      <ChevronRight />
                    </span>
                  </button>
                ))}
              </div>
            )}
            {tabbed && failures > 0 && tab !== "timeline" && (
              <button
                type="button"
                className="ticket-failures"
                onClick={() => {
                  setFailures(0);
                  selectTab("timeline");
                }}
              >
                {t("{count} background tasks failed", { count: failures })}
                <ChevronRight />
              </button>
            )}
            {tabbed && <TicketTabs id={id} current={tab} select={selectTab} />}
            <div
              className="board-context"
              {...(tabbed && {
                role: "tabpanel",
                id: `${id}-panel`,
                "aria-labelledby": `${id}-${tab}`,
              })}
            >
              {ticket ? (
                <ReportActions
                  value={{
                    open,
                    quote,
                    result: (workerId) => navigate({ ...root, result: { workerId } }),
                    change: (path, workerId) =>
                      findChange(path, ticket.workers.find(({ id }) => id === workerId)?.cwd)
                        ?.entry,
                    file: (path, at, workerId) => {
                      const workspace = ticket.workers.find(
                        (worker) => worker.id === workerId,
                      )?.cwd;
                      openSource(
                        { kind: "file", path, diff: true, ...(workspace && { workspace }) },
                        undefined,
                        at,
                      );
                    },
                  }}
                >
                  {content(ticket)}
                </ReportActions>
              ) : (
                !error && <p className="ticket-result-loading loading">{t("Loading…")}</p>
              )}
            </div>
          </div>
        </div>
        {ticket && !inactive && (
          <SelectionQuote
            scope={scope}
            quote={quote}
            format={(_range, text) => ({ text, source: ticketAnchor(ticket) })}
          />
        )}
      </div>
      {ticket && panel && (
        <TicketSession
          projectId={projectId}
          ticket={ticket}
          panel={panel}
          messageFocus={selection.messageFocus}
          setPanel={open}
          openTicket={() => navigate(root)}
          openSettings={openSettings}
          closePanel={closePanel}
          inactive={inactive}
          quote={quote}
        />
      )}
    </section>
  );
}
