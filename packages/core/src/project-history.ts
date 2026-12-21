import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader } from "@earendil-works/pi-durable";
import {
  clipText,
  type ProjectCounts,
  type ProjectHistoryCursors,
  type ProjectHistoryPage,
  type ProjectState,
  QuestionId,
  type RouterQuestion,
  summarizeTicket,
  type TicketId,
  type TicketSummary,
} from "@eevee/protocol";
import {
  lastSerialCounter,
  NotesIndexDoc,
  ProjectIndexDoc,
  RouterQuestionDoc,
  type StoredTicket,
  TicketIndexDoc,
  WorkQueueDoc,
} from "./docs.ts";
import { readTicketsById } from "./ticket-store.ts";

const PAGE_SIZE = 32;
const MAX_ROW_BYTES = 16 * 1024;

export function questionRow(item: RouterQuestion): RouterQuestion {
  if (Buffer.byteLength(JSON.stringify(item)) <= MAX_ROW_BYTES) return item;
  const { id, ticketId, status, createdAt, updatedAt } = item;
  return {
    id,
    status,
    createdAt,
    updatedAt,
    partial: true,
    ...(ticketId && { ticketId }),
    items: [{ question: clipText(item.items[0]?.question ?? id, 512) }],
  };
}

export function ticketRow(ticket: StoredTicket): TicketSummary {
  const row = summarizeTicket(ticket);
  if (Buffer.byteLength(JSON.stringify(row)) <= MAX_ROW_BYTES) return row;
  const { id, specVersion, status, activeTasks, failedTasks, createdAt, updatedAt, revision } = row;
  return {
    id,
    specVersion,
    status,
    activeTasks,
    failedTasks,
    createdAt,
    updatedAt,
    revision,
    partial: true,
    title: clipText(row.title, 256),
    todos: [],
    ...(row.preview && { preview: clipText(row.preview, 256) }),
    ...(row.lastDispatch && {
      lastDispatch: {
        workerId: row.lastDispatch.workerId,
        dispatchNo: row.lastDispatch.dispatchNo,
      },
    }),
  };
}

async function loadRows(
  reader: DocumentReader,
  context: Context,
  ticketIds: readonly TicketId[],
  questionIds: readonly QuestionId[],
): Promise<ProjectHistoryPage> {
  const [tickets, questions] = await Promise.all([
    readTicketsById(reader, ticketIds, context),
    Promise.all(questionIds.map((id) => reader.snapshot(RouterQuestionDoc, id, context))),
  ]);
  return {
    tickets: tickets.map(ticketRow),
    questions: questions.flatMap((item) => (item ? [questionRow(item)] : [])),
  };
}

function questionIds(end: number): QuestionId[] {
  const count = Math.min(PAGE_SIZE, end);
  return Array.from({ length: count }, (_, i) => QuestionId.from(end - count + i + 1));
}

function recentWithActive<T>(recent: T[], active: readonly T[]): T[] {
  const seen = new Set(recent);
  const previous = active
    .slice(-2 * PAGE_SIZE)
    .filter((id) => !seen.has(id))
    .slice(-PAGE_SIZE);
  return [...previous, ...recent];
}

export async function readProjectHistory(
  reader: DocumentReader,
  cursors: ProjectHistoryCursors,
  context: Context,
): Promise<ProjectHistoryPage> {
  const [board, project] = await Promise.all([
    cursors.tickets ? reader.snapshot(TicketIndexDoc, context) : undefined,
    cursors.questions ? reader.snapshot(ProjectIndexDoc, context) : undefined,
  ]);
  const ids = board?.ids ?? [];
  const end = Math.min(ids.length, cursors.tickets ?? 0);
  const questions = Math.min(
    project ? lastSerialCounter(project.lastQuestion, "Question") : 0,
    cursors.questions ?? 0,
  );
  const page = await loadRows(
    reader,
    context,
    ids.slice(Math.max(0, end - PAGE_SIZE), end),
    questionIds(questions),
  );
  const history: ProjectHistoryCursors = {};
  if (end > PAGE_SIZE) history.tickets = end - PAGE_SIZE;
  if (questions > PAGE_SIZE) history.questions = questions - PAGE_SIZE;
  if (Object.keys(history).length) page.history = history;
  return page;
}

export function recentTicketIds(ids: readonly TicketId[]) {
  return ids.slice(-PAGE_SIZE);
}

export async function loadProjectRows(reader: DocumentReader, context: Context) {
  const [board, project, work, notes] = await Promise.all([
    reader.snapshot(TicketIndexDoc, context),
    reader.snapshot(ProjectIndexDoc, context),
    reader.snapshot(WorkQueueDoc, context),
    reader.snapshot(NotesIndexDoc, context),
  ]);
  const ids = board?.ids ?? [];
  const pending = project?.pendingQuestionIds ?? [];
  const counts: ProjectCounts = {
    totalTickets: ids.length,
    runningTickets: work?.ticketIds.length ?? 0,
    failedTickets: board?.failedCount ?? 0,
    pendingQuestions: pending.length,
    totalQuestions: project ? lastSerialCounter(project.lastQuestion, "Question") : 0,
  };
  const page = await loadRows(
    reader,
    context,
    recentWithActive(ids.slice(-PAGE_SIZE), work?.ticketIds ?? []),
    recentWithActive(questionIds(counts.totalQuestions), pending),
  );
  return { page, counts, ids: recentTicketIds(ids), notesRevision: notes?.revision ?? 0 };
}

export function boundProjectView(state: ProjectState, ids: readonly TicketId[]): ProjectState {
  const history: ProjectHistoryCursors = {};
  const { counts } = state;
  const recent = new Set(ids);
  const tickets = state.tickets.filter((t) => recent.has(t.id));
  const earlier = state.tickets
    .filter((t) => !recent.has(t.id) && (t.status === "running" || t.status === "stopping"))
    .slice(-PAGE_SIZE);
  const present = new Set(tickets.map((t) => t.id));
  let end = counts.totalTickets;
  for (let i = ids.length - 1; i >= 0; i--) {
    const id = ids[i];
    if (!id || !present.has(id)) break;
    end--;
  }
  if (end) history.tickets = end;
  const floor = counts.totalQuestions - PAGE_SIZE;
  const currentQuestions = state.questions.filter((q) => QuestionId.number(q.id) > floor);
  const pending = state.questions
    .filter((q) => QuestionId.number(q.id) <= floor && q.status === "pending")
    .slice(-PAGE_SIZE);
  if (floor > 0) history.questions = floor;
  const { history: _previous, ...rest } = state;
  return {
    ...rest,
    tickets: [...earlier, ...tickets],
    questions: [...pending, ...currentQuestions],
    ...(Object.keys(history).length && { history }),
  };
}
