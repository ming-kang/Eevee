import type { MemoryRowKind } from "@eevee/protocol";

export type { MemoryRowKind };

export type ParsedMemoryRow = {
  readonly id: string;
  readonly span?: string;
  readonly start?: number;
  readonly size?: number;
  readonly kind?: MemoryRowKind;
  readonly toolName?: string;
  readonly toolError?: boolean;
  readonly toolCalls?: readonly string[];
  readonly pending?: boolean;
  readonly timestamp?: string;
  readonly summaryText: string;
  readonly fullText: string;
};

export type ParsedCompactionSummary = {
  readonly forest?: {
    readonly rows: readonly ParsedMemoryRow[];
    readonly totalMessages: number;
    readonly mergedCount: number;
    readonly leafCount: number;
  };
  readonly trailingText?: string;
  readonly raw: string;
};

const COMPACTION_ENVELOPE_RE =
  /^(?:The conversation history before this point was compacted into the following summary:\s*)?<summary>\n?([\s\S]*?)\n?<\/summary>\s*$/;
const MEMORY_BLOCK_RE = /(?:^|\n)<memory>\n([\s\S]*?)\n<\/memory>(?:\n|$)/;
const MEMORY_SPAN_RE = /^(\d+)\+(\d+)[|\s]+([\s\S]*)$/;
const MEMORY_PENDING_RE = /^\(not summarized yet:\s*zoom it\)\s*/i;
const MEMORY_ROLE_PREFIX_RE = /^(user|assistant|tool):\s*([\s\S]*)$/;
const MEMORY_TOOL_RESULT_RE = /^([A-Za-z][A-Za-z0-9_.:/-]*)(\s+\(error\))?:\s*([\s\S]*)$/;
const MEMORY_CALL_MARKER_RE = /(?:^|\s)→\s+([A-Za-z][A-Za-z0-9_.:/-]*)(?=\s*\{|\s*$)/g;
const JSON_STRING_FIELD_RE = /"([A-Za-z0-9_]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;

function clipOneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function extractJsonStringFields(slice: string): Record<string, string> {
  const fields: Record<string, string> = {};
  JSON_STRING_FIELD_RE.lastIndex = 0;
  let match = JSON_STRING_FIELD_RE.exec(slice);
  while (match !== null) {
    const key = match[1];
    const raw = match[2];
    if (key && raw !== undefined && !(key in fields)) {
      try {
        fields[key] = JSON.parse(`"${raw}"`) as string;
      } catch {
        fields[key] = raw;
      }
    }
    match = JSON_STRING_FIELD_RE.exec(slice);
  }
  return fields;
}

function summarizeAssistantMemoryCalls(
  text: string,
): { readonly prose: string; readonly calls: readonly string[] } | undefined {
  if (!text.includes("→")) return undefined;
  const matches: { index: number; end: number; name: string }[] = [];
  MEMORY_CALL_MARKER_RE.lastIndex = 0;
  let match = MEMORY_CALL_MARKER_RE.exec(text);
  while (match !== null) {
    if (match[1]) {
      matches.push({ index: match.index, end: match.index + match[0].length, name: match[1] });
    }
    match = MEMORY_CALL_MARKER_RE.exec(text);
  }
  const first = matches[0];
  if (!first) return undefined;

  const prose = text.slice(0, first.index).trim();
  if (matches.length === 1) {
    const fields = extractJsonStringFields(text.slice(first.end).trim());
    const action = fields.action;
    const detail = fields.title ?? fields.path ?? fields.pattern ?? fields.query ?? fields.command;
    const label = action ? `${first.name}(${action})` : first.name;
    return { prose, calls: [detail ? `${label} ${clipOneLine(detail, 64)}` : label] };
  }

  const counts = new Map<string, number>();
  for (const hit of matches) {
    counts.set(hit.name, (counts.get(hit.name) ?? 0) + 1);
  }
  return {
    prose,
    calls: [...counts.entries()].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)),
  };
}

function parseCompactionMemoryLine(rawLine: string, fallbackId: string): ParsedMemoryRow {
  const line = rawLine.trim();
  const spanMatch = line.match(MEMORY_SPAN_RE);
  if (!spanMatch?.[1] || !spanMatch[2]) {
    return { id: fallbackId, summaryText: line, fullText: line };
  }

  const start = Number.parseInt(spanMatch[1], 10);
  const size = Number.parseInt(spanMatch[2], 10);
  const span = `${spanMatch[1]}+${spanMatch[2]}`;
  const rawPayload = (spanMatch[3] ?? "").trim();

  let payload = rawPayload;
  let pending = false;
  if (MEMORY_PENDING_RE.test(payload)) {
    pending = true;
    payload = payload.replace(MEMORY_PENDING_RE, "").trim();
  }

  let kind: MemoryRowKind | undefined;
  let body = payload;
  const roleMatch = payload.match(MEMORY_ROLE_PREFIX_RE);
  if (roleMatch?.[1]) {
    kind = roleMatch[1] as MemoryRowKind;
    body = (roleMatch[2] ?? "").trim();
  }

  let toolName: string | undefined;
  let toolError = false;
  let toolCalls: readonly string[] | undefined;
  let summaryText = body;

  if (kind === "tool") {
    const toolMatch = body.match(MEMORY_TOOL_RESULT_RE);
    if (toolMatch?.[1]) {
      toolName = toolMatch[1];
      toolError = Boolean(toolMatch[2]);
      summaryText = (toolMatch[3] ?? "").trim();
    }
  } else if (kind === "assistant") {
    const parsedCalls = summarizeAssistantMemoryCalls(body);
    if (parsedCalls) {
      summaryText = parsedCalls.prose;
      toolCalls = parsedCalls.calls;
    }
  }

  return {
    id: `${span}:${fallbackId}`,
    span,
    start,
    size,
    ...(kind ? { kind } : {}),
    ...(toolName ? { toolName } : {}),
    ...(toolError ? { toolError: true } : {}),
    ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    ...(pending ? { pending: true } : {}),
    summaryText,
    fullText: body || rawPayload,
  };
}

export function parseCompactionSummary(summary: string): ParsedCompactionSummary {
  const normalized = summary.replace(/\r\n/g, "\n").trim();
  const unwrapped = normalized.match(COMPACTION_ENVELOPE_RE)?.[1]?.trim() ?? normalized;
  const match = unwrapped.match(MEMORY_BLOCK_RE);
  const block = match?.[1];
  if (block === undefined) {
    return { raw: unwrapped };
  }

  const rows = block
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => parseCompactionMemoryLine(line, `r${index}`));

  let totalMessages = 0;
  let mergedCount = 0;
  let leafCount = 0;
  for (const row of rows) {
    const size = row.size ?? 1;
    totalMessages += size;
    if (size > 1) mergedCount += 1;
    else leafCount += 1;
  }

  const before = unwrapped.slice(0, match?.index ?? 0).trim();
  const after = unwrapped.slice((match?.index ?? 0) + (match?.[0].length ?? 0)).trim();
  const trailingText = [before, after].filter(Boolean).join("\n\n") || undefined;

  return {
    forest: { rows, totalMessages, mergedCount, leafCount },
    ...(trailingText ? { trailingText } : {}),
    raw: unwrapped,
  };
}
