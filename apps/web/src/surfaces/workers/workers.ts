import type {
  CloseWorkerResponse,
  ProjectId,
  RunFailureSummary,
  Ticket,
  TicketId,
  TicketWorker,
  WorkerId,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import type { Locale } from "../../i18n.ts";
import type { WorkerStatus } from "../../ui/status.tsx";
import { labels } from "./labels.ts";

function isClosed(worker: TicketWorker) {
  return worker.closedAt !== undefined || worker.activity === "closed";
}

export function sortTicketWorkers(workers: readonly TicketWorker[]) {
  return workers.toSorted((a, b) => (b.lastMessage?.order ?? 0) - (a.lastMessage?.order ?? 0));
}

export function workerStatusKey(worker: TicketWorker): WorkerStatus {
  if (isClosed(worker)) return "closed";
  if (worker.failure && worker.activity === "idle") return "failed";
  return worker.activity;
}

export function workerIdentity({ title, id, profile }: TicketWorker) {
  return [title, id, profile].filter(Boolean).join(" · ");
}

export function failureDescription({ reason, detail }: RunFailureSummary, locale: Locale) {
  const { reasons } = labels[locale];
  const summary = Object.hasOwn(reasons, reason) ? reasons[reason as keyof typeof reasons] : reason;
  const cause = detail?.trim();
  return cause && cause !== reason && cause !== summary
    ? [summary, cause].join(locale === "zh-CN" ? "：" : ": ")
    : summary;
}

export function canCloseWorker(ticket: Ticket, worker: TicketWorker) {
  return ticket.closedAt === undefined && !isClosed(worker);
}

export type WorkerTarget = Readonly<{
  projectId: ProjectId;
  ticketId: TicketId;
  workerId: WorkerId;
}>;
type Preview = WorkerTarget & Pick<TicketWorker, "title" | "activity">;
export type BlockedClose = Preview &
  Omit<Extract<CloseWorkerResponse, { closed: false }>, "ticket">;

export async function prepareClose(
  getTicket: EeveeClient["getTicket"],
  target: WorkerTarget,
  signal: AbortSignal,
): Promise<Preview | undefined> {
  const { projectId, ticketId, workerId } = target;
  const { ticket } = await getTicket(projectId, ticketId, signal);
  if (signal.aborted || ticket.id !== ticketId) return;
  const worker = ticket.workers.find((item) => item.id === workerId);
  if (!worker || !canCloseWorker(ticket, worker)) return;
  return { projectId, ticketId, workerId, title: worker.title, activity: worker.activity };
}

export async function confirmClose(
  closeWorker: EeveeClient["closeWorker"],
  preview: Preview | BlockedClose,
  signal: AbortSignal,
): Promise<BlockedClose | { closed: true } | undefined> {
  if (signal.aborted) return;
  const { projectId, ticketId, workerId } = preview;
  const stop = "reason" in preview && preview.reason === "background_tasks_active";
  const result = await closeWorker(
    projectId,
    ticketId,
    workerId,
    stop ? { signal, stopTasks: true } : { signal },
  );
  if (signal.aborted) return;
  if (result.closed) return { closed: true };
  return { ...preview, closed: false, reason: result.reason, tasks: result.tasks };
}
