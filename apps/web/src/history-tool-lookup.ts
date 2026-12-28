import {
  type EntryRecordPayload,
  extractContentToolCalls,
  isFramingEntry,
  ROUTER_MESSAGE_ENTRY_KIND,
  TASK_NOTIFICATION_ENTRY_KIND,
} from "@eevee/protocol";
import { type ToolStep, toolCallStep } from "./transcript.ts";
import type { ReadEntries } from "./transcript-history.ts";
import { asRecord } from "./transcript-tools.ts";

export type ToolCallRef = {
  readonly conversationId: number;
  readonly entryId: number;
  readonly modelIndex: number;
  readonly key: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly at?: number;
  readonly error?: string;
  readonly pageSize: number;
};

type Lookup = {
  readonly call?: ToolCallRef;
  readonly step?: ToolStep;
  readonly hasResult: boolean;
  readonly nextCursor?: string;
};

type LookupQuery = {
  readonly entryId: number;
  readonly callId: string;
  readonly cursor?: string;
  readonly call?: ToolCallRef;
};

const TEXT_PAGE_CHARS = 32_000;
const MAX_PAGE_SIZE = 8;

function findCall(entry: EntryRecordPayload, callId: string): ToolCallRef | undefined {
  for (const [modelIndex, message] of (entry.model ?? []).entries()) {
    if (message.role !== "assistant") continue;
    const calls = extractContentToolCalls(message.content);
    const call = calls.find((item) => item.id === callId);
    if (!call) continue;
    return {
      conversationId: entry.conversationId,
      entryId: entry.id,
      modelIndex,
      key: call.id,
      name: call.name,
      args: call.arguments,
      at: message.timestamp,
      error: message.errorMessage || call.argumentsError,
      pageSize: Math.min(MAX_PAGE_SIZE, calls.length),
    };
  }
  return undefined;
}

function isNewTurn(entry: EntryRecordPayload): boolean {
  if (
    entry.kind === TASK_NOTIFICATION_ENTRY_KIND ||
    entry.kind === ROUTER_MESSAGE_ENTRY_KIND ||
    entry.kind === "eevee.notice" ||
    isFramingEntry(entry)
  )
    return false;
  return entry.model?.some(({ role }) => role === "assistant" || role === "user") ?? false;
}

export async function loadHistoryToolLookupBatch(
  read: ReadEntries,
  query: LookupQuery,
  signal: AbortSignal,
): Promise<Lookup> {
  signal.throwIfAborted();
  let { call } = query;
  let target: EntryRecordPayload | undefined;
  if (!call) {
    const { entries } = await read({
      minEntryId: query.entryId,
      maxEntryId: query.entryId,
      order: "ascending",
      limit: 1,
      signal,
    });
    signal.throwIfAborted();
    target = entries.find((entry) => entry.id === query.entryId);
    call = target && findCall(target, query.callId);
    if (!call) return { hasResult: false };
  }

  const { key, name, args, at, entryId, modelIndex } = call;
  const step = { key, name, args, at, entryKey: `${entryId}:${modelIndex}` };
  const resultIn = (entry: EntryRecordPayload, start = 0): ToolStep | undefined => {
    const message = entry.model?.find(
      (item, index) => index >= start && item.role === "toolResult" && item.toolCallId === key,
    );
    return message && toolCallStep(step, { entry, message });
  };
  const inline = target && resultIn(target, modelIndex + 1);
  if (inline) return { call, step: inline, hasResult: true };

  const page = await read({
    minEntryId: entryId + 1,
    order: "ascending",
    limit: call.pageSize,
    cursor: query.cursor,
    signal,
  });
  signal.throwIfAborted();
  let nextCursor = page.nextCursor;
  for (const entry of page.entries) {
    if (entry.conversationId !== call.conversationId) continue;
    const result = resultIn(entry);
    if (result) return { call, step: result, hasResult: true };
    if (isNewTurn(entry)) {
      nextCursor = undefined;
      break;
    }
  }
  return {
    call,
    step: toolCallStep(step, undefined, call.error ? "failed" : "unpaired"),
    hasResult: false,
    nextCursor,
  };
}

export function formatToolArguments(args: Record<string, unknown> | undefined): string {
  try {
    return JSON.stringify(args ?? {}, null, 2);
  } catch {
    return String(args);
  }
}

export function toolFullOutputPath(details: unknown): string | undefined {
  const value = asRecord(details).fullOutputPath;
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function textPageRanges(text: string, pageChars = TEXT_PAGE_CHARS) {
  const size = Math.max(256, Math.floor(pageChars));
  const ranges: { start: number; end: number }[] = [];
  let start = 0;
  do {
    let end = Math.min(start + size, text.length);
    if (end < text.length) {
      const newline = text.lastIndexOf("\n", end - 1);
      if (newline >= start + size / 2) end = newline + 1;
      else {
        const lastCode = text.charCodeAt(end - 1);
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) end++;
      }
    }
    ranges.push({ start, end });
    start = end;
  } while (start < text.length);
  return ranges;
}
