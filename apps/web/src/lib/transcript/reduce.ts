import {
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  type LiveNestedToolSlot,
  type LiveToolDiagnostic,
  type LiveToolSlot,
  type ParsedConversationLive,
  parseNoticeData,
  parseTaskNotificationData,
  parseToolResultDiagnostics,
} from "@eevee/protocol";
import { isRecord } from "../object.ts";
import {
  type ExtractedToolCall,
  extractText,
  extractThinking,
  extractToolCalls,
  extractToolResultParts,
  extractUserParts,
} from "./content.ts";
import { formatToolLabel } from "./tool-presenters.ts";
import { buildToolCallItems, type ToolResultRecord } from "./tools.ts";
import type {
  AssistantMeta,
  ContextUsage,
  DisplayItem,
  NestedToolCallView,
  NoticeInfo,
  ToolDiagnosticItem,
  ToolStep,
} from "./types.ts";

export { activitySummary, formatToolLabel, toolActivity } from "./tools.ts";

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function extractAssistantMeta(
  msg: EntryModelMessagePayload | undefined,
  prevTimestamp: number | undefined,
  at: number | undefined,
): AssistantMeta | undefined {
  if (!msg) return undefined;
  const raw = msg as Record<string, unknown>;
  const provider =
    typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.trim() : undefined;
  const model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined;
  const input = finiteNumber(msg.usage?.input);
  const output = finiteNumber(msg.usage?.output);
  const cacheRead = finiteNumber(msg.usage?.cacheRead);
  const cacheWrite = finiteNumber(msg.usage?.cacheWrite);
  const totalTokens = finiteNumber(msg.usage?.totalTokens);
  const costTotal = finiteNumber(msg.usage?.cost?.total);
  const durationMs =
    prevTimestamp !== undefined && at !== undefined && at > prevTimestamp
      ? at - prevTimestamp
      : undefined;

  if (
    !provider &&
    !model &&
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    costTotal === undefined &&
    durationMs === undefined
  ) {
    return undefined;
  }
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costTotal !== undefined ? { costTotal } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function extractTimestamp(
  msg: EntryModelMessagePayload | undefined,
  fallback?: number,
): number | undefined {
  const ts = msg?.timestamp;
  if (typeof ts === "number" && ts > 0) return ts;
  return fallback;
}

function toToolDiagnosticItems(
  raw: readonly LiveToolDiagnostic[] | undefined,
): readonly ToolDiagnosticItem[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  return raw.map((d) => ({
    severity: d.severity,
    message: d.message,
    ...(d.code !== undefined ? { code: d.code } : {}),
  }));
}

function collectToolResults(entries: readonly EntryRecordPayload[]): Map<string, ToolResultRecord> {
  const results = new Map<string, ToolResultRecord>();
  for (const entry of entries) {
    if (entry.kind !== "pi.tool-result" && !entry.model?.some((m) => m.role === "toolResult")) {
      continue;
    }
    const diagnostics = toToolDiagnosticItems(parseToolResultDiagnostics(entry.data));
    const hasDiagnostics = diagnostics !== undefined && diagnostics.length > 0;
    for (const msg of entry.model ?? []) {
      if (msg.role !== "toolResult" || typeof msg.toolCallId !== "string") continue;
      const resultAt = extractTimestamp(msg);
      const durationMs = finiteNumber(msg.durationMs);
      const parts = extractToolResultParts(msg.content, hasDiagnostics);
      results.set(msg.toolCallId, {
        text: parts.text,
        isError: msg.isError === true,
        ...(parts.images.length > 0 ? { images: parts.images } : {}),
        ...(msg.details !== undefined ? { details: msg.details } : {}),
        ...(diagnostics ? { diagnostics } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(resultAt !== undefined ? { at: resultAt } : {}),
      });
    }
  }
  return results;
}

function parseNoticeInfo(entry: EntryRecordPayload): NoticeInfo {
  if (entry.kind === "eevee.task-notification") {
    const taskNote = parseTaskNotificationData(entry.data);
    if (taskNote) {
      return { kind: "task_notification", data: taskNote };
    }
    return { kind: "generic", type: "task_notification" };
  }

  const notice = parseNoticeData(entry.data);
  if (notice) {
    return { kind: "notice", data: notice };
  }

  const raw = isRecord(entry.data) ? entry.data : {};
  return {
    kind: "generic",
    type: typeof raw.type === "string" ? raw.type : "notice",
  };
}

function nestedSlotToView(slot: LiveNestedToolSlot): NestedToolCallView {
  const status: NestedToolCallView["status"] =
    slot.status === "done" ? (slot.summary?.isError ? "error" : "ok") : "running";
  return {
    id: slot.callId,
    name: slot.name,
    ...(slot.arguments ? { arguments: slot.arguments } : {}),
    status,
    ...(slot.summary?.durationMs !== undefined ? { durationMs: slot.summary.durationMs } : {}),
    ...(slot.summary?.error ? { error: slot.summary.error } : {}),
  };
}

function groupLiveNestedTools(
  slots: readonly LiveNestedToolSlot[],
): Map<string, NestedToolCallView[]> {
  const byParent = new Map<string, NestedToolCallView[]>();
  for (const slot of slots) {
    const list = byParent.get(slot.parentCallId) ?? [];
    list.push(nestedSlotToView(slot));
    byParent.set(slot.parentCallId, list);
  }
  return byParent;
}

function liveSlotToToolStep(
  slot: LiveToolSlot,
  nestedByParent: ReadonlyMap<string, readonly NestedToolCallView[]>,
): ToolStep {
  const diagnostics = toToolDiagnosticItems(slot.diagnostics);
  const nestedCalls = nestedByParent.get(slot.callId);
  return {
    id: slot.callId,
    name: slot.name,
    label: slot.name,
    arguments: {},
    status: slot.status,
    ...(slot.output !== undefined ? { streamingOutput: slot.output } : {}),
    ...(slot.details !== undefined ? { details: slot.details } : {}),
    ...(nestedCalls && nestedCalls.length > 0 ? { nestedCalls } : {}),
    ...(diagnostics ? { diagnostics } : {}),
  };
}

function partialCallToToolStep(call: ExtractedToolCall): ToolStep {
  return {
    id: call.id,
    name: call.name,
    label: formatToolLabel(call.name, call.arguments),
    ...(call.namespace ? { namespace: call.namespace } : {}),
    arguments: call.arguments,
    ...(call.argumentsError ? { argumentsError: call.argumentsError } : {}),
    status: "running",
  };
}

function buildAssistantItems(
  entry: EntryRecordPayload,
  msg: EntryModelMessagePayload | undefined,
  calls: readonly ExtractedToolCall[],
  resultsByCallId: ReadonlyMap<string, ToolResultRecord>,
  liveToolsById: ReadonlyMap<string, ToolStep>,
  at: number | undefined,
  turnStartAt: number | undefined,
): DisplayItem[] {
  const items: DisplayItem[] = [];
  const thinking = extractThinking(msg?.content);
  if (thinking) {
    items.push({
      kind: "thinking",
      key: `e:${entry.id}:think`,
      text: thinking,
      ...(at ? { at } : {}),
    });
  }

  items.push(...buildToolCallItems(entry.id, calls, resultsByCallId, liveToolsById, at));

  const text = extractText(msg?.content);
  const error =
    msg?.stopReason === "error" || msg?.stopReason === "aborted"
      ? msg.errorMessage || msg.stopReason
      : undefined;
  const meta = extractAssistantMeta(msg, turnStartAt, at);
  if (text.length > 0 || error) {
    items.push({
      kind: "assistant",
      key: `e:${entry.id}:text`,
      text,
      ...(error ? { error } : {}),
      ...(at ? { at } : {}),
      ...(meta ? { meta } : {}),
    });
  }
  return items;
}

function mergeLiveToolSteps(
  partialTools: readonly ToolStep[],
  activeTools: readonly ToolStep[],
  renderedToolCallIds: ReadonlySet<string>,
): ToolStep[] {
  const activeById = new Map(activeTools.map((slot) => [slot.id, slot]));
  const merged: ToolStep[] = [];
  const seenIds = new Set<string>();

  for (const step of partialTools) {
    if (renderedToolCallIds.has(step.id)) continue;
    seenIds.add(step.id);
    const active = activeById.get(step.id);
    merged.push(
      active
        ? {
            ...step,
            status: active.status,
            ...(active.streamingOutput !== undefined
              ? { streamingOutput: active.streamingOutput }
              : {}),
            ...(active.details !== undefined ? { details: active.details } : {}),
            ...(active.nestedCalls !== undefined ? { nestedCalls: active.nestedCalls } : {}),
            ...(active.diagnostics !== undefined ? { diagnostics: active.diagnostics } : {}),
          }
        : step,
    );
  }

  for (const active of activeTools) {
    if (renderedToolCallIds.has(active.id) || seenIds.has(active.id)) continue;
    seenIds.add(active.id);
    merged.push(active);
  }

  return merged;
}

export function lastContextUsage(entries: readonly EntryRecordPayload[]): ContextUsage | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry) continue;
    for (const msg of entry.model ?? []) {
      if (msg.role !== "assistant" || !msg.usage) continue;
      const input = finiteNumber(msg.usage.input) ?? 0;
      const cacheRead = finiteNumber(msg.usage.cacheRead) ?? 0;
      const cacheWrite = finiteNumber(msg.usage.cacheWrite) ?? 0;
      const used = input + cacheRead + cacheWrite;
      if (used > 0) {
        return { used, cached: cacheRead };
      }
    }
  }
  return undefined;
}

export function buildDisplayItems(
  entries: readonly EntryRecordPayload[],
  live: ParsedConversationLive,
): DisplayItem[] {
  const resultsByCallId = collectToolResults(entries);
  const nestedByParent = groupLiveNestedTools(live.nestedTools ?? []);
  const activeToolSteps = live.activeTools.map((slot) => liveSlotToToolStep(slot, nestedByParent));
  const partialToolSteps = live.partialToolCalls.map(partialCallToToolStep);
  const liveToolsById = new Map(activeToolSteps.map((slot) => [slot.id, slot]));
  const renderedToolCallIds = new Set<string>();
  const items: DisplayItem[] = [];
  let turnStartAt: number | undefined;

  for (const entry of entries) {
    if (entry.kind === "pi.system" || entry.kind === "pi.tool-result") continue;
    const firstMsg = entry.model?.[0];
    const at = extractTimestamp(firstMsg);

    if (entry.kind === "pi.compaction") {
      items.push({
        kind: "compaction",
        key: `e:${entry.id}`,
        summary: extractText(firstMsg?.content),
        ...(at ? { at } : {}),
      });
    } else if (entry.kind === "pi.reset") {
      turnStartAt = undefined;
      items.push({
        kind: "reset",
        key: `e:${entry.id}`,
        text: extractText(firstMsg?.content),
        ...(at ? { at } : {}),
      });
    } else if (entry.kind === "eevee.notice" || entry.kind === "eevee.task-notification") {
      if (at) turnStartAt = at;
      items.push({
        kind: "notice",
        key: `e:${entry.id}`,
        id: entry.id,
        text: extractText(firstMsg?.content),
        meta: parseNoticeInfo(entry),
        ...(at ? { at } : {}),
      });
    } else if (entry.kind === "pi.user" || firstMsg?.role === "user") {
      if (at) turnStartAt = at;
      const userParts = extractUserParts(firstMsg?.content);
      if (userParts.text.length > 0 || userParts.images.length > 0 || userParts.files.length > 0) {
        items.push({
          kind: "user",
          key: `e:${entry.id}`,
          id: entry.id,
          text: userParts.text,
          ...(userParts.images.length > 0 ? { images: userParts.images } : {}),
          ...(userParts.files.length > 0 ? { files: userParts.files } : {}),
          ...(at ? { at } : {}),
        });
      }
    } else if (entry.kind === "pi.assistant" || firstMsg?.role === "assistant") {
      const calls = extractToolCalls(firstMsg?.content);
      for (const call of calls) renderedToolCallIds.add(call.id);
      items.push(
        ...buildAssistantItems(
          entry,
          firstMsg,
          calls,
          resultsByCallId,
          liveToolsById,
          at,
          turnStartAt,
        ),
      );
    }
  }

  if (live.busy) {
    if (live.partialThinking) {
      items.push({
        kind: "thinking",
        key: "live:think",
        text: live.partialThinking,
        streaming: true,
      });
    }
    const liveTools = mergeLiveToolSteps(partialToolSteps, activeToolSteps, renderedToolCallIds);
    if (liveTools.length > 0) {
      const liveById = new Map(liveTools.map((step) => [step.id, step]));
      items.push(...buildToolCallItems("live", liveTools, resultsByCallId, liveById, undefined));
    }
    if (live.partialText) {
      items.push({ kind: "assistant", key: "live:text", text: live.partialText, streaming: true });
    }
  }

  return items;
}
