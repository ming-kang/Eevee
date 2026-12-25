import {
  type ProjectId,
  type QuestionId,
  type RouterQuestion,
  type TicketId,
  type TicketSummary,
  ticketTitle,
  type WorkerId,
} from "@eevee/protocol";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Link,
  MessageSquare,
  MessageSquareText,
  Trash2,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { ActionMenu } from "./action-menu.tsx";
import { ticketAddress, webLink } from "./address.ts";
import { api, useAction, useQuery } from "./api.ts";
import {
  type BoardSelection,
  nextTicketTab,
  TICKET_TABS,
  type TicketTab,
  ticketAnchor,
  ticketState,
} from "./board.ts";
import { TicketStateIcon, TicketStatus } from "./board-shared.tsx";
import { CopyButton } from "./copy-button.tsx";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { useReadingMemory } from "./navigation.ts";
import { useProjectState } from "./project-events.tsx";
import type { Annotation, Quote, QuoteAnchor } from "./quote.ts";
import { RelativeTime } from "./relative-time.tsx";
import { SelectionQuote } from "./selection-quote.tsx";
import type { SettingsSection } from "./settings.tsx";
import { TicketMentions } from "./ticket-mentions.tsx";
import { isUnseenFinish, unseenFailedTasks } from "./ticket-reads.ts";
import { TicketUsageBadge, useTicketUsage } from "./ticket-usage.tsx";
import { TicketWorkers, WorkerDetail } from "./ticket-workers.tsx";
import { ConfirmDialog, Dialog, ErrorLine } from "./ui.tsx";
import { markTicketRead, useTicketReads } from "./use-ticket-reads.ts";
import { openWorkersOf } from "./worker-close-core.ts";
import { canContinueTicket, workerDisplayName } from "./worker-targets.ts";

type OpenSource = (source: QuoteAnchor, excerpt?: string, deliveredAt?: number) => void;

type BoardDetailProps = {
  projectId: ProjectId;
  ticket: TicketSummary;
  selection: BoardSelection;
  opened: boolean;
  navigate: (next: BoardSelection, push?: boolean) => void;
  leaveWorker: () => void;
  questions: readonly RouterQuestion[];
  openQuestion: (id: QuestionId) => void;
  openSource: OpenSource;
  quote: Quote;
  continueWork: (item: Annotation) => void;
  openSettings: (section?: SettingsSection, provider?: string) => void;
  inactive: boolean;
  close: () => void;
  forget: () => void;
};

function useTicketDetail(projectId: ProjectId, ticketId: TicketId) {
  const load = useCallback(
    async (signal: AbortSignal) => (await api.getTicket(projectId, ticketId, signal)).ticket,
    [projectId, ticketId],
  );
  const [refresh, setRefresh] = useState(0);
  const reload = useCallback(() => setRefresh((value) => value + 1), []);
  const summary = useProjectState()?.tickets.find((item) => item.id === ticketId);
  const previous = useRef(summary);
  useEffect(() => {
    if (previous.current === summary) return;
    previous.current = summary;
    reload();
  }, [summary, reload]);
  const { data: ticket, error } = useQuery(load, refresh);
  return { ticket, error, retry: reload };
}

function TicketTabs({
  id,
  current,
  select,
  workersAlert,
}: {
  id: string;
  current: TicketTab;
  select: (tab: TicketTab) => void;
  workersAlert: ReactNode;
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
          <span>{t(TICKET_TABS[tab])}</span>
          {tab === "workers" && workersAlert}
        </button>
      ))}
    </div>
  );
}

export function BoardDetail(props: BoardDetailProps) {
  const {
    projectId,
    ticket: summary,
    selection,
    opened,
    navigate,
    leaveWorker,
    questions,
    openQuestion,
    openSource,
    quote,
    continueWork,
    openSettings,
    inactive,
    close,
    forget,
  } = props;
  const { t } = useI18n();
  const id = useId();
  const { ticket, error, retry } = useTicketDetail(projectId, summary.id);
  const tab: TicketTab = selection.tab === "workers" ? "workers" : "overview";
  const usage = useTicketUsage(projectId)[summary.id];
  const reads = useTicketReads(projectId);
  const action = useAction();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingClose, setConfirmingClose] = useState(false);
  const [mentionsOpen, setMentionsOpen] = useState(false);
  const scope = useRef<HTMLElement>(null);
  const reader = useReadingMemory<HTMLDivElement>("board-ticket");
  const pending = questions.filter(
    (item) => item.ticketId === summary.id && item.status === "pending",
  );
  const waitingForUser = pending.length > 0;
  const shown = ticket ?? summary;
  const title = ticket ? ticketTitle(ticket.content) || t("Untitled") : summary.title;
  const tabTitle = title || summary.id;
  const closed = shown.closedAt !== undefined;
  const unseenFailures = unseenFailedTasks(summary, reads);
  const [failedTasks, setFailedTasks] = useState(unseenFailures);
  if (unseenFailures > failedTasks) setFailedTasks(unseenFailures);
  useEffect(() => {
    if (opened && !inactive) markTicketRead(projectId, summary);
  }, [opened, inactive, projectId, summary]);
  const failedWorkers =
    ticket?.workers.filter((worker) => worker.closedAt === undefined && worker.failure).length ?? 0;
  const unreadFinish = isUnseenFinish(shown, reads);
  const singleWorker = tab === "workers" && selection.workerId !== undefined;
  const openWorkers = ticket ? openWorkersOf(ticket) : [];

  function selectTab(next: TicketTab) {
    if (next === tab) return;
    navigate(next === "workers" ? { id: summary.id, tab: "workers" } : { id: summary.id }, false);
  }

  function openWorker(workerId: WorkerId) {
    navigate({ id: summary.id, tab: "workers", workerId });
  }

  const name = title || summary.id;
  const workersAlert =
    failedWorkers > 0 || failedTasks > 0 ? (
      <span className="ticket-tab-alert" role="img" aria-label={t("Failed")}>
        <span className="unread-dot" aria-hidden="true" />
        {failedTasks > 0 && <span>{failedTasks}</span>}
      </span>
    ) : undefined;

  return (
    <section
      ref={scope}
      className="pane board-detail"
      aria-label={t("Board detail")}
      aria-hidden={inactive || undefined}
      inert={inactive}
    >
      <div className="ticket-sheet">
        <header className="board-detail-tools">
          <button
            type="button"
            className="icon board-detail-back"
            aria-label={t("Back")}
            title={t("Back")}
            onClick={close}
          >
            <ArrowLeft />
          </button>
          <span className="ticket-origin" title={tabTitle}>
            {summary.id}
          </span>
          {ticket && (
            <button
              type="button"
              className="icon"
              title={t("Ask Router")}
              aria-label={t("Ask Router")}
              onClick={() => quote(tabTitle, ticketAnchor(ticket))}
            >
              <MessageSquareText />
            </button>
          )}
          {ticket && (
            <CopyButton
              label="Copy link"
              text={webLink(ticketAddress(projectId, { ...selection, id: ticket.id }))}
            />
          )}
          {ticket &&
            (closed ? (
              <button
                type="button"
                className="button"
                disabled={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    await api.openTicket(projectId, ticket.id);
                    retry();
                  })
                }
              >
                {t("Reopen")}
              </button>
            ) : (
              <button
                type="button"
                className="button"
                disabled={action.busy}
                onClick={() => setConfirmingClose(true)}
              >
                {t("Close")}
              </button>
            ))}
          {ticket && (
            <ActionMenu
              label={t("Ticket actions")}
              groups={[
                [
                  {
                    label: "Related conversations",
                    icon: <MessageSquare />,
                    run: () => setMentionsOpen(true),
                  },
                  ...(canContinueTicket(ticket)
                    ? [
                        {
                          label: "Continue this work" as const,
                          icon: <Link />,
                          run: () =>
                            continueWork({
                              source: ticketAnchor(ticket),
                              excerpt: tabTitle,
                            }),
                        },
                      ]
                    : []),
                  ...(unreadFinish || unseenFailures > 0
                    ? [
                        {
                          label: "Mark as read" as const,
                          icon: <Check />,
                          run: () => {
                            markTicketRead(projectId, summary);
                            setFailedTasks(0);
                          },
                        },
                      ]
                    : []),
                ],
                [
                  {
                    label: "Delete ticket",
                    icon: <Trash2 />,
                    run: () => setConfirmingDelete(true),
                  },
                ],
              ]}
            />
          )}
        </header>
        <ErrorLine message={action.error || error} />
        {error && (
          <button type="button" className="button self-start" onClick={retry}>
            {t("Retry")}
          </button>
        )}
        <div className="ticket-sheet-head">
          <div className="ticket-sheet-measure">
            <div className="board-detail-title">
              <TicketStateIcon state={ticketState(shown, waitingForUser)} />
              <div className="board-detail-heading">
                <h2>{tabTitle}</h2>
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
              </div>
            </div>
            {pending.length > 0 && (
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
            <TicketTabs id={id} current={tab} select={selectTab} workersAlert={workersAlert} />
          </div>
        </div>
        {tab === "workers" && singleWorker ? (
          <div
            className="worker-tab-host"
            role="tabpanel"
            id={`${id}-panel`}
            aria-labelledby={`${id}-${tab}`}
          >
            {ticket ? (
              <WorkerDetail
                projectId={projectId}
                ticket={ticket}
                selection={selection}
                navigate={navigate}
                leaveWorker={leaveWorker}
                quote={quote}
                openSettings={openSettings}
                inactive={inactive}
                onClosed={retry}
              />
            ) : (
              !error && <p className="ticket-result-loading loading">{t("Loading…")}</p>
            )}
          </div>
        ) : (
          <div ref={reader} className="ticket-sheet-scroll scroll">
            <div className="ticket-sheet-measure">
              <div
                className="board-context"
                role="tabpanel"
                id={`${id}-panel`}
                aria-labelledby={`${id}-${tab}`}
              >
                {ticket ? (
                  tab === "workers" ? (
                    <TicketWorkers
                      projectId={projectId}
                      ticket={ticket}
                      openWorker={openWorker}
                      openSettings={openSettings}
                      onClosed={retry}
                    />
                  ) : (
                    <div className="ticket-context-body ticket-markdown">
                      <Markdown source={ticket.content} />
                    </div>
                  )
                ) : (
                  !error && <p className="ticket-result-loading loading">{t("Loading…")}</p>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
      {ticket && !inactive && tab === "overview" && (
        <SelectionQuote
          scope={scope}
          quote={quote}
          format={(_range, text) => ({ text, source: ticketAnchor(ticket) })}
        />
      )}
      {confirmingClose && ticket && (
        <ConfirmDialog
          title={t("Close {name}?", { name })}
          message={
            openWorkers.length > 0 ? (
              <>
                {t("Close these Workers before closing the Ticket:")}
                <br />
                {openWorkers.map((worker) => workerDisplayName(worker)).join(", ")}
              </>
            ) : undefined
          }
          confirm={openWorkers.length > 0 ? t("Go to Workers") : t("Close")}
          onClose={() => setConfirmingClose(false)}
          onConfirm={() => {
            setConfirmingClose(false);
            if (openWorkers.length > 0) {
              navigate({ id: ticket.id, tab: "workers" }, false);
              return;
            }
            void action.run(async () => {
              await api.closeTicket(projectId, ticket.id);
              retry();
            });
          }}
        />
      )}
      {confirmingDelete && ticket && (
        <ConfirmDialog
          title={t("Delete “{name}”?", { name })}
          message={t("This can’t be undone.")}
          confirm={t("Delete")}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={() => {
            setConfirmingDelete(false);
            void action.run(async () => {
              await api.deleteTicket(projectId, ticket.id);
              forget();
            });
          }}
        />
      )}
      {mentionsOpen && ticket && (
        <Dialog title={t("Related conversations")} onClose={() => setMentionsOpen(false)}>
          <TicketMentions
            projectId={projectId}
            ticket={ticket}
            openMessage={(conversationId, key) => {
              setMentionsOpen(false);
              openSource({ kind: "message", conversationId, key });
            }}
          />
        </Dialog>
      )}
    </section>
  );
}
