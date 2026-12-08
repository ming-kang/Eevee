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

export const MemorySearchToolDetailsSchema = obj(
  {
    kind: lit("memory_search"),
    query: str(),
    hits: arr(MemoryRowDetailSchema),
    more: opt(lit(true)),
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
