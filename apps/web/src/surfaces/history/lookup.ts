import {
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  type ExtractedToolCall,
  extractContentToolCalls,
  isFramingEntry,
  type ListEntriesResponse,
  ROUTER_MESSAGE_ENTRY_KIND,
  TASK_NOTIFICATION_ENTRY_KIND,
} from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";

type Read = (options: ListEntriesOptions) => Promise<ListEntriesResponse>;
export type Target = { conversationId: number; entryId: number };
export type Origin = { entryId: number; modelIndex: number };
type ToolResult = Origin & { message: EntryModelMessagePayload; diagnostics?: unknown };
export type ToolRecord = Target &
  Origin & {
    tool: ExtractedToolCall;
    rawCall: unknown;
    error?: string;
    result?: ToolResult;
    next?: string;
  };

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export async function readEntry(
  read: Read,
  { conversationId, entryId }: Target,
  signal: AbortSignal,
) {
  const page = await read({
    minEntryId: entryId,
    maxEntryId: entryId,
    limit: 1,
    order: "ascending",
    signal,
  });
  signal.throwIfAborted();
  return page.entries.find(
    (entry) => entry.conversationId === conversationId && entry.id === entryId,
  );
}

function endsCall(entry: EntryRecordPayload) {
  if (
    isFramingEntry(entry) ||
    entry.kind === TASK_NOTIFICATION_ENTRY_KIND ||
    entry.kind === ROUTER_MESSAGE_ENTRY_KIND ||
    entry.kind === "eevee.notice"
  )
    return false;
  return entry.model?.some((message) => message.role === "user" || message.role === "assistant");
}

function findResult(
  entry: EntryRecordPayload,
  tool: ExtractedToolCall,
  from = 0,
): ToolResult | undefined {
  for (const [modelIndex, message] of (entry.model ?? []).entries()) {
    if (
      modelIndex < from ||
      message.role !== "toolResult" ||
      message.toolCallId !== tool.id ||
      (message.toolName && message.toolName !== tool.name)
    )
      continue;
    return { entryId: entry.id, modelIndex, message, diagnostics: fields(entry.data).diagnostics };
  }
}

function findCall(entry: EntryRecordPayload, callId: string): ToolRecord | undefined {
  for (const [modelIndex, message] of (entry.model ?? []).entries()) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const tool = extractContentToolCalls(message.content).find((call) => call.id === callId);
    if (!tool) continue;
    const rawCall: unknown = message.content.find(
      (block) => block?.type === "toolCall" && block.id === tool.id && block.name === tool.name,
    );
    return {
      conversationId: entry.conversationId,
      entryId: entry.id,
      modelIndex,
      tool,
      rawCall,
      error: tool.argumentsError || message.errorMessage,
      result: findResult(entry, tool, modelIndex + 1),
    };
  }
}

export async function readTool(
  read: Read,
  target: Target,
  callId: string,
  signal: AbortSignal,
  previous?: ToolRecord,
): Promise<ToolRecord | undefined> {
  signal.throwIfAborted();
  let call = previous;
  if (!call) {
    const entry = await readEntry(read, target, signal);
    call = entry && findCall(entry, callId);
  }
  if (
    !call ||
    call.entryId !== target.entryId ||
    call.conversationId !== target.conversationId ||
    call.tool.id !== callId
  )
    return;
  if (call.result) return call;
  let cursor = call.next;
  for (const limit of cursor ? [8] : [1, 8]) {
    const page = await read({
      minEntryId: target.entryId + 1,
      limit,
      order: "ascending",
      cursor,
      signal,
    });
    signal.throwIfAborted();
    for (const entry of page.entries) {
      if (entry.id <= target.entryId || entry.conversationId !== target.conversationId) continue;
      const result = findResult(entry, call.tool);
      if (result || endsCall(entry)) return { ...call, result, next: undefined };
    }
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return { ...call, next: cursor };
}

const partialCodes = new Set([
  "truncated",
  "nested_output_truncated",
  "entry_limit",
  "result_limit",
  "listing_truncated",
  "lines_truncated",
  "match_limit",
]);

export function resultInfo(result?: ToolResult) {
  const details = fields(result?.message.details);
  const diagnostics = Array.isArray(result?.diagnostics) ? result.diagnostics : [];
  const path = typeof details.fullOutputPath === "string" ? details.fullOutputPath : undefined;
  const partial =
    !!path ||
    details.truncated === true ||
    fields(details.truncation).truncated === true ||
    details.linesTruncated === true ||
    typeof details.matchLimitReached === "number" ||
    diagnostics.some((item) => partialCodes.has(item?.code));
  return {
    path,
    partial,
    exitCode: typeof details.exitCode === "number" ? details.exitCode : undefined,
  };
}

export function textParts(text: string, limit = 16000) {
  const parts: string[] = [];
  const size = Math.max(1, Math.floor(limit));
  for (let start = 0; start < text.length; ) {
    let end = start + size;
    if (end < text.length) {
      const line = text.lastIndexOf("\n", end - 1);
      if (line >= start + size / 2) end = line + 1;
      else if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end++;
    }
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}
