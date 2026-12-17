import type { Context } from "@earendil-works/chord/context";
import {
  type DocumentReader,
  defineDoc,
  defineDocFamily,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  clipText,
  type EeveeEvent,
  type EeveeEventOf,
  type EeveeEventType,
  EVENT_PAYLOAD_LIMIT_BYTES,
  EVENT_VERSIONS,
  type RunOutcome,
  type TicketEventsResponse,
} from "@eevee/protocol";
import type { StoredTicket, StoredWorker } from "./docs.ts";

export type EventsState = { events: EeveeEvent[]; trimmedBefore?: number };

export const EventSeqDoc = defineDoc<{ next: number; todayStreams?: string[] }>({
  kind: "eevee.event-seq",
  version: 1,
  scope: "session",
  initial: () => ({ next: 1 }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

export const EventsDoc = defineDocFamily<EventsState, null>({
  kind: "eevee.events",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ events: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

export type RouterOutboxEntry = {
  seq: number;
  ticketId: string;
  conversationId: number;
  run: number;
  at: number;
  outcome: RunOutcome;
};

export const RouterOutboxDoc = defineDoc<{ pending: RouterOutboxEntry[] }>({
  kind: "eevee.router-outbox",
  version: 1,
  scope: "session",
  initial: () => ({ pending: [] }),
  checkpointWhen: () => true,
});

export const TODAY_STREAM_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

const STREAM_LIMITS = { ticket: 1000, router: 500, today: 200, project: 500 } as const;

const TRIM_FIRST: ReadonlySet<EeveeEventType> = new Set([
  "progress.set",
  "task.started",
  "task.ended",
]);
const TRIM_LAST: ReadonlySet<EeveeEventType> = new Set([
  "run.started",
  "run.ended",
  "ticket.status",
]);
const STATE_CARRYING: ReadonlySet<EeveeEventType> = new Set([
  "ticket.status",
  "ticket.created",
  "ticket.edited",
  "question.created",
  "question.resolved",
  "today.changed",
  "router.notified",
]);

export type EventDraft = {
  [T in EeveeEventType]: {
    readonly type: T;
    readonly data: EeveeEventOf<T>["data"];
    readonly ticketId?: string;
    readonly run?: number;
    readonly conversationId?: number;
    readonly rev?: number;
    readonly at?: number;
  };
}[EeveeEventType];

export function eventStream(event: Pick<EeveeEvent, "type" | "ticketId" | "data">): string {
  if (event.ticketId !== undefined) return `ticket:${event.ticketId}`;
  if (event.type === "today.changed") {
    return `today:${(event.data as EeveeEventOf<"today.changed">["data"]).date}`;
  }
  if (event.type.startsWith("router.") || event.type.startsWith("task.")) return "router";
  return "project";
}

function streamLimit(stream: string): number {
  const kind = stream.split(":", 1)[0] as keyof typeof STREAM_LIMITS;
  return STREAM_LIMITS[kind] ?? STREAM_LIMITS.project;
}

function truncateData(data: Record<string, unknown>): {
  readonly data: Record<string, unknown>;
  readonly truncated: boolean;
} {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
  if (size(data) <= EVENT_PAYLOAD_LIMIT_BYTES) return { data, truncated: false };
  for (const limit of [512, 128, 32]) {
    const cut: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      cut[key] = typeof value === "string" ? clipText(value, limit) : value;
    }
    if (size(cut) <= EVENT_PAYLOAD_LIMIT_BYTES || limit === 32)
      return { data: cut, truncated: true };
  }
  return { data, truncated: true };
}

function trimStream(state: EventsState, limit: number): void {
  while (state.events.length > limit) {
    let index = state.events.findIndex((event) => TRIM_FIRST.has(event.type));
    if (index === -1) index = state.events.findIndex((event) => !TRIM_LAST.has(event.type));
    if (index === -1) index = 0;
    const [removed] = state.events.splice(index, 1);
    if (removed !== undefined) {
      state.trimmedBefore = Math.max(state.trimmedBefore ?? 0, removed.seq);
    }
  }
}

function dateValue(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

async function retireOldTodayStreams(
  tx: Tx,
  seq: { todayStreams?: string[] },
  date: string,
): Promise<void> {
  const dates = seq.todayStreams ?? [];
  if (!dates.includes(date)) dates.push(date);
  const newest = Math.max(...dates.map(dateValue));
  const kept: string[] = [];
  for (const item of dates) {
    if (newest - dateValue(item) >= TODAY_STREAM_DAYS * DAY_MS) {
      await tx.retireDoc(EventsDoc, `today:${item}`);
    } else {
      kept.push(item);
    }
  }
  seq.todayStreams = kept.sort();
}

export async function appendEvents(
  tx: Tx,
  drafts: readonly EventDraft[],
  now: number = Date.now(),
): Promise<EeveeEvent[]> {
  if (drafts.length === 0) return [];
  const seqDoc = await tx.doc(EventSeqDoc);
  const appended: EeveeEvent[] = [];
  for (const draft of drafts) {
    const seq = seqDoc.next;
    seqDoc.next += 1;
    const exempt = STATE_CARRYING.has(draft.type);
    const { data, truncated } = exempt
      ? { data: draft.data as Record<string, unknown>, truncated: false }
      : truncateData(draft.data as Record<string, unknown>);
    const event = {
      seq,
      v: EVENT_VERSIONS[draft.type],
      type: draft.type,
      at: draft.at ?? now,
      ...(draft.ticketId === undefined ? {} : { ticketId: draft.ticketId }),
      ...(draft.run === undefined ? {} : { run: draft.run }),
      ...(draft.conversationId !== undefined && { conversationId: draft.conversationId }),
      ...(draft.rev === undefined ? {} : { rev: draft.rev }),
      data: JSON.parse(JSON.stringify(data)),
      ...(truncated ? { truncated: true } : {}),
    } as EeveeEvent;
    const stream = eventStream(event);
    if (event.type === "today.changed") await retireOldTodayStreams(tx, seqDoc, event.data.date);
    const doc = await tx.doc(EventsDoc, stream, null);
    doc.events.push(event);
    trimStream(doc, streamLimit(stream));
    if (
      event.type === "run.ended" &&
      (event.data.outcome !== "stopped" || event.data.by === "user")
    ) {
      if (!event.ticketId || event.run === undefined || event.conversationId === undefined)
        throw new Error("A Worker result requires a Ticket and run.");
      (await tx.doc(RouterOutboxDoc)).pending.push({
        seq,
        ticketId: event.ticketId,
        conversationId: event.conversationId,
        run: event.run,
        at: event.at,
        outcome: event.data.outcome,
      });
    }
    appended.push(event);
  }
  return appended;
}

export type TicketEventDraft = {
  [T in EeveeEventType]: {
    readonly type: T;
    readonly data: EeveeEventOf<T>["data"];
    readonly worker?: StoredWorker;
  };
}[EeveeEventType];

export function ticketEvent(
  ticket: Readonly<StoredTicket>,
  draft: TicketEventDraft,
  options: { readonly revised?: boolean; readonly at?: number } = {},
): EventDraft {
  const { worker, ...event } = draft;
  return {
    ...event,
    ticketId: ticket.id,
    ...(worker && { run: worker.n, conversationId: worker.conversationId }),
    ...(options.revised === true ? { rev: ticket.revision, at: ticket.updatedAt } : {}),
    ...(options.at === undefined ? {} : { at: options.at }),
  } as EventDraft;
}

export async function retireTicketStreamInTx(tx: Tx, ticketId: string): Promise<void> {
  await tx.retireDoc(EventsDoc, `ticket:${ticketId}`);
}

export async function readLatestSeq(reader: DocumentReader, context: Context): Promise<number> {
  return ((await reader.snapshot(EventSeqDoc, context))?.next ?? 1) - 1;
}

export async function readTicketEvents(
  reader: DocumentReader,
  ticketId: string,
  options: { readonly before?: number; readonly limit?: number },
  context: Context,
): Promise<TicketEventsResponse> {
  const stream = await reader.snapshot(EventsDoc, `ticket:${ticketId.trim()}`, context);
  const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
  const all = stream?.events ?? [];
  const older =
    options.before === undefined ? all : all.filter((event) => event.seq < (options.before ?? 0));
  const page = older.slice(-limit);
  return {
    events: JSON.parse(JSON.stringify(page)) as EeveeEvent[],
    ...(stream?.trimmedBefore === undefined ? {} : { trimmedBefore: stream.trimmedBefore }),
    more: older.length > page.length,
  };
}
