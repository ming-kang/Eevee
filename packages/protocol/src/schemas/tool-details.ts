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
import { TaskShellSchema, TicketIdSchema } from "./common.ts";
import { parseOptionalWithSchema } from "./conversation-docs.ts";
import { InboxItemSchema } from "./inbox.ts";
import { TicketRecordSchema, TicketViewSchema } from "./ticket.ts";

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

export const TicketLogEntryDetailSchema = obj({
  entryId: int({ minimum: 1 }),
  kind: str(),
  role: str(),
  text: str(),
});
export type TicketLogEntryDetail = Static<typeof TicketLogEntryDetailSchema>;

export const TicketLogTaskDetailSchema = obj({
  id: str(),
  command: str(),
  status: str(),
  exitCode: opt(int()),
  error: opt(str()),
});
export type TicketLogTaskDetail = Static<typeof TicketLogTaskDetailSchema>;

export const TicketToolActionSchema = oneOf([
  "create",
  "edit",
  "read",
  "list",
  "start",
  "send",
  "pause",
  "retry",
  "accept",
  "cancel",
  "delete",
  "logs",
  "todos",
]);
export type TicketToolAction = Static<typeof TicketToolActionSchema>;

export const TicketToolDetailsSchema = obj(
  {
    kind: lit("ticket"),
    action: TicketToolActionSchema,
    ticket: opt(TicketRecordSchema),
    view: opt(TicketViewSchema),
    tickets: opt(arr(TicketViewSchema)),
    deletedTicketId: opt(TicketIdSchema),
    scope: opt(oneOf(["transcript", "task_output"])),
    ticketId: opt(TicketIdSchema),
    taskId: opt(str()),
    command: opt(str()),
    status: opt(str()),
    output: opt(str()),
    fromByte: opt(num()),
    endByte: opt(num()),
    totalBytes: opt(num()),
    truncated: opt(bool()),
    matchedLines: opt(num()),
    totalMatchedLines: opt(num()),
    scanTruncated: opt(bool()),
    entries: opt(arr(TicketLogEntryDetailSchema)),
    tasks: opt(arr(TicketLogTaskDetailSchema)),
  },
  { open: true },
);
export type TicketToolDetails = Static<typeof TicketToolDetailsSchema>;

export const MemoryRowKindSchema = oneOf(["user", "assistant", "tool"]);
export type MemoryRowKind = Static<typeof MemoryRowKindSchema>;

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
      rows: arr(MemoryRowDetailSchema),
    },
    { open: true },
  ),
]);
export type MemoryZoomToolDetails = Static<typeof MemoryZoomToolDetailsSchema>;

export const MemorySearchToolDetailsSchema = obj(
  {
    kind: lit("memory_search"),
    query: str(),
    hits: arr(MemoryRowDetailSchema),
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

export function parseTicketToolDetails(raw: unknown): TicketToolDetails | undefined {
  return parseOptionalWithSchema(TicketToolDetailsSchema, raw);
}

export function parseMemoryZoomToolDetails(raw: unknown): MemoryZoomToolDetails | undefined {
  return parseOptionalWithSchema(MemoryZoomToolDetailsSchema, raw);
}

export function parseMemorySearchToolDetails(raw: unknown): MemorySearchToolDetails | undefined {
  return parseOptionalWithSchema(MemorySearchToolDetailsSchema, raw);
}
