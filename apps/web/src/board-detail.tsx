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
  Check,
  ChevronRight,
  CircleX,
  Link,
  MessageSquare,
  MessageSquareText,
  RotateCcw,
  Trash2,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ActionMenu } from "./action-menu.tsx";
import { ticketAddress, webLink } from "./address.ts";
import { api, useAction, useQuery } from "./api.ts";
import { type BoardSelection, ticketAnchor, ticketDetailView } from "./board.ts";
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
import { ticketWorkStats } from "./ticket-reading.ts";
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
  navigate: (next: BoardSelection, push?: boolean) => void;
  leaveWorker: () => void;
  questions: readonly RouterQuestion[];
  openQuestion: (id: QuestionId) => void;
  openSource: OpenSource;
  quote: Quote;
  continueWork: (item: Annotation) => void;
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
    continueWork,
    openSettings,
    inactive,
    forget,
  } = props;
  const { t } = useI18n();
  const { ticket, error, retry } = useTicketDetail(projectId, summary.id);
  const reads = useTicketReads(projectId);
  const action = useAction();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingClose, setConfirmingClose] = useState(false);
  const [mentionsOpen, setMentionsOpen] = useState(false);
  const bodyScope = useRef<HTMLDivElement>(null);
  const workRef = useRef<HTMLElement>(null);
  const workHeadingRef = useRef<HTMLHeadingElement>(null);
  const workHeadingId = useId();
  const readScrollRef = useRef<HTMLDivElement | null>(null);
  const reader = useReadingMemory<HTMLDivElement>(`board-ticket:${summary.id}`);
  const readerRef = useCallback(
    (node: HTMLDivElement | null) => {
      readScrollRef.current = node;
      reader(node);
    },
    [reader],
  );
  const drillScrollTop = useRef<number | null>(null);
  const pending = questions.filter(
    (item) => item.ticketId === summary.id && item.status === "pending",
  );
  const view = ticketDetailView(summary, ticket, pending.length > 0);
  const title = ticket ? ticketTitle(ticket.content) || summary.title : summary.title;
  const tabTitle = title || t("Untitled");
  const closed = view.closed;
  const unseenFailures = unseenFailedTasks(summary, reads);
  const unreadFinish = isUnseenFinish(summary, reads);
  const [failedTasks, setFailedTasks] = useState(unseenFailures);
  if (unseenFailures > failedTasks) setFailedTasks(unseenFailures);
  useEffect(() => {
    if (!inactive) markTicketRead(projectId, summary);
  }, [inactive, projectId, summary]);
  const workStats = ticketWorkStats(view.workers);
  const openWorkers = view.workers.filter((worker) => worker.closedAt === undefined);
  const singleWorker = selection.workerId !== undefined;
  const wasSingleWorker = useRef(singleWorker);
  useLayoutEffect(() => {
    if (wasSingleWorker.current && !singleWorker && drillScrollTop.current !== null) {
      const top = drillScrollTop.current;
      if (readScrollRef.current) readScrollRef.current.scrollTop = top;
      drillScrollTop.current = null;
    }
    wasSingleWorker.current = singleWorker;
  }, [singleWorker]);

  function openWorker(workerId: WorkerId) {
    drillScrollTop.current = readScrollRef.current?.scrollTop ?? null;
    navigate({ id: summary.id, workerId });
  }

  function showProgress() {
    workHeadingRef.current?.focus({ preventScroll: true });
    workRef.current?.scrollIntoView({ block: "start" });
  }

  const hasBody = view.body.trim().length > 0;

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
        {singleWorker ? (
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
        ) : (
          <>
            <div className="board-detail-tools">
              <div className="ticket-tools-inner">
                {workStats.total > 0 && (
                  <button
                    type="button"
                    className="ticket-progress-jump"
                    title={t("Workers")}
                    aria-label={t("Workers")}
                    data-active={workStats.active > 0 || undefined}
                    data-failed={workStats.failed > 0 || undefined}
                    onClick={showProgress}
                  >
                    <Users aria-hidden="true" />
                    <span>{workStats.total}</span>
                  </button>
                )}
                {ticket && (
                  <button
                    type="button"
                    className="icon"
                    title={t("Ask Router")}
                    data-ask-document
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
                        ...(unreadFinish || unseenFailures > 0 || failedTasks > 0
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
              </div>
            </div>
            <div ref={readerRef} className="ticket-sheet-scroll scroll">
              <div className="ticket-sheet-measure">
                <header className="ticket-sheet-head">
                  <h2 className="board-detail-title">{tabTitle}</h2>
                  <div className="board-detail-meta">
                    <TicketStateIcon state={view.state} />
                    <TicketStatus state={view.state} />
                    <RelativeTime at={summary.updatedAt} />
                    {summary.todoProgress.total > 0 && (
                      <span className="ticket-todo-count" title={t("To-dos")}>
                        <progress
                          value={summary.todoProgress.completed}
                          max={summary.todoProgress.total}
                          aria-label={t("To-dos")}
                        />
                        <span>
                          {summary.todoProgress.completed}/{summary.todoProgress.total}
                        </span>
                      </span>
                    )}
                  </div>
                </header>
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
                {!ticket && !error && (
                  <p className="ticket-result-loading loading">{t("Loading…")}</p>
                )}
                {ticket && hasBody && (
                  <div ref={bodyScope} className="ticket-body-markdown">
                    <Markdown source={view.body} genui="local" />
                  </div>
                )}
                {workStats.total > 0 && (
                  <section
                    ref={workRef}
                    className="ticket-work-section"
                    aria-labelledby={workHeadingId}
                  >
                    <h3
                      ref={workHeadingRef}
                      id={workHeadingId}
                      tabIndex={-1}
                      className="ticket-work-heading"
                    >
                      <span>{t("Workers")}</span>
                      <span className="ticket-work-count">{workStats.total}</span>
                      <WorkerUsage projectId={projectId} id={summary.id} />
                    </h3>
                    <TicketWorkers workers={view.workers} openWorker={openWorker} />
                  </section>
                )}
              </div>
            </div>
          </>
        )}
      </div>
      {ticket && !inactive && !singleWorker && (
        <SelectionQuote
          scope={bodyScope}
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
