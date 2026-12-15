import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  type ConversationId,
  type DocumentReader,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import type { AnswerInboxRequest } from "@eevee/protocol";
import {
  cloneInboxItemDoc,
  cloneQuestionItem,
  type InboxId,
  type InboxItem,
  InboxItemDoc,
  type InboxPayload,
  ProjectIndexDoc,
  type QuestionItem,
  readInboxItem,
  TicketsDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { appendEvents, type EventDraft } from "./events.ts";
import { admitNotice, type TicketNoticeScope } from "./notice.ts";
import { ticketResultInTx } from "./ticket-results.ts";

export type InboxMutationHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
  conversation(id: ConversationId, context: Context): Promise<ConversationHandle | undefined>;
  now?(): number;
};

export type CreateInboxItemInput =
  | {
      readonly kind: "question";
      readonly ticketId?: string;
      readonly items: readonly QuestionItem[];
    }
  | {
      readonly kind: "review";
      readonly ticketId?: string;
      readonly reportRun?: number;
      readonly summary: string;
    }
  | {
      readonly kind: "failure";
      readonly ticketId?: string;
      readonly message: string;
      readonly detail?: string;
    };

function aboutTicket({ ticketId, payload }: InboxItem): string {
  if (!ticketId) return "";
  const run = payload.kind === "review" ? payload.reportRun : undefined;
  return ` about Ticket ${ticketId}${run === undefined ? "" : ` (run ${run})`}`;
}

const INBOX_KIND_LABELS = {
  question: "question",
  review: "review request",
  failure: "failure report",
} as const satisfies Record<InboxItem["kind"], string>;

export function formatInboxAnsweredNotice(item: InboxItem): string {
  const about = aboutTicket(item);
  if (item.payload.kind === "question") {
    const { items } = item.payload;
    const answers = item.payload.answers ?? [];
    const lines = [
      `The user answered your ${items.length === 1 ? "question" : "questions"}${about}:`,
    ];
    items.forEach((question, index) => {
      lines.push(`${index + 1}. ${question.question}\n   Answer: ${answers[index] ?? ""}`);
    });
    return lines.join("\n");
  }
  if (item.payload.kind === "review") {
    return [
      `The user replied to your review request${about}:`,
      `Summary: ${item.payload.summary}`,
      `Response: ${item.payload.response ?? ""}`,
    ].join("\n");
  }
  return [
    `The user replied to your failure report${about}:`,
    `Failure: ${item.payload.message}`,
    `Response: ${item.payload.response ?? ""}`,
  ].join("\n");
}

export function formatInboxDismissedNotice(item: InboxItem): string {
  const { payload } = item;
  const label =
    payload.kind === "question" && payload.items.length !== 1
      ? "questions"
      : INBOX_KIND_LABELS[item.kind];
  const lines = [`The user dismissed your ${label}${aboutTicket(item)} without answering:`];
  if (payload.kind === "question")
    payload.items.forEach((question, index) => {
      lines.push(`${index + 1}. ${question.question}`);
    });
  else lines.push(`${payload.kind === "review" ? "Summary" : "Failure"}: ${inboxSubject(payload)}`);
  return lines.join("\n");
}

export function formatInboxCreated(item: InboxItem): string {
  return `Your ${INBOX_KIND_LABELS[item.kind]}${aboutTicket(item)} is visible to the user. Do not repeat it or announce its delivery. The response will arrive automatically.`;
}

function inboxSubject(payload: Exclude<InboxPayload, { kind: "question" }>): string {
  return payload.kind === "review" ? payload.summary : payload.message;
}

function inboxNoticeContext(payload: InboxPayload) {
  if (payload.kind === "question")
    return { questions: payload.items.map((question) => question.question) };
  return { subject: inboxSubject(payload) };
}

export async function createInboxItem(
  host: InboxMutationHost,
  input: CreateInboxItemInput,
  context: Context = BACKGROUND_CONTEXT,
): Promise<InboxItem> {
  const ticketId = input.ticketId?.trim();
  if (input.kind !== "review" && "reportRun" in input && input.reportRun !== undefined) {
    throw new ProjectError("invalid_message", "reportRun is only valid for review inbox items.");
  }
  const reportRun = input.kind === "review" ? input.reportRun : undefined;
  if (reportRun !== undefined && (!Number.isSafeInteger(reportRun) || reportRun < 1)) {
    throw new ProjectError("invalid_message", "reportRun must be a positive integer.");
  }
  if (reportRun !== undefined && !ticketId) {
    throw new ProjectError("invalid_message", "reportRun requires ticketId.");
  }

  let payload: InboxPayload;
  if (input.kind === "question") {
    if (input.items.length === 0) {
      throw new ProjectError("invalid_message", "Question inbox item requires at least one item.");
    }
    const items = input.items.map((item) => {
      const question = item.question.trim();
      if (question === "") {
        throw new ProjectError("invalid_message", "Question text must not be empty.");
      }
      const labels = new Set<string>();
      for (const option of item.options ?? []) {
        const label = (typeof option === "string" ? option : option.label).trim().toLowerCase();
        if (!label || label === "other" || labels.has(label)) {
          throw new ProjectError(
            "invalid_message",
            "Option labels must be non-empty, unique, and not use the reserved label 'Other'.",
          );
        }
        labels.add(label);
      }
      return { ...cloneQuestionItem(item), question };
    });
    payload = { kind: "question", items };
  } else if (input.kind === "review") {
    const summary = input.summary.trim();
    if (summary === "") {
      throw new ProjectError("invalid_message", "Review inbox item requires a non-empty summary.");
    }
    payload = {
      kind: "review",
      summary,
      ...(reportRun === undefined ? {} : { reportRun }),
    };
  } else {
    const message = input.message.trim();
    if (message === "") {
      throw new ProjectError("invalid_message", "Failure inbox item requires a non-empty message.");
    }
    payload = {
      kind: "failure",
      message,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
    };
  }

  return host.commit(async (tx) => {
    if (ticketId !== undefined) {
      const { tickets } = await tx.doc(TicketsDoc);
      const ticket = tickets.find((item) => item.id === ticketId);
      if (ticket === undefined)
        throw new ProjectError("ticket_not_found", `Unknown Ticket ${ticketId}.`);
      if (payload.kind === "review" && payload.reportRun !== undefined) {
        const result = await ticketResultInTx(tx, ticketId, payload.reportRun);
        if (result === undefined) {
          throw new ProjectError(
            "ticket_not_found",
            `Unknown run ${payload.reportRun} for Ticket ${ticketId}.`,
          );
        }
        if (result.outcome !== "review" && result.outcome !== "blocked") {
          throw new ProjectError(
            "invalid_message",
            `Run ${payload.reportRun} on Ticket ${ticketId} ended ${result.outcome}; only review or blocked reports can be reviewed.`,
          );
        }
        if (!result.text) {
          throw new ProjectError(
            "invalid_message",
            `The report for run ${payload.reportRun} on Ticket ${ticketId} is unavailable.`,
          );
        }
      }
    }
    return appendInboxItem(tx, payload, ticketId, host.now?.() ?? Date.now());
  }, context);
}

function removePendingInboxId(index: { pendingInboxIds?: InboxId[] }, inboxId: InboxId): void {
  const pending = index.pendingInboxIds;
  if (pending === undefined) return;
  const at = pending.indexOf(inboxId);
  if (at !== -1) pending.splice(at, 1);
}

function inboxResolvedEvent(
  item: InboxItem,
  how: "answered" | "dismissed" | "withdrawn",
  detached = false,
): EventDraft {
  return {
    type: "inbox.resolved",
    ...(detached || item.ticketId === undefined ? {} : { ticketId: item.ticketId }),
    data: { inboxId: item.id, how, item },
  };
}

export async function invalidateTicketInboxInTx(
  tx: Tx,
  ticketId: string,
  now: number,
  scope: TicketNoticeScope,
): Promise<void> {
  const index = await tx.doc(ProjectIndexDoc);
  const candidates = index.pendingInboxIds ?? index.inboxOrder;
  if (candidates.length === 0) {
    index.pendingInboxIds ??= [];
    return;
  }
  const items = await Promise.all(candidates.map((id) => tx.doc(InboxItemDoc, id, null)));
  const remaining: InboxId[] = [];
  const events: EventDraft[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === undefined || item.status !== "pending") continue;
    const run = item.payload.kind === "review" ? item.payload.reportRun : undefined;
    const inScope = typeof scope === "string" || run === scope.run;
    if (item.ticketId !== ticketId || !inScope) {
      remaining.push(item.id);
      continue;
    }
    item.status = "dismissed";
    item.updatedAt = now;
    events.push(inboxResolvedEvent(cloneInboxItemDoc(item), "withdrawn", scope === "deleted"));
  }
  index.pendingInboxIds = remaining;
  await appendEvents(tx, events);
}

export async function appendInboxItem(
  tx: Tx,
  payload: InboxPayload,
  ticketId: string | undefined,
  now: number,
): Promise<InboxItem> {
  const index = await tx.doc(ProjectIndexDoc);
  const id = `inb-${index.nextInboxSeq}`;
  index.nextInboxSeq += 1;
  index.inboxOrder.push(id);
  if (index.pendingInboxIds !== undefined) index.pendingInboxIds.push(id);
  const doc = await tx.doc(InboxItemDoc, id, null);
  doc.id = id;
  if (ticketId !== undefined) doc.ticketId = ticketId;
  doc.kind = payload.kind;
  doc.status = "pending";
  doc.payload = payload;
  doc.createdAt = now;
  doc.updatedAt = now;
  const item = cloneInboxItemDoc(doc);
  await appendEvents(tx, [
    {
      type: "inbox.created",
      ...(ticketId === undefined ? {} : { ticketId }),
      data: { inboxId: item.id, kind: item.kind, item },
    },
  ]);
  return item;
}

function validateAndApplyInboxAnswer(
  inboxId: InboxId,
  payload: InboxPayload,
  input: AnswerInboxRequest,
): {
  readonly nextPayload: InboxPayload;
  readonly answers?: readonly string[];
  readonly response?: string;
} {
  if (payload.kind === "question") {
    if (!("answers" in input)) {
      throw new ProjectError(
        "invalid_answer",
        `Question inbox item ${inboxId} requires an answers array.`,
      );
    }
    if (input.answers.length !== payload.items.length) {
      throw new ProjectError(
        "invalid_answer",
        `Inbox item ${inboxId} expects ${payload.items.length} answer(s), received ${input.answers.length}.`,
      );
    }
    const answers = [...input.answers];
    return {
      nextPayload: {
        kind: "question",
        items: payload.items.map(cloneQuestionItem),
        answers,
      },
      answers,
    };
  }

  if (!("response" in input) || input.response.trim() === "") {
    throw new ProjectError(
      "invalid_answer",
      `Inbox item ${inboxId} (${payload.kind}) requires a non-empty response.`,
    );
  }
  const response = input.response;
  return { nextPayload: { ...payload, response }, response };
}

export async function answerInboxItem(
  host: InboxMutationHost,
  inboxId: InboxId,
  input: AnswerInboxRequest,
  context: Context = BACKGROUND_CONTEXT,
): Promise<InboxItem> {
  const existing = await readInboxItem(host, inboxId, context);
  if (existing === undefined) {
    throw new ProjectError("inbox_not_found", `Unknown inbox item ${inboxId}`);
  }
  if (existing.status !== "pending") {
    throw new ProjectError("inbox_closed", `Inbox item ${inboxId} is already ${existing.status}`);
  }
  validateAndApplyInboxAnswer(inboxId, existing.payload, input);

  const router = await host.conversation(ROOT_CONVERSATION_ID, context);
  if (router === undefined) throw new Error("Router conversation is unavailable");

  return host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    if (!index.inboxOrder.includes(inboxId)) {
      throw new ProjectError("inbox_not_found", `Unknown inbox item ${inboxId}`);
    }
    const doc = await tx.doc(InboxItemDoc, inboxId, null);
    if (doc.status !== "pending") {
      throw new ProjectError("inbox_closed", `Inbox item ${inboxId} is already ${doc.status}`);
    }
    const { nextPayload, answers, response } = validateAndApplyInboxAnswer(
      inboxId,
      doc.payload,
      input,
    );
    const now = host.now?.() ?? Date.now();
    doc.payload = nextPayload;
    doc.status = "answered";
    doc.updatedAt = now;
    removePendingInboxId(index, inboxId);
    const result = cloneInboxItemDoc(doc);
    await appendEvents(tx, [inboxResolvedEvent(result, "answered")]);

    await admitNotice(tx, router, {
      content: formatInboxAnsweredNotice(result),
      data: {
        type: "inbox_answered",
        inboxId: result.id,
        kind: result.kind,
        ...(result.ticketId === undefined ? {} : { ticketId: result.ticketId }),
        ...(answers === undefined ? {} : { answers: [...answers] }),
        ...(response === undefined ? {} : { response }),
        ...inboxNoticeContext(result.payload),
      },
      requestId: `eevee.inbox.answered:${result.id}`,
      onAbort: "keep",
    });
    return result;
  }, context);
}

export async function dismissInboxItem(
  host: InboxMutationHost,
  inboxId: InboxId,
  context: Context = BACKGROUND_CONTEXT,
): Promise<InboxItem> {
  const existing = await readInboxItem(host, inboxId, context);
  if (existing === undefined) {
    throw new ProjectError("inbox_not_found", `Unknown inbox item ${inboxId}`);
  }
  if (existing.status !== "pending") {
    throw new ProjectError("inbox_closed", `Inbox item ${inboxId} is already ${existing.status}`);
  }

  const router = await host.conversation(ROOT_CONVERSATION_ID, context);
  if (router === undefined) throw new Error("Router conversation is unavailable");

  return host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    if (!index.inboxOrder.includes(inboxId)) {
      throw new ProjectError("inbox_not_found", `Unknown inbox item ${inboxId}`);
    }
    const doc = await tx.doc(InboxItemDoc, inboxId, null);
    if (doc.status !== "pending") {
      throw new ProjectError("inbox_closed", `Inbox item ${inboxId} is already ${doc.status}`);
    }
    const now = host.now?.() ?? Date.now();
    doc.status = "dismissed";
    doc.updatedAt = now;
    removePendingInboxId(index, inboxId);
    const result = cloneInboxItemDoc(doc);
    await appendEvents(tx, [inboxResolvedEvent(result, "dismissed")]);

    await admitNotice(tx, router, {
      content: formatInboxDismissedNotice(result),
      data: {
        type: "inbox_dismissed",
        inboxId: result.id,
        kind: result.kind,
        ...(result.ticketId === undefined ? {} : { ticketId: result.ticketId }),
        ...inboxNoticeContext(result.payload),
      },
      requestId: `eevee.inbox.dismissed:${result.id}`,
      onAbort: "keep",
    });
    return result;
  }, context);
}
