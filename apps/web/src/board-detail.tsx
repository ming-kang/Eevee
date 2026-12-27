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
  CircleX,
  Link,
  MessageSquare,
  MessageSquareText,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionMenu } from "./action-menu.tsx";
import { ticketAddress, webLink } from "./address.ts";
import { api, useAction, useQuery } from "./api.ts";
import { type BoardSelection, ticketAnchor, ticketDetailView } from "./board.ts";
import { TicketStateIcon, TicketStatus } from "./board-shared.tsx";
import { CopyButton } from "./copy-button.tsx";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { useReadingMemory, useViewState } from "./navigation.ts";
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
  const { ticket, error, retry } = useTicketDetail(projectId, summary.id);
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
  const view = ticketDetailView(summary, ticket, waitingForUser);
  const [briefOpen, setBriefOpen] = useViewState(`ticket-brief:${summary.id}`, false);
  const title = ticket ? ticketTitle(ticket.content) || t("Untitled") : summary.title;
  const tabTitle = title || summary.id;
  const closed = view.closed;
  const unseenFailures = unseenFailedTasks(summary, reads);
  const [failedTasks, setFailedTasks] = useState(unseenFailures);
  if (unseenFailures > failedTasks) setFailedTasks(unseenFailures);
  useEffect(() => {
    if (opened && !inactive) markTicketRead(projectId, summary);
  }, [opened, inactive, projectId, summary]);
  const openWorkers = view.workers.filter((worker) => worker.closedAt === undefined);
  const unreadFinish = isUnseenFinish(summary, reads);
  const singleWorker = selection.workerId !== undefined;

  function openWorker(workerId: WorkerId) {
    navigate({ id: summary.id, workerId });
  }

  const showBrief = view.body.trim().length > 0;
  const briefBody = (
    <div className="ticket-context-body ticket-markdown">
      <Markdown source={view.body} />
    </div>
  );

  return (
    <section
      ref={scope}
      className="pane board-detail"
      aria-label={t("Board detail")}
      aria-hidden={inactive || undefined}
      inert={inactive}
    >
      <div className="ticket-sheet">
        {singleWorker ? (
          <>
            {(action.error || error) && (
              <div className="board-detail-error">
                <ErrorLine message={action.error || error} />
                {error && (
                  <button type="button" className="button self-start" onClick={retry}>
                    {t("Retry")}
                  </button>
                )}
              </div>
            )}
            <div className="worker-tab-host">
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
          </>
        ) : (
          <>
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
                  text={webLink(ticketAddress(projectId, { id: ticket.id }))}
                />
              )}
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
                      ...(closed
                        ? [
                            {
                              label: "Reopen" as const,
                              icon: <RotateCcw />,
                              run: () =>
                                void action.run(async () => {
                                  await api.openTicket(projectId, ticket.id);
                                  retry();
                                }),
                            },
                          ]
                        : [
                            {
                              label: "Close" as const,
                              icon: <CircleX />,
                              run: () => setConfirmingClose(true),
                            },
                          ]),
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
            {(action.error || error) && (
              <div className="board-detail-error">
                <ErrorLine message={action.error || error} />
                {error && (
                  <button type="button" className="button self-start" onClick={retry}>
                    {t("Retry")}
                  </button>
                )}
              </div>
            )}
            <div className="ticket-sheet-head">
              <div className="ticket-sheet-measure">
                <div className="board-detail-title">
                  <TicketStateIcon state={view.state} />
                  <div className="board-detail-heading">
                    <h2>{tabTitle}</h2>
                    <div className="board-detail-meta">
                      <TicketStatus state={view.state} />
                      <RelativeTime at={summary.updatedAt} />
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
              </div>
            </div>
            <div ref={reader} className="ticket-sheet-scroll scroll">
              <div className="ticket-sheet-measure">
                <div className="board-context">
                  {!ticket && !error && (
                    <p className="ticket-result-loading loading">{t("Loading…")}</p>
                  )}
                  {(failedTasks > 0 || summary.activeTasks > 0) && (
                    <p className="ticket-task-summary">
                      {failedTasks > 0 && (
                        <span className="ticket-task-failed">
                          {t("{count} background tasks failed", { count: failedTasks })}
                        </span>
                      )}
                      {summary.activeTasks > 0 && (
                        <span>
                          {t("Background tasks")}: {summary.activeTasks}
                        </span>
                      )}
                    </p>
                  )}
                  <TicketWorkers workers={view.workers} openWorker={openWorker} />
                  {showBrief &&
                    (view.hasWork ? (
                      <details
                        className="ticket-brief"
                        open={briefOpen}
                        onToggle={(event) => setBriefOpen(event.currentTarget.open)}
                      >
                        <summary>{t("Ticket original")}</summary>
                        {briefBody}
                      </details>
                    ) : (
                      briefBody
                    ))}
                </div>
              </div>
            </div>
          </>
        )}
      </div>
      {ticket && !inactive && !singleWorker && (
        <SelectionQuote
          scope={scope}
          quote={quote}
          format={(_range, text) => ({ text, source: ticketAnchor(ticket) })}
        />
      )}
      {confirmingClose && ticket && (
        <ConfirmDialog
          title={t("Close {name}?", { name: tabTitle })}
          message={
            openWorkers.length > 0 && (
              <>
                {t("This also closes: {workers}.", {
                  workers: openWorkers.map(workerDisplayName).join(", "),
                })}
                <br />
                {t("A closed Worker can’t be reopened.")}
              </>
            )
          }
          confirm={t("Close")}
          onClose={() => setConfirmingClose(false)}
          onConfirm={() => {
            setConfirmingClose(false);
            void action.run(async () => {
              await api.closeTicket(projectId, ticket.id);
              retry();
            });
          }}
        />
      )}
      {confirmingDelete && ticket && (
        <ConfirmDialog
          title={t("Delete “{name}”?", { name: tabTitle })}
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
