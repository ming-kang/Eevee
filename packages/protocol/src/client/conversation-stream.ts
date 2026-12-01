import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import { type ScanOrder, type StreamEndEvent, StreamEndEventSchema } from "../schemas/common.ts";
import {
  ConversationFailedEventSchema,
  ConversationPatchEventSchema,
  ConversationSnapshotEventSchema,
  type ConversationViewPayload,
  type ListEntriesResponse,
  ListEntriesResponseSchema,
} from "../schemas/conversation.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

export type ConversationStreamEvent =
  | {
      readonly type: "snapshot";
      readonly view: ConversationViewPayload;
      readonly eventId?: string;
    }
  | {
      readonly type: "patch";
      readonly ops: readonly Op[];
      readonly retired: boolean;
      readonly view: ConversationViewPayload;
      readonly eventId?: string;
    }
  | { readonly type: "failed"; readonly message: string }
  | {
      readonly type: "end";
      readonly reason: StreamEndEvent["reason"];
      readonly message?: string;
    };

export type StreamConversationOptions = {
  readonly from?: number;
  readonly min?: number;
  readonly max?: number;
  readonly lastEventId?: string | number;
  readonly signal?: AbortSignal;
};

export type ListEntriesOptions = {
  readonly order?: ScanOrder;
  readonly limit?: number;
  readonly minEntryId?: number;
  readonly maxEntryId?: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
};

export function listConversationEntries(
  transport: HttpTransport,
  entriesPath: string,
  opts?: ListEntriesOptions,
): Promise<ListEntriesResponse> {
  const query = buildQuery({
    order: opts?.order,
    limit: opts?.limit,
    minEntryId: opts?.minEntryId,
    maxEntryId: opts?.maxEntryId,
    cursor: opts?.cursor,
  });
  return transport.get(`${entriesPath}${query}`, ListEntriesResponseSchema, opts?.signal);
}

export function streamConversationView(
  transport: HttpTransport,
  streamPath: string,
  opts?: StreamConversationOptions,
): AsyncGenerator<ConversationStreamEvent> {
  const query = buildQuery({ from: opts?.from, min: opts?.min, max: opts?.max });
  const path = `${streamPath}${query}`;
  const headers =
    opts?.lastEventId === undefined ? undefined : { "Last-Event-ID": String(opts.lastEventId) };

  let currentView: ConversationViewPayload | undefined;
  return transport.streamDecodedSse<ConversationStreamEvent>(
    path,
    {
      signal: opts?.signal,
      headers,
      isTerminal: (event) => event.type === "end",
    },
    (sse) => {
      if (sse.event === "snapshot") {
        const parsed = transport.decodeSseEvent(
          sse,
          ConversationSnapshotEventSchema,
          "conversation snapshot SSE payload",
        );
        currentView = parsed.view;
        return {
          type: "snapshot",
          view: currentView,
          ...(sse.id === undefined ? {} : { eventId: sse.id }),
        };
      }
      if (sse.event === "patch") {
        if (currentView === undefined) {
          throw new Error("Received conversation patch before initial snapshot");
        }
        const parsed = transport.decodeSseEvent(
          sse,
          ConversationPatchEventSchema,
          "conversation patch SSE payload",
        );
        currentView = applyImmutable(currentView, parsed.ops);
        return {
          type: "patch",
          ops: parsed.ops,
          retired: parsed.retired,
          view: currentView,
          ...(sse.id === undefined ? {} : { eventId: sse.id }),
        };
      }
      if (sse.event === "failed") {
        const parsed = transport.decodeSseEvent(
          sse,
          ConversationFailedEventSchema,
          "conversation failed SSE payload",
        );
        return { type: "failed", message: parsed.message };
      }
      if (sse.event === "end") {
        const parsed = transport.decodeSseEvent(
          sse,
          StreamEndEventSchema,
          "conversation end SSE payload",
        );
        return {
          type: "end",
          reason: parsed.reason,
          ...(parsed.message === undefined ? {} : { message: parsed.message }),
        };
      }
      return undefined;
    },
  );
}
