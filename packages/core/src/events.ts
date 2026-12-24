import type { Context } from "@earendil-works/chord/context";
import {
  type DocumentReader,
  defineDoc,
  defineDocFamily,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  type TicketEvent,
  type TicketEventOf,
  type TicketEventsResponse,
  type TicketEventType,
  TicketId,
  type WorkerId,
} from "@eevee/protocol";
import { ProjectError } from "./errors.ts";

const EventSeqDoc = defineDoc<{ next: number }>({
  kind: "eevee.event-seq",
  version: 1,
  scope: "session",
  initial: () => ({ next: 1 }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

type TicketEventsState = { events: TicketEvent[]; trimmedBefore?: number };

export const TicketEventsDoc = defineDocFamily<TicketEventsState, null>({
  kind: "eevee.ticket-events",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ events: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

const MAX_TICKET_EVENTS = 1000;

const TRIM_FIRST: ReadonlySet<TicketEventType> = new Set([
  "progress.set",
  "task.started",
  "task.ended",
]);
const TRIM_LAST: ReadonlySet<TicketEventType> = new Set([
  "run.started",
  "run.ended",
  "ticket.status",
]);

export type EventDraft<Kind extends TicketEventType = TicketEventType> = {
  [T in Kind]: Pick<TicketEventOf<T>, "type" | "data"> & {
    readonly worker?: { readonly id: WorkerId };
  };
}[Kind];

function trimEvents(state: TicketEventsState): void {
  while (state.events.length > MAX_TICKET_EVENTS) {
    let index = state.events.findIndex((event) => TRIM_FIRST.has(event.type));
    if (index === -1) index = state.events.findIndex((event) => !TRIM_LAST.has(event.type));
    if (index === -1) index = 0;
    const [removed] = state.events.splice(index, 1);
    if (removed !== undefined) {
      state.trimmedBefore = Math.max(state.trimmedBefore ?? 0, removed.seq);
    }
  }
}

export async function appendEvents(
  tx: Tx,
  ticketId: TicketId,
  drafts: readonly EventDraft[],
  at = Date.now(),
): Promise<void> {
  if (drafts.length === 0) return;
  const seqDoc = await tx.doc(EventSeqDoc);
  const doc = await tx.doc(TicketEventsDoc, ticketId, null);
  for (const { type, data, worker } of drafts)
    doc.events.push({
      seq: seqDoc.next++,
      type,
      at,
      ...(worker && { workerId: worker.id }),
      data,
    } as TicketEvent);
  trimEvents(doc);
}

export async function readLatestSeq(reader: DocumentReader, context: Context): Promise<number> {
  return ((await reader.snapshot(EventSeqDoc, context))?.next ?? 1) - 1;
}

export async function readTicketEvents(
  reader: DocumentReader,
  ticketId: TicketId,
  options: { readonly before?: number; readonly limit?: number },
  context: Context,
): Promise<TicketEventsResponse> {
  const stream =
    TicketId.is(ticketId) && (await reader.snapshot(TicketEventsDoc, ticketId, context));
  if (!stream) throw new ProjectError("ticket_not_found", `Unknown Ticket ${ticketId}.`);
  const { before = Infinity } = options;
  const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
  const older = stream.events.filter((event) => event.seq < before);
  const page = older.slice(-limit);
  return {
    events: structuredClone(page),
    ...(stream.trimmedBefore === undefined ? {} : { trimmedBefore: stream.trimmedBefore }),
    more: older.length > page.length,
  };
}
