import { parseEeveeRef } from "./eevee-links.ts";
import { TicketId, TodoId, WorkerId } from "./ids.ts";

export type QuoteContext = { before: string; after: string };

export type QuoteAnchor =
  | {
      kind: "file";
      path: string;
      workspace?: string;
      start?: number;
      end?: number;
      page?: number;
      revision?: "HEAD";
      diff?: true;
      context?: QuoteContext;
    }
  | { kind: "ticket"; ticketId: TicketId; title: string; specVersion: number; todoId?: TodoId }
  | { kind: "delivery"; ticketId: TicketId; revision: number; item?: number }
  | { kind: "report"; ticketId: TicketId; workerId: WorkerId }
  | { kind: "message"; ticketId?: TicketId; conversationId: number; key: string };

export type Annotation = {
  source?: QuoteAnchor;
  excerpt?: string;
  feedback?: string;
  replyTo?: string;
};

const positive = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function validContext(value: unknown): value is QuoteContext {
  if (!value || typeof value !== "object") return false;
  const { before, after } = value as Record<string, unknown>;
  return typeof before === "string" && typeof after === "string";
}

function validSource(value: unknown): value is QuoteAnchor {
  if (!value || typeof value !== "object") return false;
  const a = value as Record<string, unknown>;
  switch (a.kind) {
    case "ticket":
      return (
        TicketId.is(a.ticketId) &&
        typeof a.title === "string" &&
        positive(a.specVersion) &&
        (a.todoId === undefined || TodoId.is(a.todoId))
      );
    case "delivery":
      return (
        TicketId.is(a.ticketId) &&
        positive(a.revision) &&
        (a.item === undefined || positive(a.item))
      );
    case "report":
      return TicketId.is(a.ticketId) && WorkerId.is(a.workerId);
    case "message":
      return (
        (a.ticketId === undefined || TicketId.is(a.ticketId)) &&
        positive(a.conversationId) &&
        typeof a.key === "string"
      );
    case "file":
      return (
        typeof a.path === "string" &&
        (a.workspace === undefined || typeof a.workspace === "string") &&
        (a.start === undefined || positive(a.start)) &&
        (a.end === undefined || positive(a.end)) &&
        (a.page === undefined || positive(a.page)) &&
        (a.revision === undefined || a.revision === "HEAD") &&
        (a.diff === undefined || a.diff === true) &&
        (a.context === undefined || validContext(a.context))
      );
    default:
      return false;
  }
}

export function isAnnotation(value: unknown): value is Annotation {
  if (!value || typeof value !== "object") return false;
  const { source, excerpt, feedback, replyTo } = value as Record<string, unknown>;
  return (
    (excerpt === undefined
      ? source !== undefined
      : typeof excerpt === "string" && !!excerpt.trim()) &&
    (source === undefined || validSource(source)) &&
    (feedback === undefined || typeof feedback === "string") &&
    (replyTo === undefined || repliedEntry(replyTo) !== undefined)
  );
}

export function repliedEntry(replyTo: unknown): number | undefined {
  const ref = typeof replyTo === "string" ? parseEeveeRef(replyTo) : undefined;
  return ref?.kind === "message" ? ref.entryId : undefined;
}

export function annotationBlock(items: readonly Annotation[] | undefined) {
  return items?.length
    ? `<annotations>\n${items.map((item) => JSON.stringify(item)).join("\n")}\n</annotations>`
    : "";
}

export function splitAnnotations(text: string): { annotations: Annotation[]; body: string } {
  const block = /^<annotations>\r?\n([\s\S]*?)\r?\n<\/annotations>(?:\r?\n|$)/.exec(text);
  if (block?.[1]) {
    try {
      const items: unknown[] = block[1].split(/\r?\n/).map((line) => JSON.parse(line));
      if (items.every(isAnnotation))
        return { annotations: items, body: text.slice(block[0].length).trimStart() };
    } catch {}
  }
  return { annotations: [], body: text };
}
