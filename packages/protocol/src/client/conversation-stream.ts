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
  type ConversationPatchEvent,
  ConversationPatchEventSchema,
  ConversationSnapshotEventSchema,
  type ConversationViewPayload,
  type ListEntriesResponse,
  ListEntriesResponseSchema,
} from "../schemas/conversation.ts";
import { buildQuery, type HttpTransport, parseJsonString } from "./transport.ts";

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isSafePath(value: unknown, nonEmpty: boolean): boolean {
  if (!Array.isArray(value)) return false;
  if (nonEmpty && value.length === 0) return false;
  for (let i = 0; i < value.length; i++) {
    const seg = value[i];
    if (typeof seg === "string") {
      if (seg === "__proto__" || seg === "constructor" || seg === "prototype") return false;
    } else if (!isNonNegInt(seg)) {
      return false;
    }
  }
  return true;
}

function isValidDeltaOp(op: unknown): op is Op {
  if (!Array.isArray(op) || op.length < 2) return false;
  switch (op[0]) {
    case "r":
      return op.length === 2;
    case "s":
      return op.length === 3 && isSafePath(op[1], true);
    case "d":
      return op.length === 2 && isSafePath(op[1], true);
    case "a":
      return op.length === 3 && isSafePath(op[1], true) && typeof op[2] === "string";
    case "t":
      return op.length === 3 && isSafePath(op[1], true) && isNonNegInt(op[2]);
    case "p":
      return (
        op.length === 5 &&
        isSafePath(op[1], false) &&
        isNonNegInt(op[2]) &&
        isNonNegInt(op[3]) &&
        Array.isArray(op[4])
      );
    case "m": {
      if (op.length !== 3 || !isSafePath(op[1], false) || !Array.isArray(op[2])) return false;
      const seen = new Set<number>();
      for (let i = 0; i < op[2].length; i++) {
        const idx = op[2][i];
        if (!isNonNegInt(idx) || seen.has(idx)) return false;
        seen.add(idx);
      }
      return true;
    }
    default:
      return false;
  }
}

function parsePatchPayload(raw: string): ConversationPatchEvent {
  const value = parseJsonString(raw, "conversation patch SSE payload");
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "ops" in value &&
    "retired" in value &&
    typeof value.retired === "boolean" &&
    Array.isArray(value.ops) &&
    value.ops.every(isValidDeltaOp)
  ) {
    return value as ConversationPatchEvent;
  }
  return parseWithSchema(ConversationPatchEventSchema, value, "conversation patch SSE payload");
}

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
        const parsed = parsePatchPayload(sse.data);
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
      if (sse.event === "reset") {
        return {
          type: "reset",
          ...transport.decodeSseEvent(
            sse,
            StreamResetEventSchema,
            "conversation reset SSE payload",
          ),
        };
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
