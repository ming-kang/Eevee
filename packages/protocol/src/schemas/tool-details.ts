import {
  arr,
  bool,
  int,
  lit,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  union,
} from "@earendil-works/pi-schema";
import { TaskShellSchema } from "./common.ts";
import { parseOptionalWithSchema } from "./conversation-docs.ts";
import { InboxItemSchema } from "./inbox.ts";

export const GrepMatchDetailSchema = obj({
  file: str(),
  line: int({ minimum: 1 }),
  text: str(),
  context: opt(bool()),
});
export type GrepMatchDetail = Static<typeof GrepMatchDetailSchema>;

export const GrepToolDetailsSchema = obj(
  {
    kind: lit("grep"),
    matches: arr(GrepMatchDetailSchema),
    truncated: opt(bool()),
    matchLimitReached: opt(int({ minimum: 1 })),
    linesTruncated: opt(bool()),
  },
  { open: true },
);
export type GrepToolDetails = Static<typeof GrepToolDetailsSchema>;

export const ShellToolDetailsSchema = obj(
  {
    kind: lit("shell"),
    shell: TaskShellSchema,
    command: str(),
    cwd: opt(str()),
    exitCode: opt(int()),
    timedOut: opt(bool()),
    aborted: opt(bool()),
    backgrounded: opt(bool()),
    taskId: opt(str()),
    spillPath: opt(str()),
    truncated: opt(bool()),
  },
  { open: true },
);
export type ShellToolDetails = Static<typeof ShellToolDetailsSchema>;

export const AskUserToolDetailsSchema = obj(
  {
    kind: lit("ask_user"),
    item: InboxItemSchema,
  },
  { open: true },
);
export type AskUserToolDetails = Static<typeof AskUserToolDetailsSchema>;

export const MemoryRowKindSchema = oneOf(["user", "assistant", "tool"]);
export type MemoryRowKind = Static<typeof MemoryRowKindSchema>;

export const MemorySearchOrderSchema = oneOf(["relevance", "recent"]);
export type MemorySearchOrder = Static<typeof MemorySearchOrderSchema>;

export const MemorySearchMatchOffsetSchema = obj({
  term: str(),
  entry: opt(int()),
  field: opt(oneOf(["path", "arguments", "output", "diagnostics"])),
  fieldOffset: opt(int({ minimum: 0 })),
  tool: opt(str()),
  call: opt(int({ minimum: 1 })),
  offset: int({ minimum: 0 }),
  length: int({ minimum: 1 }),
});
export type MemorySearchMatchOffset = Static<typeof MemorySearchMatchOffsetSchema>;

export const MemoryCallFieldSchema = oneOf(["arguments", "output", "diagnostics"]);
export type MemoryCallField = Static<typeof MemoryCallFieldSchema>;

export const MemoryCallStatusSchema = oneOf(["done", "failed", "unknown"]);
export type MemoryCallStatus = Static<typeof MemoryCallStatusSchema>;

export const MemoryCallSummarySchema = obj({
  call: int({ minimum: 1 }),
  tool: str(),
  arguments: str(),
  argumentsChars: opt(int({ minimum: 0 })),
  status: opt(MemoryCallStatusSchema),
  exitCode: opt(int()),
  outputChars: int({ minimum: 0 }),
  diagnosticsChars: opt(int({ minimum: 0 })),
});
export type MemoryCallSummary = Static<typeof MemoryCallSummarySchema>;

export const MemoryRowDetailSchema = obj(
  {
    start: int({ minimum: 0 }),
    size: int({ minimum: 1 }),
    span: str(),
    kind: opt(MemoryRowKindSchema),
    at: opt(num()),
    pending: opt(bool()),
    text: str(),
  },
  { open: true },
);
export type MemoryRowDetail = Static<typeof MemoryRowDetailSchema>;

export const MemoryZoomToolDetailsSchema = union([
  obj(
    {
      kind: lit("memory_zoom"),
      mode: lit("leaf"),
      span: str(),
      start: int({ minimum: 0 }),
      size: lit(1),
      leafKind: MemoryRowKindSchema,
      at: num(),
      text: str(),
      offset: opt(int({ minimum: 0 })),
      length: opt(int({ minimum: 0 })),
      total: opt(int({ minimum: 0 })),
      nextOffset: opt(int({ minimum: 1 })),
      call: opt(int({ minimum: 1 })),
      field: opt(MemoryCallFieldSchema),
      calls: opt(arr(MemoryCallSummarySchema)),
      before: opt(arr(MemoryRowDetailSchema)),
      after: opt(arr(MemoryRowDetailSchema)),
    },
    { open: true },
  ),
  obj(
    {
      kind: lit("memory_zoom"),
      mode: lit("branch"),
      span: str(),
      start: int({ minimum: 0 }),
      size: int({ minimum: 2 }),
      depth: opt(int({ minimum: 2 })),
      rows: arr(MemoryRowDetailSchema),
    },
    { open: true },
  ),
]);
export type MemoryZoomToolDetails = Static<typeof MemoryZoomToolDetailsSchema>;

export const MemorySearchHitDetailSchema = obj(
  {
    start: int({ minimum: 0 }),
    size: lit(1),
    span: str(),
    kind: MemoryRowKindSchema,
    at: num(),
    text: str(),
    matches: opt(arr(MemorySearchMatchOffsetSchema)),
  },
  { open: true },
);
export type MemorySearchHitDetail = Static<typeof MemorySearchHitDetailSchema>;

export const MemorySearchToolDetailsSchema = obj(
  {
    kind: lit("memory_search"),
    query: str(),
    order: opt(MemorySearchOrderSchema),
    hits: arr(MemorySearchHitDetailSchema),
    more: opt(lit(true)),
    snapshot: opt(int({ minimum: 0 })),
    nextOffset: opt(int({ minimum: 1 })),
    nextBefore: opt(int({ minimum: 1 })),
  },
  { open: true },
);
export type MemorySearchToolDetails = Static<typeof MemorySearchToolDetailsSchema>;

export function parseGrepToolDetails(raw: unknown): GrepToolDetails | undefined {
  return parseOptionalWithSchema(GrepToolDetailsSchema, raw);
}

export function parseShellToolDetails(raw: unknown): ShellToolDetails | undefined {
  return parseOptionalWithSchema(ShellToolDetailsSchema, raw);
}

export function parseAskUserToolDetails(raw: unknown): AskUserToolDetails | undefined {
  return parseOptionalWithSchema(AskUserToolDetailsSchema, raw);
}

export function parseMemoryZoomToolDetails(raw: unknown): MemoryZoomToolDetails | undefined {
  return parseOptionalWithSchema(MemoryZoomToolDetailsSchema, raw);
}

export function parseMemorySearchToolDetails(raw: unknown): MemorySearchToolDetails | undefined {
  return parseOptionalWithSchema(MemorySearchToolDetailsSchema, raw);
}
