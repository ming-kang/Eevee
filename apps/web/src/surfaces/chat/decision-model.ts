import { extractContentText, QuestionId, type RouterQuestion, TicketId } from "@eevee/protocol";
import type { ToolStep } from "./timeline.ts";

export type DecisionView = {
  kind: "ask_user" | "withdraw_question";
  questionId?: QuestionId;
  status: "pending" | "answered" | "withdrawn" | "unknown";
  items: RouterQuestion["items"];
  answers?: readonly string[];
  ticketId?: TicketId;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isToolFailed(step: ToolStep) {
  return step.status === "failed" || (step.exitCode !== undefined && step.exitCode !== 0);
}

function detailsStatus(step: ToolStep) {
  if (!isObject(step.details)) return undefined;
  const candidate = isObject(step.details.item) ? step.details.item.status : step.details.status;
  return candidate === "pending" || candidate === "answered" || candidate === "withdrawn"
    ? candidate
    : undefined;
}

function receiptQuestionStatus(step: ToolStep) {
  const word = /\b(?:pending|answered|withdrawn)\b/.exec(extractContentText(step.output))?.[0];
  return word === "pending" || word === "answered" || word === "withdrawn" ? word : undefined;
}

export function askQuestionId(step: ToolStep): QuestionId | undefined {
  if (step.name !== "ask_user" && step.name !== "withdraw_question") return undefined;
  if (isObject(step.details)) {
    const direct = step.details.questionId;
    if (QuestionId.is(direct)) return direct;
    if (isObject(step.details.item) && QuestionId.is(step.details.item.id))
      return step.details.item.id;
  }
  if (QuestionId.is(step.args?.questionId)) return step.args.questionId;
  const candidate = /\b(q-\d+)\b/.exec(extractContentText(step.output))?.[1];
  return QuestionId.is(candidate) ? candidate : undefined;
}

function questionItems(value: unknown): RouterQuestion["items"] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is RouterQuestion["items"][number] =>
      isObject(item) && typeof item.question === "string",
  );
}

function withdrawnProven(step: ToolStep, liveQuestion?: RouterQuestion) {
  if (liveQuestion?.status === "withdrawn") return true;
  if (isToolFailed(step) || step.resultId === undefined) return false;
  return detailsStatus(step) === "withdrawn" || receiptQuestionStatus(step) === "withdrawn";
}

export function decisionView(
  step: ToolStep,
  liveQuestion?: RouterQuestion,
  noticeAnswers?: readonly string[],
): DecisionView {
  const kind = step.name === "withdraw_question" ? "withdraw_question" : "ask_user";
  const detailsItem =
    isObject(step.details) && isObject(step.details.item) ? step.details.item : undefined;
  const snapshot =
    detailsItem && Array.isArray(detailsItem.items)
      ? (detailsItem as unknown as RouterQuestion)
      : isObject(step.details) && Array.isArray(step.details.items)
        ? (step.details as unknown as RouterQuestion)
        : undefined;
  const questionId = liveQuestion?.id ?? askQuestionId(step);
  const items = liveQuestion?.items ?? snapshot?.items ?? questionItems(step.args?.questions);
  const answers = liveQuestion?.answers ?? noticeAnswers ?? snapshot?.answers;
  const ticketId = liveQuestion?.ticketId ?? snapshot?.ticketId ?? step.args?.ticketId;

  let status: DecisionView["status"];
  if (kind === "withdraw_question") {
    status = withdrawnProven(step, liveQuestion)
      ? "withdrawn"
      : liveQuestion?.status === "pending"
        ? "pending"
        : "unknown";
  } else if (liveQuestion) {
    status = liveQuestion.status;
  } else if (isToolFailed(step)) {
    status = "unknown";
  } else {
    const raw = noticeAnswers
      ? "answered"
      : (snapshot?.status ?? detailsStatus(step) ?? receiptQuestionStatus(step));
    if (raw === "answered") {
      status = answers?.length || step.resultId !== undefined ? "answered" : "unknown";
    } else if (raw === "pending") {
      status = step.resultId !== undefined || snapshot ? "pending" : "unknown";
    } else {
      status = raw === "withdrawn" && step.resultId !== undefined ? "withdrawn" : "unknown";
    }
  }

  return {
    kind,
    questionId,
    status,
    items,
    ...(answers ? { answers } : {}),
    ...(TicketId.is(ticketId) ? { ticketId } : {}),
  };
}

export function isDecisionGroupStep(step: ToolStep): boolean {
  if (isToolFailed(step)) return false;
  if (step.name === "ask_user") {
    return step.status === "done" && step.resultId !== undefined;
  }
  if (step.name === "withdraw_question") return decisionView(step).status === "withdrawn";
  return false;
}
