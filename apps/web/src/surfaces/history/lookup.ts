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

function findCall(
  entry: EntryRecordPayload,
  callId: string,
  expectedName?: string,
): ToolRecord | undefined {
  for (const [modelIndex, message] of (entry.model ?? []).entries()) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const tool = extractContentToolCalls(message.content).find(
      (call) => call.id === callId && (!expectedName || call.name === expectedName),
    );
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

function findResultById(entry: EntryRecordPayload, callId: string): ToolResult | undefined {
  for (const [modelIndex, message] of (entry.model ?? []).entries()) {
    if (message.role !== "toolResult" || message.toolCallId !== callId) continue;
    return { entryId: entry.id, modelIndex, message, diagnostics: fields(entry.data).diagnostics };
  }
}

async function readResultAt(
  read: Read,
  target: Target,
  call: ExtractedToolCall,
  signal: AbortSignal,
): Promise<ToolResult | undefined> {
  if (target.entryId < 1) return;
  const entry = await readEntry(read, target, signal);
  signal.throwIfAborted();
  return entry && findResult(entry, call);
}

export async function readToolFromResult(
  read: Read,
  target: Target,
  callId: string,
  signal: AbortSignal,
): Promise<ToolRecord | undefined> {
  signal.throwIfAborted();
  if (!callId || target.entryId <= 1) return;
  const resultEntry = await readEntry(read, target, signal);
  signal.throwIfAborted();
  const result = resultEntry && findResultById(resultEntry, callId);
  if (!resultEntry || !result) return;
  const expectedName = result.message.toolName;
  let cursor: string | undefined;
  for (let index = 0; index < 4; index++) {
    const page = await read({
      order: "descending",
      maxEntryId: target.entryId - 1,
      limit: 16,
      ...(cursor ? { cursor } : {}),
      signal,
    });
    signal.throwIfAborted();
    for (const entry of page.entries) {
      if (entry.id >= target.entryId || entry.conversationId !== target.conversationId) continue;
      const found = findCall(entry, callId, expectedName);
      if (found) return { ...found, result, next: undefined };
    }
    cursor = page.nextCursor;
    if (!cursor) break;
  }
}

export type ToolLookupRequest = {
  conversationId: number;
  toolCallId: string;
  callEntryId?: number;
  resultEntryId?: number;
  toolName?: string;
};

export async function readToolRequest(
  read: Read,
  request: ToolLookupRequest,
  signal: AbortSignal,
  previous?: ToolRecord,
): Promise<ToolRecord | undefined> {
  signal.throwIfAborted();
  const { conversationId, toolCallId, callEntryId, resultEntryId } = request;
  if (!toolCallId) return;
  if (previous && previous.tool.id === toolCallId && previous.conversationId === conversationId) {
    return readTool(
      read,
      { conversationId, entryId: previous.entryId },
      toolCallId,
      signal,
      previous,
    );
  }
  if (typeof callEntryId === "number" && Number.isSafeInteger(callEntryId) && callEntryId > 0) {
    const callTarget = { conversationId, entryId: callEntryId };
    const record = await readTool(read, callTarget, toolCallId, signal);
    if (record) {
      if (!record.result && resultEntryId !== undefined && resultEntryId >= record.entryId) {
        const result = await readResultAt(
          read,
          { conversationId, entryId: resultEntryId },
          record.tool,
          signal,
        );
        if (result) return { ...record, result, next: undefined };
      }
      return record;
    }
  }
  if (
    typeof resultEntryId === "number" &&
    Number.isSafeInteger(resultEntryId) &&
    resultEntryId > 0
  ) {
    return readToolFromResult(read, { conversationId, entryId: resultEntryId }, toolCallId, signal);
  }
}

function isThinkingBlock(value: unknown): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as { type?: unknown }).type === "thinking"
  );
}

export function stripThinkingBlocks(value: unknown): unknown {
  if (isThinkingBlock(value)) return undefined;
  if (Array.isArray(value))
    return value.map(stripThinkingBlocks).filter((item) => item !== undefined);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const next = stripThinkingBlocks(item);
      if (next !== undefined) out[key] = next;
    }
    return out;
  }
  return value;
}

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
