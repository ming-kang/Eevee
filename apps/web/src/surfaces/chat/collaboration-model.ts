import { TicketId, WorkerId } from "@eevee/protocol";
import { type Locale, pickLabel } from "../../i18n.ts";
import type { NoticeRow, Step } from "./timeline.ts";
import { plainSummary, workerIds } from "./work-model.ts";

type Session = { projectId: string; conversationId: number };
type ReturnPoint = Session & { origin: string; expanded: string[] };

export function returnPoint(
  { projectId, conversationId }: Session,
  origin: string,
  keys: readonly string[],
): ReturnPoint {
  const limit = 64;
  const index = keys.findIndex((key) => origin.startsWith(`${key}/`));
  const start = Math.max(0, Math.min(keys.length - limit, index - limit / 2));
  return { projectId, conversationId, origin, expanded: keys.slice(start, start + limit) };
}

export function forSession({ projectId, conversationId }: Session, point?: ReturnPoint) {
  if (point?.projectId === projectId && point.conversationId === conversationId) return point;
}

type Exchange = {
  ticketId: TicketId;
  workerId: WorkerId;
  title?: string;
  from: "worker" | "router";
  text: string;
  status?: NoticeRow["status"];
  answerEntryId?: number;
  order?: number;
  received?: number;
};

function exchange(step: Step): Exchange | undefined {
  if (step.kind === "dispatch" && step.text.trim()) {
    return {
      ticketId: step.ticketId,
      workerId: step.workerId,
      from: "router",
      text: step.text,
      order: step.entryId,
    };
  }
  if (step.kind === "notice" && step.source === "worker") {
    const { ticketId, workerId, title, text, status, answerEntryId } = step;
    if (!ticketId || !workerId || (!text.trim() && !status)) return;
    const answer =
      status === "replied" &&
      answerEntryId &&
      Number.isSafeInteger(answerEntryId) &&
      answerEntryId > 0
        ? answerEntryId
        : undefined;
    return {
      ticketId,
      workerId,
      title,
      from: "worker",
      text,
      status,
      answerEntryId: answer,
      order: answer,
      received: step.entryId,
    };
  }
  if (step.kind !== "tool" || step.name !== "worker" || step.status !== "done") return;
  const { action, title, prompt, message } = step.args ?? {};
  if (action !== "start" && action !== "send") return;
  const { workerId, ticketId } = workerIds(step);
  if (!WorkerId.is(workerId) || !TicketId.is(ticketId)) return;
  const note = step.dispatchNote;
  if (note && (note.workerId !== workerId || note.ticketId !== ticketId)) return;
  const text = note?.text || (action === "start" ? prompt : message);
  if (typeof text !== "string" || !text.trim()) return;
  return {
    ticketId,
    workerId,
    title: typeof title === "string" ? title : undefined,
    from: "router",
    text,
    order: note?.entryId ?? step.entryId,
  };
}

export function hasCollaboration(steps: readonly Step[]) {
  return steps.some(exchange);
}

type Thread = {
  title?: string;
  latest?: Exchange;
  notice?: Exchange;
  failure?: Exchange;
  lastAnswer?: number;
};

function preview(text: string) {
  const prefix = text.slice(0, 2048);
  return plainSummary(prefix, 64) || plainSummary(prefix.replace(/^\s*```.*$/gm, ""), 64);
}

function summarize({ title, latest, notice, failure, lastAnswer }: Thread) {
  // A queued report's arrival is an upper bound, not its send order.
  const order = latest?.order ?? 0;
  const report = notice && (notice.received ?? Infinity) > order ? notice : undefined;
  const problem =
    failure && (failure.received ?? Infinity) > (lastAnswer ?? 0) ? failure : undefined;
  const primary = latest ?? problem ?? report;
  if (!primary) return [];
  const extra =
    report &&
    report !== primary &&
    (primary.from === "router" || primary.text.trim() !== report.text.trim());
  return [
    {
      ...primary,
      title,
      issue: problem?.status,
      text: preview(primary.text),
      report: extra ? preview(report.text) : undefined,
    },
  ];
}

export function exchangePreview(
  item: { from: "worker" | "router"; text: string; report?: string },
  locale: Locale,
): string {
  return [
    item.text &&
      (item.from === "router"
        ? pickLabel(locale, `发出：${item.text}`, `Sent: ${item.text}`)
        : item.text),
    item.report && pickLabel(locale, `收到：${item.report}`, `Received: ${item.report}`),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function collaboration(steps: readonly Step[]) {
  const threads = new Map<string, Thread>();
  for (const step of steps) {
    const item = exchange(step);
    if (!item) continue;
    const key = `${item.ticketId}:${item.workerId}`;
    const thread = threads.get(key) ?? {};
    threads.set(key, thread);
    thread.title ||= item.title?.trim();
    if (item.answerEntryId)
      thread.lastAnswer = Math.max(thread.lastAnswer ?? 0, item.answerEntryId);
    if (item.status === "failed" || item.status === "stopped") {
      thread.failure = item;
    } else if (item.from === "worker" && item.order === undefined) {
      thread.notice = item;
    } else if (!thread.latest || (item.order ?? 0) >= (thread.latest.order ?? 0)) {
      thread.latest = item;
    }
  }
  return Array.from(threads.values()).flatMap(summarize);
}
