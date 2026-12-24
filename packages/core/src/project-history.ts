import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader } from "@earendil-works/pi-durable";
import {
  clipText,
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
  lastSerialCounter,
  ProjectIndexDoc,
  RouterQuestionDoc,
  type StoredTicket,
  TicketIndexDoc,
  type TicketIndexState,
  WorkQueueDoc,
} from "./docs.ts";
import { readTicketsById } from "./ticket-store.ts";

const PAGE_SIZE = 32;
const MAX_ROW_BYTES = 16 * 1024;
const MAX_VIEW_BYTES = 2 * 1024 * 1024;
const COMPACT_TEXT_CHARS = 256;
const COMPACT_DETAIL_CHARS = 512;

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export function questionRow(item: RouterQuestion): RouterQuestion {
  return jsonBytes(item) <= MAX_ROW_BYTES ? item : compactQuestion(item);
}

function compactQuestion(item: RouterQuestion): RouterQuestion {
  const { id, ticketId, status, createdAt, updatedAt } = item;
  return {
    id,
    status,
    createdAt,
    updatedAt,
    partial: true,
    ...(ticketId && { ticketId }),
    items: [{ question: clipText(item.items[0]?.question ?? id, COMPACT_TEXT_CHARS) }],
  };
}

export function ticketRow(ticket: StoredTicket): TicketSummary {
  const row = summarizeTicket(ticket);
  return jsonBytes(row) <= MAX_ROW_BYTES ? row : compactTicket(row);
}

function compactWorker({
  workerId,
  title,
  failure,
  text,
}: NonNullable<TicketSummary["lastWorker"]>) {
  const { detail } = failure ?? {};
  return {
    workerId,
    title,
    ...(text && { text }),
    ...(failure && {
      failure: {
        reason: clipText(failure.reason, COMPACT_TEXT_CHARS),
        ...(detail && detail.length <= COMPACT_DETAIL_CHARS && { detail }),
      },
    }),
  };
}

function compactTicket(row: TicketSummary): TicketSummary {
  const { id, specVersion, status, activeTasks, failedTasks, createdAt, updatedAt, revision } = row;
  return {
    id,
    specVersion,
    status,
    ...(row.blockedReason && { blockedReason: row.blockedReason }),
    ...(row.aside && { aside: row.aside }),
    ...(row.activity && { activity: row.activity }),
    activeTasks,
    failedTasks,
    createdAt,
    updatedAt,
    revision,
    partial: true,
    title: clipText(row.title, COMPACT_TEXT_CHARS),
    todos: [],
    ...(row.lastWorker
      ? { lastWorker: compactWorker(row.lastWorker) }
      : row.preview && { preview: clipText(row.preview, COMPACT_TEXT_CHARS) }),
  };
}

async function readQuestions(
  reader: DocumentReader,
  ids: readonly QuestionId[],
  context: Context,
): Promise<RouterQuestion[]> {
  const items = await Promise.all(ids.map((id) => reader.snapshot(RouterQuestionDoc, id, context)));
  return items.flatMap((item) => (item ? [questionRow(item)] : []));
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

export function boardCounts({ openIds, closedIds, blockedCount }: TicketIndexState) {
  return {
    totalTickets: openIds.length + closedIds.length,
    openTickets: openIds.length,
    blockedTickets: blockedCount,
  };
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
  return { tickets: tickets.map(ticketRow), ...(start > 0 && { history: { tickets: start } }) };
}

export async function loadProjectRows(reader: DocumentReader, context: Context) {
  const [board = TicketIndexDoc.definition.initial(), project, work] = await Promise.all([
    reader.snapshot(TicketIndexDoc, context),
    reader.snapshot(ProjectIndexDoc, context),
    reader.snapshot(WorkQueueDoc, context),
  ]);
  const pending = project?.pendingQuestionIds ?? [];
  const totalQuestions = project ? lastSerialCounter(project.lastQuestion, "Question") : 0;
  const counts: ProjectCounts = {
    ...boardCounts(board),
    runningTickets: work?.ticketIds.length ?? 0,
    pendingQuestions: pending.length,
    totalQuestions,
  };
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
  return { page: { tickets: tickets.map(ticketRow), questions }, counts, window };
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

export function fitProjectView(state: ProjectState): ProjectState {
  let excess = jsonBytes(state) - MAX_VIEW_BYTES;
  if (excess <= 0) return state;
  const compacted = new Map<TicketSummary | RouterQuestion, TicketSummary | RouterQuestion>();
  const candidates = [
    ...state.tickets.map((row) => [row, compactTicket(row)] as const),
    ...state.questions.map((row) => [row, compactQuestion(row)] as const),
  ]
    .map(([row, compact]) => ({ row, compact, saved: jsonBytes(row) - jsonBytes(compact) }))
    .sort((a, b) => b.saved - a.saved);
  for (const { row, compact, saved } of candidates) {
    if (excess <= 0 || saved <= 0) break;
    compacted.set(row, compact);
    excess -= saved;
  }
  const fit = <T extends TicketSummary | RouterQuestion>(row: T) =>
    (compacted.get(row) as T | undefined) ?? row;
  return { ...state, tickets: state.tickets.map(fit), questions: state.questions.map(fit) };
}
