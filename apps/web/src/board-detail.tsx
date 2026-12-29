import {
  type ProjectId,
  type QuestionId,
  type RouterQuestion,
  type TicketId,
  type TicketMutationRequest,
  type TicketSummary,
  ticketTitle,
} from "@eevee/protocol";
import {
  Check,
  ChevronRight,
  CircleX,
  MessageSquare,
  RotateCcw,
  SquareTerminal,
  Trash2,
  Users,
} from "lucide-react";
import { Activity, useCallback, useEffect, useId, useRef, useState } from "react";
import { ActionMenu } from "./action-menu.tsx";
import { api, useAction, useQuery } from "./api.ts";
import { type BoardSelection, ticketAnchor, ticketDetailView } from "./board.ts";
import { pendingTicketQuestions } from "./board-list-core.ts";
import { QuestionLink, TicketStatus } from "./board-shared.tsx";
import { ProblemError } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { useReadingMemory } from "./navigation.ts";
import { useProjectState } from "./project-events.tsx";
import { projectQueryRevision } from "./project-events-core.ts";
import type { Quote, QuoteAnchor } from "./quote.ts";
import { RelativeTime } from "./relative-time.tsx";
import { SelectionQuote } from "./selection-quote.tsx";
import type { SettingsSection } from "./settings.tsx";
import {
  isRevisionConflict,
  TicketMutationAttempts,
  ticketMutationRequest,
} from "./ticket-lifecycle.ts";
import { TicketMentions } from "./ticket-mentions.tsx";
import { ticketSelectionContext, useTicketQuoteHighlight } from "./ticket-quote.ts";
import { ticketWorkStats } from "./ticket-reading.ts";
import { isUnseenFinish } from "./ticket-reads.ts";
import { TicketUsageBadge, useTicketUsage } from "./ticket-usage.tsx";
import { TicketWorkers, WorkerDetail } from "./ticket-workers.tsx";
import { ConfirmDialog, Dialog, ErrorLine } from "./ui.tsx";
import { markTicketRead, useTicketReads } from "./use-ticket-reads.ts";

type OpenSource = (source: QuoteAnchor, excerpt?: string, deliveredAt?: number) => void;

type BoardDetailProps = {
  projectId: ProjectId;
  ticket: TicketSummary;
  selection: BoardSelection;
  navigate: (next: BoardSelection, push?: boolean) => void;
  leaveWorker: () => void;
  questions: readonly RouterQuestion[];
  openQuestion: (id: QuestionId) => void;
  openSource: OpenSource;
  quote: Quote;
  openSettings: (section?: SettingsSection, provider?: string) => void;
  inactive: boolean;
  forget: () => void;
};

function useTicketDetail(projectId: ProjectId, ticketId: TicketId) {
  const load = useCallback(
    async (signal: AbortSignal) => (await api.getTicket(projectId, ticketId, signal)).ticket,
    [projectId, ticketId],
  );
  const [refresh, setRefresh] = useState(0);
  const reload = useCallback(() => setRefresh((value) => value + 1), []);
  const revision = projectQueryRevision(useProjectState(), ticketId, refresh);
  const { data: ticket, error } = useQuery(load, revision);
  return { ticket, error, retry: reload };
}

function WorkerUsage({ projectId, id }: { projectId: ProjectId; id: TicketId }) {
  const usage = useTicketUsage(projectId);
  return <TicketUsageBadge usage={usage[id]} detailed />;
}

export function BoardDetail(props: BoardDetailProps) {
  const {
    projectId,
    ticket: summary,
    selection,
    navigate,
    leaveWorker,
    questions,
    openQuestion,
    openSource,
    quote,
    openSettings,
    inactive,
    forget,
  } = props;
  const { t } = useI18n();
  const { ticket, error, retry } = useTicketDetail(projectId, summary.id);
  const reads = useTicketReads(projectId);
  const action = useAction();
  const [closeInput, setCloseInput] = useState<TicketMutationRequest>();
  const [deleteInput, setDeleteInput] = useState<TicketMutationRequest>();
  const [reopenAttempts] = useState(() => new TicketMutationAttempts());
  const [mentionsOpen, setMentionsOpen] = useState(false);
  const bodyScope = useRef<HTMLDivElement>(null);
  const workRef = useRef<HTMLElement>(null);
  const workHeadingRef = useRef<HTMLButtonElement>(null);
  const [workersOpen, setWorkersOpen] = useState(false);
  const workHeadingId = useId();
  const reader = useReadingMemory<HTMLDivElement>(`board-ticket:${summary.id}`);
  const pending = pendingTicketQuestions(summary, questions);
  const view = ticketDetailView(summary, ticket, pending.length > 0);
  const title = ticket ? ticketTitle(ticket.content) || summary.title : summary.title;
  const tabTitle = title || t("Untitled");
  const closed = view.closed;
  const unreadFinish = isUnseenFinish(summary, reads);
  useEffect(() => {
    if (!inactive) markTicketRead(projectId, summary);
  }, [inactive, projectId, summary]);
  const workStats = ticketWorkStats(view.workers);
  const openWorkers = view.workers.filter((worker) => worker.closedAt === undefined);
  const singleWorker = selection.workerId !== undefined;

  function showProgress() {
    setWorkersOpen(true);
    requestAnimationFrame(() => {
      workHeadingRef.current?.focus({ preventScroll: true });
      workRef.current?.scrollIntoView({ block: "start" });
    });
  }

  const hasBody = view.body.trim().length > 0;
  const quoteFocus = !inactive && !singleWorker ? selection.quote : undefined;
  const missedQuote = useTicketQuoteHighlight(
    bodyScope,
    quoteFocus,
    ticket ? view.body : undefined,
  );
  const revealMissedNotice = useCallback(
    (node: HTMLDivElement | null) => node?.scrollIntoView({ block: "nearest" }),
    [],
  );

  return (
    <section
      className="pane board-detail"
      aria-label={tabTitle}
      aria-hidden={inactive || undefined}
      inert={inactive}
    >
      <div className="ticket-sheet">
        {(action.error || error) && (
          <div className="board-detail-error">
            <div className="ticket-sheet-measure">
              <ErrorLine message={action.error || error} />
              {error && (
                <button type="button" className="button self-start" onClick={retry}>
                  {t("Retry")}
                </button>
              )}
            </div>
          </div>
        )}
        {singleWorker && (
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
        )}
        <Activity mode={singleWorker ? "hidden" : "visible"}>
          <div ref={reader} className="ticket-sheet-scroll scroll">
            <div className="ticket-sheet-measure">
              <header className="ticket-sheet-head">
                <h2 className="board-detail-title">{tabTitle}</h2>
                <div className="board-detail-meta">
                  <TicketStatus state={view.state} />
                  {workStats.total > 0 && (
                    <button
                      type="button"
                      className="ticket-progress-jump"
                      title={t("{count} Workers", { count: workStats.total })}
                      data-active={workStats.active > 0 || undefined}
                      data-failed={workStats.failed > 0 || undefined}
                      onClick={showProgress}
                    >
                      <Users aria-hidden="true" />
                      <span className="sr-only">
                        {t("{count} Workers", { count: workStats.total })}
                      </span>
                      <span aria-hidden="true">{workStats.total}</span>
                      {workStats.failed > 0 && (
                        <span className="ticket-worker-failures">
                          {t("Failed")} {workStats.failed}
                        </span>
                      )}
                      {summary.activeTasks > 0 && (
                        <span className="ticket-background-count" title={t("Background tasks")}>
                          <SquareTerminal aria-hidden="true" />
                          <span className="sr-only">{t("Background tasks")}</span>{" "}
                          {summary.activeTasks}
                        </span>
                      )}
                    </button>
                  )}
                  {ticket && (
                    <div className="ticket-actions">
                      <button
                        type="button"
                        className="ticket-quote"
                        data-ask-document
                        onClick={() => quote(tabTitle, ticketAnchor(ticket))}
                      >
                        {t("Quote in chat")}
                      </button>
                      <ActionMenu
                        label={t("Ticket actions")}
                        groups={[
                          [
                            {
                              label: "Related conversations",
                              icon: <MessageSquare />,
                              run: () => setMentionsOpen(true),
                            },
                            ...(unreadFinish
                              ? [
                                  {
                                    label: "Mark as read" as const,
                                    icon: <Check />,
                                    run: () => markTicketRead(projectId, summary),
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
                                    run: () => {
                                      const input = reopenAttempts.for(ticket.id, ticket.revision);
                                      void action.run(async () => {
                                        try {
                                          await api.openTicket(projectId, ticket.id, input);
                                          reopenAttempts.forget(ticket.id, input.revision);
                                          retry();
                                        } catch (error) {
                                          if (isRevisionConflict(error)) {
                                            reopenAttempts.forget(ticket.id, input.revision);
                                            retry();
                                          }
                                          throw error;
                                        }
                                      });
                                    },
                                  },
                                  {
                                    label: "Delete ticket" as const,
                                    icon: <Trash2 />,
                                    run: () =>
                                      setDeleteInput(ticketMutationRequest(ticket.revision)),
                                  },
                                ]
                              : [
                                  {
                                    label: "Close ticket" as const,
                                    icon: <CircleX />,
                                    run: () =>
                                      setCloseInput(ticketMutationRequest(ticket.revision)),
                                  },
                                ]),
                          ],
                        ]}
                      />
                    </div>
                  )}
                </div>
              </header>
              {pending.length > 0 && (
                <div className="ticket-questions">
                  {pending.map((item) => (
                    <QuestionLink key={item.id} open={() => openQuestion(item.id)}>
                      {item.items[0]?.question}
                    </QuestionLink>
                  ))}
                </div>
              )}
              {!ticket && !error && (
                <p className="ticket-result-loading loading">{t("Loading…")}</p>
              )}
              {missedQuote && (
                <div
                  ref={revealMissedNotice}
                  className="mb-4 rounded-lg border border-line bg-surface px-3 py-2 text-xs text-muted"
                  role="status"
                  data-quote-missed
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span>{t("Original text when quoted")}</span>
                    <button
                      type="button"
                      className="text-accent"
                      onClick={() => navigate({ id: summary.id })}
                    >
                      {t("View current ticket")}
                    </button>
                  </div>
                  <blockquote className="user-reply-quote" data-anchored="true">
                    <span title={missedQuote.excerpt}>{missedQuote.excerpt}</span>
                  </blockquote>
                </div>
              )}
              {ticket && hasBody && (
                <div ref={bodyScope} className="ticket-body-markdown">
                  <Markdown source={view.body} genui="local" />
                </div>
              )}
              <footer className="ticket-sheet-footer">
                <span className="ticket-content-updated">
                  {t("Body updated")} <RelativeTime at={summary.contentUpdatedAt} />
                </span>
                {summary.todoProgress.total > 0 && (
                  <span className="ticket-todo-count">
                    {t("Checklist")} {summary.todoProgress.completed}/{summary.todoProgress.total}
                  </span>
                )}
              </footer>
              {workStats.total > 0 && (
                <section
                  ref={workRef}
                  className="ticket-work-section"
                  aria-labelledby={workHeadingId}
                >
                  <h3>
                    <button
                      type="button"
                      ref={workHeadingRef}
                      id={workHeadingId}
                      aria-expanded={workersOpen}
                      className="ticket-work-heading"
                      onClick={() => setWorkersOpen(!workersOpen)}
                    >
                      <ChevronRight aria-hidden="true" />
                      <span>{t("Workers")}</span>
                      <span className="ticket-work-count">{workStats.total}</span>
                      {workersOpen && <WorkerUsage projectId={projectId} id={summary.id} />}
                    </button>
                  </h3>
                  {workersOpen && (
                    <TicketWorkers
                      projectId={projectId}
                      ticketId={summary.id}
                      workers={view.workers}
                      openWorker={navigate}
                    />
                  )}
                </section>
              )}
            </div>
          </div>
        </Activity>
      </div>
      {ticket && !inactive && !singleWorker && (
        <SelectionQuote
          scope={bodyScope}
          quote={quote}
          format={(range, text) => {
            const root = bodyScope.current;
            if (!root) return;
            return {
              text,
              source: {
                ...ticketAnchor(ticket),
                context: ticketSelectionContext(range, root),
              },
            };
          }}
        />
      )}
      {closeInput && ticket && (
        <ConfirmDialog
          title={t("Close {name}?", { name: tabTitle })}
          message={
            <>
              {t(
                "Closing stops progress only, not accepting the result; unchecked items stay. You can reopen later without starting work.",
              )}
              {openWorkers.length > 0 && (
                <>
                  <br />
                  {t("Idle Workers also close with it and stay closed after reopening.")}
                </>
              )}
              {pending.length > 0 && (
                <>
                  <br />
                  {t("Pending questions will be withdrawn.")}
                </>
              )}
            </>
          }
          confirm={t("Close")}
          onClose={() => setCloseInput(undefined)}
          onConfirm={async () => {
            try {
              await api.closeTicket(projectId, ticket.id, closeInput);
              setCloseInput(undefined);
              retry();
            } catch (error) {
              retry();
              if (isRevisionConflict(error))
                throw new ProblemError({
                  text: "Ticket changed since this dialog opened. Cancel and review the latest text, then try again.",
                });
              throw error;
            }
          }}
        />
      )}
      {deleteInput && ticket && closed && (
        <ConfirmDialog
          title={t("Delete “{name}”?", { name: tabTitle })}
          message={t(
            "You won’t be able to view this ticket or its Worker conversations in Eevee again. Disk history, attachments, and workspace files are not erased; ticket numbers are never reused.",
          )}
          confirm={t("Delete")}
          onClose={() => setDeleteInput(undefined)}
          onConfirm={async () => {
            try {
              await api.deleteTicket(projectId, ticket.id, deleteInput);
              setDeleteInput(undefined);
              forget();
            } catch (error) {
              retry();
              if (isRevisionConflict(error))
                throw new ProblemError({
                  text: "Ticket changed since this dialog opened. Cancel and review the latest text, then try again.",
                });
              throw error;
            }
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
