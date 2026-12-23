import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  type ConversationId,
  type DocumentReader,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  type AnswerQuestionRequest,
  type QuestionAnsweredNoticeData,
  QuestionId,
  type QuestionItem,
  type RouterQuestion,
  TicketId,
} from "@eevee/protocol";
import {
  cloneQuestionItem,
  cloneRouterQuestion,
  lastSerialCounter,
  nextSerialCounter,
  ProjectIndexDoc,
  type ProjectIndexState,
  RouterQuestionDoc,
  type StoredTicket,
  TicketDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { appendEvents, type EventDraft } from "./events.ts";
import { admitNotice, type TicketNoticeScope } from "./notice.ts";

type QuestionMutationHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
  conversation(id: ConversationId, context: Context): Promise<ConversationHandle | undefined>;
  now?(): number;
};

export type CreateRouterQuestionInput = {
  readonly ticketId?: TicketId;
  readonly items: readonly QuestionItem[];
};

function aboutTicket({ ticketId }: RouterQuestion): string {
  return ticketId === undefined ? "" : ` about Ticket ${ticketId}`;
}

function formatQuestionAnsweredNotice(item: RouterQuestion): string {
  const answers = item.answers ?? [];
  const lines = [
    `The user answered your ${item.items.length === 1 ? "question" : "questions"} ${item.id}${aboutTicket(item)}:`,
  ];
  item.items.forEach((question, index) => {
    lines.push(`${index + 1}. ${question.question}\n   Answer: ${answers[index] ?? ""}`);
  });
  return lines.join("\n");
}

export function formatQuestionCreated(item: RouterQuestion): string {
  return `Question ${item.id}${aboutTicket(item)} is visible to the user. Do not repeat it; the answer arrives automatically. Withdraw ${item.id} with withdraw_question if it becomes unnecessary.`;
}

export function questionSubject(item: RouterQuestion): string {
  return item.items.map((question) => question.question).join(" / ");
}

function removePendingQuestionId(
  index: { pendingQuestionIds: QuestionId[] },
  questionId: QuestionId,
): void {
  const at = index.pendingQuestionIds.indexOf(questionId);
  if (at !== -1) index.pendingQuestionIds.splice(at, 1);
}

function republishTicket(ticket: StoredTicket, at: number): void {
  ticket.updatedAt = at;
}

function questionResolvedEvent(
  item: RouterQuestion,
  how: "answered" | "withdrawn",
  detached = false,
): EventDraft {
  return {
    type: "question.resolved",
    ...(detached || item.ticketId === undefined ? {} : { ticketId: item.ticketId }),
    data: { questionId: item.id, how, item },
  };
}

async function requireQuestionDocInTx(
  tx: Tx,
  index: ProjectIndexState,
  id: QuestionId,
): Promise<RouterQuestion> {
  if (
    !QuestionId.is(id) ||
    QuestionId.number(id) > lastSerialCounter(index.lastQuestion, "Question")
  ) {
    throw new ProjectError("question_not_found", `Unknown question ${id}`);
  }
  const doc = await tx.doc(RouterQuestionDoc, id, null);
  if (doc.id !== id || doc.items.length === 0) {
    throw new ProjectError("question_not_found", `Unknown question ${id}`);
  }
  return doc;
}

function sameAnswers(stored: readonly string[] | undefined, answers: readonly string[]): boolean {
  return (
    stored !== undefined &&
    stored.length === answers.length &&
    stored.every((answer, index) => answer === answers[index])
  );
}

export async function createRouterQuestion(
  host: QuestionMutationHost,
  input: CreateRouterQuestionInput,
  context: Context = BACKGROUND_CONTEXT,
): Promise<RouterQuestion> {
  const { ticketId } = input;
  if (ticketId !== undefined && !TicketId.is(ticketId)) {
    throw new ProjectError("ticket_not_found", `Unknown Ticket ${ticketId}.`);
  }
  if (input.items.length === 0) {
    throw new ProjectError("invalid_request", "A question requires at least one item.");
  }
  const items = input.items.map((item) => {
    const question = item.question.trim();
    if (question === "") {
      throw new ProjectError("invalid_request", "Question text must not be empty.");
    }
    const labels = new Set<string>();
    for (const option of item.options ?? []) {
      const label = option.label.trim().toLowerCase();
      if (!label || label === "other" || labels.has(label)) {
        throw new ProjectError(
          "invalid_request",
          "Option labels must be non-empty, unique, and not use the reserved label 'Other'.",
        );
      }
      labels.add(label);
    }
    if (
      item.recommended !== undefined &&
      !item.options?.some((option) => option.label === item.recommended)
    )
      throw new ProjectError("invalid_request", "recommended must match an option label exactly.");
    return { ...cloneQuestionItem(item), question };
  });

  return host.commit(async (tx) => {
    const ticket =
      ticketId === undefined ? undefined : (await tx.doc(TicketDoc, ticketId, null)).ticket;
    if (ticketId !== undefined && !ticket)
      throw new ProjectError("ticket_not_found", `Unknown Ticket ${ticketId}.`);
    const index = await tx.doc(ProjectIndexDoc);
    const serial = nextSerialCounter(index.lastQuestion, "Question");
    const id = QuestionId.from(serial);
    const doc = await tx.doc(RouterQuestionDoc, id, id);
    if (doc.id !== id || doc.items.length > 0 || index.pendingQuestionIds.includes(id)) {
      throw new ProjectError(
        "internal_error",
        `Question ${id} already exists; refusing to overwrite it.`,
      );
    }
    const now = host.now?.() ?? Date.now();
    index.lastQuestion = serial;
    index.pendingQuestionIds.push(id);
    if (ticketId !== undefined) doc.ticketId = ticketId;
    if (ticket) republishTicket(ticket, now);
    doc.items = items;
    doc.createdAt = now;
    doc.updatedAt = now;
    const item = cloneRouterQuestion(doc);
    await appendEvents(tx, [
      {
        type: "question.created",
        ...(ticketId === undefined ? {} : { ticketId }),
        data: { questionId: item.id, item },
      },
    ]);
    return item;
  }, context);
}

export async function pendingQuestionsInTx(tx: Tx) {
  const index = await tx.doc(ProjectIndexDoc);
  const items = await Promise.all(
    index.pendingQuestionIds.map((id) => tx.doc(RouterQuestionDoc, id, null)),
  );
  return { index, items };
}

export async function invalidateTicketQuestionsInTx(
  tx: Tx,
  ticketId: TicketId,
  now: number,
  scope: TicketNoticeScope,
): Promise<void> {
  if (typeof scope !== "string") return;
  const { index, items } = await pendingQuestionsInTx(tx);
  if (!items.length) return;
  const remaining: QuestionId[] = [];
  const events: EventDraft[] = [];
  for (const item of items) {
    if (item.status !== "pending") continue;
    if (item.ticketId !== ticketId) {
      remaining.push(item.id);
      continue;
    }
    item.status = "withdrawn";
    delete item.answers;
    item.updatedAt = now;
    events.push(questionResolvedEvent(cloneRouterQuestion(item), "withdrawn", scope === "deleted"));
  }
  index.pendingQuestionIds = remaining;
  await appendEvents(tx, events);
}

export async function answerRouterQuestion(
  host: QuestionMutationHost,
  questionId: QuestionId,
  input: AnswerQuestionRequest,
  context: Context = BACKGROUND_CONTEXT,
): Promise<RouterQuestion> {
  const router = await host.conversation(ROOT_CONVERSATION_ID, context);
  if (router === undefined) throw new Error("Router conversation is unavailable");
  return host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    const doc = await requireQuestionDocInTx(tx, index, questionId);
    if (doc.status === "answered") {
      if (sameAnswers(doc.answers, input.answers)) return cloneRouterQuestion(doc);
      throw new ProjectError("question_closed", `Question ${questionId} is already answered`);
    }
    if (doc.status === "withdrawn") {
      throw new ProjectError("question_closed", `Question ${questionId} is already withdrawn`);
    }
    if (!Array.isArray(input.answers) || input.answers.length !== doc.items.length)
      throw new ProjectError(
        "invalid_request",
        `Question ${questionId} expects ${doc.items.length} answer(s), received ${
          Array.isArray(input.answers) ? input.answers.length : 0
        }.`,
      );
    if (input.answers.some((answer) => typeof answer !== "string" || answer.trim() === ""))
      throw new ProjectError("invalid_request", `Question ${questionId} has a blank answer.`);
    doc.answers = [...input.answers];
    doc.status = "answered";
    doc.updatedAt = host.now?.() ?? Date.now();
    removePendingQuestionId(index, doc.id);
    const result = cloneRouterQuestion(doc);
    await appendEvents(tx, [questionResolvedEvent(result, "answered")]);

    const data: QuestionAnsweredNoticeData = {
      type: "question_answered",
      questionId: result.id,
      ...(result.ticketId === undefined ? {} : { ticketId: result.ticketId }),
      questions: result.items.map((item) => item.question),
      answers: [...input.answers],
    };
    await admitNotice(tx, router, {
      data,
      content: formatQuestionAnsweredNotice(result),
      requestId: `eevee.question.answered:${result.id}`,
    });
    return result;
  }, context);
}

export async function withdrawRouterQuestion(
  host: QuestionMutationHost,
  questionId: QuestionId,
  context: Context = BACKGROUND_CONTEXT,
): Promise<RouterQuestion> {
  return host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    const doc = await requireQuestionDocInTx(tx, index, questionId);
    if (doc.status === "withdrawn") return cloneRouterQuestion(doc);
    if (doc.status === "answered") {
      throw new ProjectError("question_closed", `Question ${questionId} is already answered`);
    }
    doc.status = "withdrawn";
    delete doc.answers;
    doc.updatedAt = host.now?.() ?? Date.now();
    removePendingQuestionId(index, doc.id);
    const result = cloneRouterQuestion(doc);
    await appendEvents(tx, [questionResolvedEvent(result, "withdrawn")]);
    return result;
  }, context);
}
