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
import { buildQuery, type HttpTransport } from "./transport.ts";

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

function parsePatch(value: unknown): ConversationPatchEvent {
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
  return parseWithSchema(ConversationPatchEventSchema, value, "conversation patch");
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
    { signal: opts?.signal, isTerminal: (event) => event.type === "end" },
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
          const { ops, retired } = parsePatch(data);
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
