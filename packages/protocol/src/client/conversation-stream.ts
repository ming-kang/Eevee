import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import {
  parseWithSchema,
  type ScanOrder,
  type StreamEndEvent,
  StreamEndEventSchema,
  type StreamResetEvent,
  StreamResetEventSchema,
} from "../schemas/common.ts";
import {
  ConversationFailedEventSchema,
  ConversationSnapshotEventSchema,
  type ConversationViewPayload,
  type ListEntriesResponse,
  ListEntriesResponseSchema,
} from "../schemas/conversation.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

function parsePatchEnvelope(value: unknown): {
  readonly ops: readonly Op[];
  readonly retired: boolean;
} {
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "ops" in value &&
    Array.isArray(value.ops) &&
    "retired" in value &&
    typeof value.retired === "boolean"
  ) {
    return { ops: value.ops as readonly Op[], retired: value.retired };
  }
  throw new Error("Malformed conversation patch frame");
}

export type ConversationStreamEvent =
  | {
      readonly type: "snapshot";
      readonly view: ConversationViewPayload;
    }
  | {
      readonly type: "patch";
      readonly ops: readonly Op[];
      readonly retired: boolean;
      readonly view: ConversationViewPayload;
    }
  | { readonly type: "failed"; readonly message: string }
  | ({ readonly type: "reset" } & StreamResetEvent)
  | {
      readonly type: "end";
      readonly reason: StreamEndEvent["reason"];
      readonly message?: string;
    };

export type StreamConversationOptions = {
  readonly from?: number;
  readonly min?: number;
  readonly max?: number;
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
  let view: ConversationViewPayload | undefined;
  return transport.stream<ConversationStreamEvent>(
    `${streamPath}${query}`,
    { signal: opts?.signal, isTerminal: (event) => event.type === "end" || event.type === "reset" },
    (event, data) => {
      switch (event) {
        case "snapshot":
          ({ view } = parseWithSchema(
            ConversationSnapshotEventSchema,
            data,
            "conversation snapshot",
          ));
          return { type: "snapshot", view };
        case "patch": {
          if (view === undefined) {
            throw new Error("Received conversation patch before initial snapshot");
          }
          const { ops, retired } = parsePatchEnvelope(data);
          view = applyImmutable(view, ops);
          return { type: "patch", ops, retired, view };
        }
        case "failed":
          return {
            type: "failed",
            ...parseWithSchema(ConversationFailedEventSchema, data, "conversation failure"),
          };
        case "reset":
          return {
            type: "reset",
            ...parseWithSchema(StreamResetEventSchema, data, "conversation reset"),
          };
        case "end":
          return {
            type: "end",
            ...parseWithSchema(StreamEndEventSchema, data, "conversation end"),
          };
        default:
          return undefined;
      }
    },
  );
}
