import {
  type EntryRecordPayload,
  extractContentToolCalls,
  isFramingEntry,
  ROUTER_MESSAGE_ENTRY_KIND,
  TASK_NOTIFICATION_ENTRY_KIND,
} from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";
import { stepContent } from "./tool-evidence.ts";
import { type ToolStep, toolCallStep } from "./transcript.ts";
import type { ReadEntries } from "./transcript-history.ts";
import { asRecord, isShell } from "./transcript-tools.ts";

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
  readonly conversationId?: number;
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
  if (
    call &&
    (call.entryId !== query.entryId ||
      call.key !== query.callId ||
      (query.conversationId !== undefined && call.conversationId !== query.conversationId))
  )
    return { hasResult: false };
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
    target = entries.find(
      (entry) =>
        entry.id === query.entryId &&
        (query.conversationId === undefined || entry.conversationId === query.conversationId),
    );
    call = target && findCall(target, query.callId);
    if (!call) return { hasResult: false };
  }

  const { key, name, args, at, entryId, modelIndex } = call;
  const step = { key, name, args, at, entryKey: `${entryId}:${modelIndex}` };
  const resultIn = (entry: EntryRecordPayload, start = 0): ToolStep | undefined => {
    const message = entry.model?.find(
      (item, index) =>
        index >= start &&
        item.role === "toolResult" &&
        item.toolCallId === key &&
        (item.toolName === undefined || item.toolName === name),
    );
    return message && toolCallStep(step, { entry, message });
  };
  const inline = target && resultIn(target, modelIndex + 1);
  if (inline) return { call, step: inline, hasResult: true };

  let nextCursor = query.cursor;
  const limits = query.cursor ? [MAX_PAGE_SIZE] : [call.pageSize, MAX_PAGE_SIZE];
  for (const limit of limits) {
    const page = await read({
      minEntryId: entryId + 1,
      order: "ascending",
      limit,
      cursor: nextCursor,
      signal,
    });
    signal.throwIfAborted();
    nextCursor = page.nextCursor;
    for (const entry of page.entries) {
      if (entry.id <= entryId || entry.conversationId !== call.conversationId) continue;
      const result = resultIn(entry);
      if (result) return { call, step: result, hasResult: true };
      if (isNewTurn(entry)) {
        nextCursor = undefined;
        break;
      }
    }
    if (!nextCursor) break;
  }
  return {
    call,
    step: toolCallStep(step, undefined, call.error ? "failed" : "unpaired"),
    hasResult: false,
    nextCursor,
  };
}

export function historyToolInput(
  step: ToolStep,
): { label: LocaleKey; text: string; copy: LocaleKey; prose: boolean } | undefined {
  const { args, name } = step;
  if (isShell(name)) {
    const command = args?.command ?? asRecord(step.details).command;
    if (typeof command === "string")
      return { label: "Command", text: command, copy: "Copy command", prose: false };
  }
  if (step.runsCode && typeof args?.code === "string")
    return { label: "Script", text: args.code, copy: "Copy code", prose: false };
  if (name !== "worker" && name !== "message_router" && name !== "write" && name !== "ticket")
    return;
  const { input } = stepContent(step);
  if (!input || input.label === "Arguments") return;
  let label: LocaleKey = input.label ?? "Input";
  if (name === "worker")
    label = args?.action === "start" ? "Original assignment" : "Message to Worker";
  if (name === "message_router") label = "Message to Router";
  return {
    label,
    text: input.text,
    copy: "Copy contents",
    prose: name !== "write",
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
      const newline = text.slice(start, end).lastIndexOf("\n");
      if (newline >= size / 2) end = start + newline + 1;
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
