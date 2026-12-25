import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { sanitizeOutput } from "@earendil-works/chord/output";
import {
  ConversationTranscript,
  type Cursor,
  type EntryId,
  type EntryLoader,
  type EntryRecord,
  ToolResultEntry,
} from "@earendil-works/pi-durable";
import type { ListEntriesOptions } from "./client/conversation-stream.ts";
import type {
  EntryModelMessagePayload,
  EntryRecordPayload,
  ListEntriesResponse,
} from "./schemas/conversation.ts";

export type { Context } from "@earendil-works/chord/context";
export type {
  ConversationTranscriptOptions,
  Cursor,
  EntryId,
  EntryLoader,
  EntryRecord,
  NestedToolSlot,
  ToolDiagnostic,
  ToolSlot,
  TranscriptItem,
  TranscriptView,
} from "@earendil-works/pi-durable";
export type {
  CodemodeNestedCall,
  CodemodeToolDetails,
} from "@earendil-works/pi-durable/codemode";
export {
  BACKGROUND_CONTEXT,
  ConversationTranscript,
  sanitizeOutput,
  ToolResultEntry,
  withAbortSignal,
};

type DurableTranscriptView = import("@earendil-works/pi-durable").ConversationView;

export function httpEntryLoader(
  list: (options: ListEntriesOptions) => Promise<ListEntriesResponse>,
): EntryLoader {
  return async (query, limit, context) => {
    const cursor = (query as { readonly cursor?: unknown }).cursor;
    const page = await list({
      order: query.order,
      limit,
      ...(query.minEntryId === undefined ? {} : { minEntryId: Number(query.minEntryId) }),
      ...(query.maxEntryId === undefined ? {} : { maxEntryId: Number(query.maxEntryId) }),
      ...(typeof cursor === "string" ? { cursor } : {}),
      ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
    });
    return {
      items: page.entries as unknown as EntryRecord[],
      ...(page.nextCursor === undefined ? {} : { next: {} as Cursor }),
    };
  };
}

export function asConversationView(
  view: import("./schemas/conversation.ts").ConversationViewPayload,
): DurableTranscriptView {
  return view as unknown as DurableTranscriptView;
}

export function syntheticWindowView(
  base: import("./schemas/conversation.ts").ConversationViewPayload,
  entries: readonly EntryRecordPayload[],
  before: number | undefined,
): DurableTranscriptView {
  return {
    conversation: base.conversation as unknown as DurableTranscriptView["conversation"],
    docs: base.docs,
    entries: entries as unknown as EntryRecord[],
    ...(before === undefined ? {} : { before: before as EntryId }),
  };
}

export function toolResultDiagnostics(
  entry: EntryRecordPayload,
): readonly import("@earendil-works/pi-durable").ToolDiagnostic[] {
  const candidate = entry as unknown as EntryRecord;
  if (!ToolResultEntry.is(candidate)) return [];
  const data = candidate.data as { diagnostics?: unknown } | undefined;
  return Array.isArray(data?.diagnostics)
    ? (data.diagnostics as import("@earendil-works/pi-durable").ToolDiagnostic[])
    : [];
}

export function toolResultOutputText(
  entry: EntryRecordPayload,
  message: EntryModelMessagePayload,
): string {
  const diagnostics = toolResultDiagnostics(entry);
  if (typeof message.content === "string") return cleanOutputText(message.content);
  const content = Array.isArray(message.content) ? message.content : [];
  const last = content.at(-1);
  const lastText =
    last && typeof last === "object" ? (last as { type?: unknown; text?: unknown }) : undefined;
  const body =
    diagnostics.length > 0 &&
    lastText?.type === "text" &&
    typeof lastText.text === "string" &&
    lastText.text.startsWith("<harness>\n")
      ? content.slice(0, -1)
      : content;
  const text = body
    .filter(
      (block): block is { type: "text"; text: string } =>
        block !== null &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("\n");
  return cleanOutputText(text);
}

export function cleanOutputText(text: string): string {
  return sanitizeOutput(text.replace(/\r\n?/g, "\n")).trimEnd();
}
