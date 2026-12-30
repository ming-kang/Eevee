import { TicketId, WorkerId } from "@eevee/protocol";
import type { NoticeRow, Step } from "./timeline.ts";
import { plainSummary, workerIds } from "./work-model.ts";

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

type Thread = { title?: string; latest?: Exchange; notice?: Exchange };

export function collaboration(steps: readonly Step[]) {
  const threads = new Map<string, Thread>();
  for (const step of steps) {
    const item = exchange(step);
    if (!item) continue;
    const key = `${item.ticketId}:${item.workerId}`;
    const thread = threads.get(key) ?? {};
    threads.set(key, thread);
    thread.title ||= item.title?.trim();
    if (item.from === "worker" && item.order === undefined) {
      thread.notice = item;
    } else if (!thread.latest || (item.order ?? 0) >= (thread.latest.order ?? 0)) {
      thread.latest = item;
    }
  }
  const items: Exchange[] = [];
  for (const { title, latest, notice } of threads.values()) {
    if (latest) items.push({ ...latest, title });
    // A queued report's arrival is an upper bound, not its send order.
    if (!notice || (notice.received ?? Infinity) <= (latest?.order ?? 0)) continue;
    const duplicate = latest?.from === "worker" && latest.text.trim() === notice.text.trim();
    if (duplicate && notice.status !== "failed" && notice.status !== "stopped") continue;
    items.push({ ...notice, title });
  }
  return items.map((item) => {
    const prefix = item.text.slice(0, 2048);
    const text = plainSummary(prefix, 128) || plainSummary(prefix.replace(/^\s*```.*$/gm, ""), 128);
    return { ...item, text };
  });
}
