import {
  type EntryRecordPayload,
  extractContentText,
  extractContentThinking,
  extractContentToolCalls,
  type ParsedConversationLive,
} from "@eevee/protocol";
import { settledTps } from "./tps.ts";

export type ToolStep = {
  key: string;
  name: string;
  args?: Record<string, unknown>;
  runsCode?: boolean;
  output: string;
  details?: unknown;
  children?: ToolStep[];
  status:
    | "preparing"
    | "pending"
    | "running"
    | "sleeping"
    | "waiting"
    | "done"
    | "failed"
    | "unpaired";
  at?: number;
};

export type Worked = {
  kind: "worked";
  key: string;
  steps: ToolStep[];
  live: boolean;
  autoOpen: boolean;
  startedAt?: number;
  durationMs?: number;
};

export type Prose = {
  kind: "user" | "assistant" | "notice" | "error";
  key: string;
  text: string;
  at?: number;
  images?: { mimeType: string; data: string; index: number }[];
  streaming?: boolean;
  model?: string;
  durationMs?: number;
  workerId?: string;
  from?: "router";
  thinking?: string;
  thinkingActive?: boolean;
  speed?: number;
};

type Compaction = { kind: "compaction"; key: string; text: string; delta?: number };
type DateAnchor = { kind: "date"; key: string; date: string; weekday?: string };
export type TranscriptItem = Worked | Prose | Compaction | DateAnchor;
type Live = Pick<
  ParsedConversationLive,
  "busy" | "partialText" | "partialToolCalls" | "activeTools"
> &
  Partial<Pick<ParsedConversationLive, "partialThinking" | "nestedTools">>;

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences contain control characters.
const ansi = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-_])/g;
export const cleanOutput = (text: string) =>
  text.replace(ansi, "").replace(/\r\n?/g, "\n").trimEnd();

function nestedSteps(parent: string, details: unknown, live: Live["nestedTools"]): ToolStep[] {
  const stored = asRecord(details).nestedTools;
  const children = new Map<string, ToolStep>();
  for (const raw of Array.isArray(stored) ? stored : []) {
    const { callId, name, arguments: args, isError, error } = asRecord(raw);
    if (typeof callId !== "string" || typeof name !== "string") continue;
    children.set(callId, {
      key: callId,
      name,
      args: asRecord(args),
      status: isError === false ? "done" : "failed",
      output: typeof error === "string" ? cleanOutput(error) : "",
    });
  }
  for (const slot of live ?? []) {
    if (slot.parentCallId !== parent) continue;
    children.set(slot.callId, {
      key: slot.callId,
      name: slot.name,
      args: slot.arguments ?? children.get(slot.callId)?.args,
      status: slot.summary?.isError ? "failed" : slot.status,
      output: cleanOutput(slot.output || slot.summary?.error || ""),
      details: slot.details,
    });
  }
  return [...children.values()];
}

export function reduceTranscript(
  entries: readonly EntryRecordPayload[],
  live?: Live,
): TranscriptItem[] {
  const messages = entries.flatMap((entry) =>
    (entry.model?.length ? entry.model : [{ role: "" }]).map((message, index) => ({
      message,
      key: `${entry.id}:${index}`,
      kind: entry.kind,
      notice: entry.kind === "eevee.notice" || entry.kind === "eevee.task-notification",
      compaction: entry.kind === "pi.compaction",
      first: index === 0,
      data: entry.data,
    })),
  );
  const isResult = (role: string) => role === "toolResult" || role === "tool";
  const results = new Map(
    messages.flatMap(({ message, notice }) =>
      !notice && isResult(message.role) && message.toolCallId
        ? [[message.toolCallId, message] as const]
        : [],
    ),
  );
  const active = new Map(live?.activeTools.map((slot) => [slot.callId, slot]));
  const used = new Set<string>();
  const pairedResults = new Set(
    messages.flatMap(({ message, notice }) =>
      !notice && message.role === "assistant"
        ? extractContentToolCalls(message.content).map((call) => call.id)
        : [],
    ),
  );
  const items: TranscriptItem[] = [];
  let group: Worked | undefined;
  let turnStartedAt: number | undefined;
  let lastActivityAt: number | undefined;
  let workEndedAt: number | undefined;

  function appendStep(step: ToolStep, startedAt?: number) {
    if (!group) {
      group = {
        kind: "worked",
        key: `worked:${step.key}`,
        steps: [],
        live: false,
        autoOpen: true,
        startedAt: turnStartedAt ?? startedAt ?? step.at,
      };
      items.push(group);
    }
    group.steps.push(step);
    if (step.at !== undefined) workEndedAt = Math.max(workEndedAt ?? step.at, step.at);
    if (step.status === "failed") {
      items.push({
        kind: "error",
        key: `failed:${step.key}`,
        text: `${step.name} failed${step.output && step.name !== "codemode" ? `\n${step.output}` : ""}`,
      });
    }
  }

  function finishGroup(hasReply: boolean, running = false) {
    if (!group) return;
    group.live = running;
    group.autoOpen = running || !hasReply;
    if (group.startedAt !== undefined && workEndedAt !== undefined) {
      group.durationMs = Math.max(0, workEndedAt - group.startedAt);
    }
    group = undefined;
    workEndedAt = undefined;
  }

  function addCall(
    id: string,
    name: string,
    args?: Record<string, unknown>,
    at?: number,
    preparing = false,
  ) {
    if (used.has(id)) return;
    used.add(id);
    const result = results.get(id);
    const slot = active.get(id);
    appendStep(
      {
        key: id,
        name,
        args,
        status: result
          ? result.isError
            ? "failed"
            : "done"
          : (slot?.status ?? (preparing ? "preparing" : "unpaired")),
        output: cleanOutput(result ? extractContentText(result.content) : (slot?.output ?? "")),
        details: result?.details ?? slot?.details,
        ...(name === "codemode"
          ? {
              runsCode: typeof args?.code === "string",
              children: nestedSteps(id, result?.details, live?.nestedTools),
            }
          : {}),
        at: result?.timestamp ?? at,
      },
      at,
    );
  }

  for (const { message, key, kind, notice, compaction, first, data } of messages) {
    const text = extractContentText(message.content);
    const at = message.timestamp;
    if (kind === "eevee.date-anchor") {
      if (!first) continue;
      finishGroup(false);
      const { date, weekday } = asRecord(data);
      const label = typeof date === "string" && date.trim() ? date.trim() : text.trim();
      if (label) {
        items.push({
          kind: "date",
          key,
          date: label,
          ...(typeof weekday === "string" && weekday ? { weekday } : {}),
        });
      }
    } else if (compaction) {
      if (!first) continue;
      finishGroup(false);
      const { tokensBefore, tokensAfter } = asRecord(data);
      items.push({
        kind: "compaction",
        key,
        text: text.replace(/^[\s\S]*?<summary>\s*|\s*<\/summary>\s*$/g, "").trim(),
        delta:
          typeof tokensBefore === "number" && typeof tokensAfter === "number"
            ? tokensBefore - tokensAfter
            : undefined,
      });
    } else if (kind === "eevee.router-message") {
      finishGroup(false);
      turnStartedAt = at;
      lastActivityAt = at;
      if (text.trim()) {
        items.push({
          kind: "notice",
          key,
          text,
          from: "router",
          ...(at !== undefined ? { at } : {}),
        });
      }
    } else if (notice) {
      if (text.trim()) {
        const { type, workerId } = asRecord(data);
        items.push({
          kind: "notice",
          key,
          text,
          ...(at !== undefined ? { at } : {}),
          ...(type === "worker_report" && typeof workerId === "string" && workerId
            ? { workerId }
            : {}),
        });
      }
    } else if (message.role === "user") {
      finishGroup(false);
      turnStartedAt = at;
      lastActivityAt = at;
      const images = Array.isArray(message.content)
        ? message.content.flatMap((part, index) => {
            const { type, mimeType, data } = asRecord(part);
            return type === "image" && typeof mimeType === "string" && typeof data === "string"
              ? [{ mimeType, data, index }]
              : [];
          })
        : [];
      if (text.trim() || images.length)
        items.push({
          kind: "user",
          key,
          text,
          ...(at !== undefined ? { at } : {}),
          ...(images.length ? { images } : {}),
        });
    } else if (message.role === "assistant") {
      const calls = extractContentToolCalls(message.content);
      const thinking = extractContentThinking(message.content).trim();
      if (text.trim() || thinking) {
        if (!calls.length) finishGroup(!!text.trim() && !message.errorMessage);
        const rawModel = asRecord(message).model;
        const model = typeof rawModel === "string" ? rawModel : undefined;
        const durationMs =
          message.durationMs ??
          (at !== undefined && lastActivityAt !== undefined && at > lastActivityAt
            ? at - lastActivityAt
            : undefined);
        const speed =
          message.errorMessage || message.stopReason === "aborted"
            ? undefined
            : settledTps(message.usage?.output, message.durationMs);
        items.push({
          kind: "assistant",
          key,
          text,
          model,
          durationMs,
          ...(at !== undefined ? { at } : {}),
          ...(thinking ? { thinking } : {}),
          ...(speed === undefined ? {} : { speed }),
        });
      }
      for (const call of calls) addCall(call.id, call.name, call.arguments, at);
      if (!calls.length && text.trim()) turnStartedAt = undefined;
      lastActivityAt = at ?? lastActivityAt;
    } else if (isResult(message.role)) {
      if (
        !message.toolCallId ||
        (!pairedResults.has(message.toolCallId) &&
          !live?.partialToolCalls.some((call) => call.id === message.toolCallId))
      ) {
        appendStep({
          key: message.toolCallId ?? key,
          name: message.toolName ?? "Tool",
          output: cleanOutput(text),
          details: message.details,
          ...(message.toolName === "codemode" && message.toolCallId
            ? {
                runsCode: Array.isArray(asRecord(message.details).nestedTools),
                children: nestedSteps(message.toolCallId, message.details, live?.nestedTools),
              }
            : {}),
          status: message.isError ? "failed" : "done",
          at,
        });
        if (message.toolCallId) used.add(message.toolCallId);
      }
      lastActivityAt = at ?? lastActivityAt;
    }
    if (message.errorMessage)
      items.push({ kind: "error", key: `error:${key}`, text: message.errorMessage });
  }

  if (live?.partialThinking?.trim()) {
    if (group?.steps.every((step) => step.status === "done")) finishGroup(true);
    items.push({
      kind: "assistant",
      key: "streaming",
      text: live.partialText,
      streaming: true,
      thinking: live.partialThinking,
      thinkingActive:
        live.busy && !live.partialText && !live.partialToolCalls.length && !live.activeTools.length,
    });
  }
  for (const call of live?.partialToolCalls ?? [])
    addCall(call.id, call.name, call.arguments, undefined, true);
  for (const slot of live?.activeTools ?? []) addCall(slot.callId, slot.name);
  finishGroup(
    false,
    Boolean(live?.busy || live?.activeTools.some((slot) => slot.status !== "done")),
  );
  if (live?.partialText.trim() && !live.partialThinking?.trim())
    items.push({ kind: "assistant", key: "streaming", text: live.partialText, streaming: true });
  return items;
}

function argumentValue(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}

export function summarizeArguments(args: ToolStep["args"]): string {
  return Object.entries(args ?? {})
    .map(([key, value]) => `${key}: ${argumentValue(value)}`)
    .join("\n");
}

export function toolDiff(step: ToolStep): string {
  const { patch, diff } = asRecord(step.details);
  if (typeof patch === "string" && patch.trim()) return patch.trimEnd();
  if (typeof diff === "string" && diff.trim()) return diff;
  const args = step.args ?? {};
  const edits = Array.isArray(args.edits) ? args.edits.map(asRecord) : [args];
  return edits
    .map((edit) => {
      const oldText = edit.oldText ?? edit.old_text;
      const newText = edit.newText ?? edit.new_text;
      if (typeof oldText !== "string" || typeof newText !== "string") return "";
      return [
        "@@",
        ...(oldText ? oldText.split("\n").map((line) => `-${line}`) : []),
        ...(newText ? newText.split("\n").map((line) => `+${line}`) : []),
      ].join("\n");
    })
    .filter(Boolean)
    .join("\n");
}

export function toolSummary(step: ToolStep): string {
  const args = step.args ?? {};
  if (step.name === "bash" && typeof args.command === "string") return args.command;
  if (step.name === "read" || step.name === "edit") {
    if (typeof args.path !== "string") return "";
    if (step.name === "edit") return args.path;
    const start = typeof args.offset === "number" ? args.offset : 1;
    const count =
      typeof args.limit === "number"
        ? args.limit
        : step.output
          ? step.output.split("\n").length
          : undefined;
    return count !== undefined
      ? `${args.path} · lines ${start}–${start + count - 1}`
      : args.offset !== undefined
        ? `${args.path} · from line ${start}`
        : args.path;
  }
  const text = (key: string) => (typeof args[key] === "string" ? args[key] : undefined);
  const join = (...parts: (string | undefined)[]) =>
    parts.filter(Boolean).join(" · ").replace(/\s+/g, " ").trim();
  switch (step.name) {
    case "write":
      return join(text("path"));
    case "grep":
      return join(text("pattern"), text("path"), text("glob"));
    case "find":
      return join(text("pattern"), text("path"));
    case "ls":
      return join(text("path") ?? ".");
    case "note":
      return join(text("action"), text("title") ?? text("reference"));
    case "ticket":
      return join(text("action"), text("ticketId"), text("title"));
    case "dispatch_worker":
      return join(text("ticketId") ?? text("resume"), text("description") ?? text("prompt"));
    case "message_worker":
      return join(text("workerId"), text("content"));
    case "list_workers":
      return join(text("workerId"));
    case "stop_worker":
      return join(text("workerId"));
    case "worker":
      return join(
        text("action"),
        text("workerId") ?? text("ticketId") ?? text("resume"),
        text("description") ?? text("prompt"),
      );
    case "tasks":
      return join(text("action"), text("taskId") ?? text("status"), text("filter"));
    case "tool_search":
      return join(text("query") ?? text("pattern"));
    case "memory":
    case "search":
    case "zoom":
      return (text("action") ?? step.name) === "search"
        ? join(text("query"))
        : typeof args.id === "number"
          ? `${args.id}+${typeof args.n === "number" ? args.n : 1}`
          : "";
    case "codemode":
      return Array.isArray(args.inspect)
        ? join(...args.inspect.filter((name) => typeof name === "string"))
        : "";
  }
  if (step.name.startsWith("mcp__")) {
    const [, server, ...tool] = step.name.split("__");
    return join(
      [server, tool.join(" ").replaceAll("_", " ")].filter(Boolean).join(" / "),
      text("query") ??
        text("path") ??
        text("url") ??
        text("title") ??
        text("name") ??
        text("value"),
    );
  }
  return summarizeArguments(step.args);
}

const toolActions = {
  read: "Read file",
  edit: "Edit file",
  bash: "Run shell command",
  write: "Write file",
  grep: "Search file contents",
  find: "Find files",
  ls: "List directory",
  note: "Manage notes",
  ticket: "Manage tickets",
  dispatch_worker: "Dispatch Worker",
  message_worker: "Message Worker",
  list_workers: "List Workers",
  stop_worker: "Stop Worker",
  worker: "Manage Workers",
  tasks: "Manage background tasks",
  tool_search: "Search tools",
  codemode: "Inspect tools",
} as const;

export function toolAction(name: string, step?: Pick<ToolStep, "args" | "details">) {
  if (name === "memory" || name === "search" || name === "zoom") {
    const kind = asRecord(step?.details).kind;
    const action = asRecord(step?.args).action ?? name;
    if (kind === "memory_search" || action === "search") return "Search memory";
    if (kind === "memory_zoom" || action === "zoom") return "Open memory";
    return "Recall memory";
  }
  return Object.hasOwn(toolActions, name)
    ? toolActions[name as keyof typeof toolActions]
    : name.startsWith("mcp__")
      ? "Call MCP tool"
      : undefined;
}

export type FindMatch = { key: string; groupKey?: string; occurrence: number };

export function findMatches(items: readonly TranscriptItem[], query: string): FindMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: FindMatch[] = [];
  function collect(haystack: string, key: string, groupKey?: string) {
    const text = haystack.toLowerCase();
    for (
      let index = text.indexOf(needle), occurrence = 0;
      index !== -1;
      index = text.indexOf(needle, index + needle.length), occurrence++
    ) {
      matches.push({ key, groupKey, occurrence });
    }
  }
  for (const item of items) {
    if (item.kind === "date") continue;
    if (item.kind !== "worked") collect(item.text, item.key);
    else {
      collect("Worked", item.key, item.key);
      for (const step of item.steps.flatMap((step) => [step, ...(step.children ?? [])])) {
        collect(
          [
            step.name,
            toolAction(step.name, step),
            toolSummary(step),
            toolDiff(step),
            step.output,
          ].join("\n"),
          step.key,
          item.key,
        );
      }
    }
  }
  return matches;
}

export function workedOpen(item: Worked, userChoice?: boolean, revealingMatch = false): boolean {
  return revealingMatch || (userChoice ?? item.autoOpen);
}

const GROUP_WINDOW_MS = 3 * 60_000;

export function formatMessageTime(at?: number): string {
  if (at === undefined || !Number.isFinite(at)) return "";
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function isGroupedMessage(
  previous: TranscriptItem | undefined,
  current: TranscriptItem | undefined,
): boolean {
  if (!previous || !current) return false;
  if (
    (previous.kind !== "user" && previous.kind !== "assistant") ||
    previous.kind !== current.kind
  ) {
    return false;
  }
  if (previous.at !== undefined && current.at !== undefined) {
    const gap = current.at - previous.at;
    return gap >= 0 && gap <= GROUP_WINDOW_MS;
  }
  return true;
}

function normalizeForQuoteMatch(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export function findQuotedTarget(
  items: readonly TranscriptItem[],
  quote: string,
  beforeKey: string,
): string | undefined {
  const needle = normalizeForQuoteMatch(quote);
  if (!needle) return undefined;
  const end = items.findIndex((item) => item.key === beforeKey);
  const start = end === -1 ? items.length - 1 : end - 1;
  for (let index = start; index >= 0; index--) {
    const item = items[index];
    if (!item || (item.kind !== "user" && item.kind !== "assistant" && item.kind !== "notice")) {
      continue;
    }
    if (normalizeForQuoteMatch(item.text).includes(needle)) return item.key;
  }
  return undefined;
}
