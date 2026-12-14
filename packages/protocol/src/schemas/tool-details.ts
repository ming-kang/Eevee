import { arr, bool, int, lit, obj, opt, type Static, str } from "@earendil-works/pi-schema";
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

export function parseGrepToolDetails(raw: unknown): GrepToolDetails | undefined {
  return parseOptionalWithSchema(GrepToolDetailsSchema, raw);
}

export function parseShellToolDetails(raw: unknown): ShellToolDetails | undefined {
  return parseOptionalWithSchema(ShellToolDetailsSchema, raw);
}

export function parseAskUserToolDetails(raw: unknown): AskUserToolDetails | undefined {
  return parseOptionalWithSchema(AskUserToolDetailsSchema, raw);
}
