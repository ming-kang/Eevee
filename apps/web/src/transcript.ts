import {
  type EntryRecordPayload,
  extractContentText,
  extractContentToolCalls,
  type ParsedConversationLive,
} from "@eevee/protocol";

export type ToolStep = {
  key: string;
  name: string;
  args?: Record<string, unknown>;
  output: string;
  details?: unknown;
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
  images?: { mimeType: string; data: string; index: number }[];
  streaming?: boolean;
  model?: string;
  durationMs?: number;
  workerId?: string;
};

type TranscriptItem = Worked | Prose;
type Live = Pick<
  ParsedConversationLive,
  "busy" | "partialText" | "partialToolCalls" | "activeTools"
>;

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences contain control characters.
const ansi = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-_])/g;
const cleanOutput = (text: string) => text.replace(ansi, "").replace(/\r\n?/g, "\n").trimEnd();

export function reduceTranscript(
  entries: readonly EntryRecordPayload[],
  live?: Live,
): TranscriptItem[] {
  const messages = entries.flatMap((entry) =>
    (entry.model ?? []).map((message, index) => ({
      message,
      key: `${entry.id}:${index}`,
      notice: entry.kind === "eevee.notice",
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
        text: `${step.name} failed${step.output ? `\n${step.output}` : ""}`,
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
        at: result?.timestamp ?? at,
      },
      at,
    );
  }

  for (const { message, key, notice, data } of messages) {
    const text = extractContentText(message.content);
    const at = message.timestamp;
    if (notice) {
      if (text.trim()) {
        const { type, workerId } = asRecord(data);
        items.push({
          kind: "notice",
          key,
          text,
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
        items.push({ kind: "user", key, text, ...(images.length ? { images } : {}) });
    } else if (message.role === "assistant") {
      const calls = extractContentToolCalls(message.content);
      if (text.trim()) {
        if (!calls.length) finishGroup(!message.errorMessage);
        const rawModel = asRecord(message).model;
        const model = typeof rawModel === "string" ? rawModel : undefined;
        const durationMs =
          message.durationMs ??
          (at !== undefined && lastActivityAt !== undefined && at > lastActivityAt
            ? at - lastActivityAt
            : undefined);
        items.push({ kind: "assistant", key, text, model, durationMs });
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

  for (const call of live?.partialToolCalls ?? [])
    addCall(call.id, call.name, call.arguments, undefined, true);
  for (const slot of live?.activeTools ?? []) addCall(slot.callId, slot.name);
  finishGroup(
    false,
    Boolean(live?.busy || live?.activeTools.some((slot) => slot.status !== "done")),
  );
  if (live?.partialText.trim())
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
  return summarizeArguments(step.args);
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
    if (item.kind !== "worked") collect(item.text, item.key);
    else {
      collect("Worked", item.key, item.key);
      for (const step of item.steps) {
        collect(
          [step.name, toolSummary(step), toolDiff(step), step.output].join("\n"),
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
