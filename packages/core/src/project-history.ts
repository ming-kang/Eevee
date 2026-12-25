import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader } from "@earendil-works/pi-durable";
import {
  type ProjectCounts,
  type ProjectHistoryCursor,
  type ProjectHistoryPage,
  type ProjectState,
  QuestionId,
  type RouterQuestion,
  summarizeTicket,
  TicketId,
  type TicketSummary,
} from "@eevee/protocol";
import {
  cloneRouterQuestion,
  lastSerialCounter,
  ProjectIndexDoc,
  RouterQuestionDoc,
  type StoredTicket,
  TicketIndexDoc,
  type TicketIndexState,
} from "./docs.ts";
import { readTicketTaskCounts } from "./task-events.ts";
import { readTicketsById } from "./ticket-store.ts";
import { readWorkerActivities, toTicket } from "./views.ts";

const PAGE_SIZE = 32;

async function readQuestions(
  reader: DocumentReader,
  ids: readonly QuestionId[],
  context: Context,
): Promise<RouterQuestion[]> {
  const items = await Promise.all(ids.map((id) => reader.snapshot(RouterQuestionDoc, id, context)));
  return items.flatMap((item) => (item ? [cloneRouterQuestion(item)] : []));
}

function questionIds(end: number): QuestionId[] {
  const count = Math.min(PAGE_SIZE, end);
  return Array.from({ length: count }, (_, i) => QuestionId.from(end - count + i + 1));
}

type BoardWindow = {
  readonly open: ReadonlySet<TicketId>;
  readonly recent: readonly TicketId[];
  readonly closed: number;
};

export function boardWindow({
  openIds,
  closedIds,
}: Pick<TicketIndexState, "openIds" | "closedIds">): BoardWindow {
  return {
    open: new Set(openIds),
    recent: closedIds.slice(-PAGE_SIZE),
    closed: closedIds.length,
  };
}

export function boardCounts({ openIds, closedIds }: TicketIndexState) {
  return {
    totalTickets: openIds.length + closedIds.length,
    openTickets: openIds.length,
  };
}

export async function summarizeStoredTickets(
  reader: DocumentReader,
  tickets: readonly StoredTicket[],
  context: Context,
): Promise<TicketSummary[]> {
  return Promise.all(
    tickets.map(async (ticket) =>
      summarizeTicket(
        toTicket(
          ticket,
          await readWorkerActivities(reader, ticket, context),
          await readTicketTaskCounts(reader, ticket, context),
        ),
      ),
    ),
  );
}

export async function readProjectHistory(
  reader: DocumentReader,
  cursor: ProjectHistoryCursor,
  context: Context,
): Promise<ProjectHistoryPage> {
  const ids = (await reader.snapshot(TicketIndexDoc, context))?.closedIds ?? [];
  const end = Math.min(ids.length, cursor.tickets);
  const start = Math.max(0, end - PAGE_SIZE);
  const tickets = await readTicketsById(reader, ids.slice(start, end), context);
  return {
    tickets: await summarizeStoredTickets(reader, tickets, context),
    ...(start > 0 && { history: { tickets: start } }),
  };
}

export async function loadProjectRows(reader: DocumentReader, context: Context) {
  const [board = TicketIndexDoc.definition.initial(), project] = await Promise.all([
    reader.snapshot(TicketIndexDoc, context),
    reader.snapshot(ProjectIndexDoc, context),
  ]);
  const pending = project?.pendingQuestionIds ?? [];
  const totalQuestions = project ? lastSerialCounter(project.lastQuestion, "Question") : 0;
  const window = boardWindow(board);
  const asked = new Set([...pending, ...questionIds(totalQuestions)]);
  const questions = await readQuestions(
    reader,
    [...asked].sort((a, b) => QuestionId.number(a) - QuestionId.number(b)),
    context,
  );
  const shown = new Set([...window.open, ...window.recent, ...waitingTicketIds(questions)]);
  const tickets = await readTicketsById(
    reader,
    [...shown].sort((a, b) => TicketId.number(a) - TicketId.number(b)),
    context,
  );
  const summaries = await summarizeStoredTickets(reader, tickets, context);
  const counts: ProjectCounts = {
    ...boardCounts(board),
    runningTickets: summaries.filter((ticket) => ticket.activity === "running").length,
    pendingQuestions: pending.length,
    totalQuestions,
  };
  return { page: { tickets: summaries, questions }, counts, window };
}

function waitingTicketIds(questions: readonly RouterQuestion[]): TicketId[] {
  return questions.flatMap(({ status, ticketId }) =>
    status === "pending" && ticketId ? [ticketId] : [],
  );
}

export function boundProjectView(state: ProjectState, window: BoardWindow): ProjectState {
  const { history: _previous, ...rest } = state;
  const floor = state.counts.totalQuestions - PAGE_SIZE;
  const questions = state.questions.filter(
    ({ id, status }) => status === "pending" || QuestionId.number(id) > floor,
  );
  const kept = new Set([...window.recent, ...waitingTicketIds(questions)]);
  const tickets = state.tickets.filter(({ id }) => window.open.has(id) || kept.has(id));
  const present = new Set(tickets.map(({ id }) => id));
  const missing = window.recent.findLastIndex((id) => !present.has(id));
  const older = window.closed - (window.recent.length - missing - 1);
  return { ...rest, tickets, questions, ...(older > 0 && { history: { tickets: older } }) };
}
