import { shortPath } from "../format.ts";
import { t } from "../i18n.ts";
import { isRecord } from "../object.ts";
import type { DiffLine, NestedToolCallView, ToolStep } from "./types.ts";

export type ToolCategory =
  | "read"
  | "search"
  | "list"
  | "edit"
  | "shell"
  | "codemode"
  | "tasks"
  | "ticket"
  | "inbox"
  | "memory"
  | "mcp"
  | "generic";

export type ToolHeadline = {
  readonly category: ToolCategory;
  readonly verb: string;
  readonly target?: string;
  readonly targetTooltip?: string;
  readonly secondary?: string;
  readonly namespace?: string;
  readonly meta?: {
    readonly text: string;
    readonly tone?: "neutral" | "info" | "positive" | "warning" | "danger";
  };
};

export type UnifiedDiffRow =
  | { readonly kind: "hunk"; readonly header: string }
  | {
      readonly kind: "ctx" | "add" | "del";
      readonly oldLine?: number;
      readonly newLine?: number;
      readonly text: string;
    };

export type GrepFileGroup = {
  readonly file: string;
  readonly matches: readonly {
    readonly line?: number;
    readonly text: string;
    readonly context?: boolean;
  }[];
};

export type CodemodeOutputSection = {
  readonly kind: "text" | "console";
  readonly title?: string;
  readonly content: string;
};

export type TodoChecklistEntry = {
  readonly id?: string;
  readonly content: string;
  readonly status: "pending" | "in_progress" | "completed" | "removed";
};

function strArg(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function numArg(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function oneLine(text: string, max = 72): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1) || normalized;
}

export function parseMcpToolName(
  name: string,
  explicitNamespace?: string,
): { readonly namespace?: string; readonly toolName: string } {
  if (explicitNamespace && explicitNamespace.trim().length > 0) {
    return { namespace: explicitNamespace.trim(), toolName: name };
  }
  const doubleIdx = name.indexOf("__");
  if (doubleIdx > 0 && doubleIdx < name.length - 2) {
    return { namespace: name.slice(0, doubleIdx), toolName: name.slice(doubleIdx + 2) };
  }
  const slashIdx = name.indexOf("/");
  if (slashIdx > 0 && slashIdx < name.length - 1) {
    return { namespace: name.slice(0, slashIdx), toolName: name.slice(slashIdx + 1) };
  }
  return { toolName: name };
}

export function classifyTool(
  name: string,
  args: Record<string, unknown>,
  namespace?: string,
): ToolCategory {
  const lower = name.toLowerCase();
  if (lower === "read") return "read";
  if (lower === "grep" || lower === "find" || lower === "tool_search") return "search";
  if (lower === "ls") return "list";
  if (lower === "edit" || lower === "write") return "edit";
  if (lower === "bash" || lower === "powershell") return "shell";
  if (lower === "codemode") return "codemode";
  if (lower === "tasks") return "tasks";
  if (lower === "ticket") return "ticket";
  if (lower === "ask_user" || lower === "request_review" || lower === "inbox") return "inbox";
  if (lower === "zoom" || lower === "search") return "memory";
  if (namespace || parseMcpToolName(name).namespace) return "mcp";
  void args;
  return "generic";
}

function countNonEmptyLines(text: string | undefined): number {
  if (!text) return 0;
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length > 0) count += 1;
  }
  return count;
}

export function formatLineRange(
  offset: number | undefined,
  limit: number | undefined,
): string | undefined {
  if (offset === undefined && limit === undefined) return undefined;
  const start = offset !== undefined && offset > 0 ? Math.floor(offset) : 1;
  if (limit !== undefined && limit > 0) {
    return `:${start}-${start + Math.floor(limit) - 1}`;
  }
  return offset !== undefined && offset > 0 ? `:${start}+` : undefined;
}

export function summarizeCodemodeCalls(calls: readonly NestedToolCallView[]): string | undefined {
  if (calls.length === 0) return undefined;
  const running = calls.find((c) => c.status === "running");
  if (running) {
    const sub = describeNestedCall(running);
    return sub.target ? `${sub.verb} ${sub.target}` : sub.verb;
  }
  const counts = new Map<string, number>();
  for (const call of calls) {
    counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
  return top.join(" · ");
}

export function describeNestedCall(call: NestedToolCallView): {
  readonly verb: string;
  readonly target?: string;
} {
  const args = call.arguments ?? {};
  const live = call.status === "running";
  const headline = describeToolStep({
    id: call.id,
    name: call.name,
    label: call.name,
    arguments: args,
    status: live ? "running" : call.status === "error" ? "error" : "done",
  });
  return {
    verb: headline.verb,
    ...(headline.target
      ? { target: headline.target }
      : call.argsText
        ? { target: oneLine(call.argsText, 54) }
        : {}),
  };
}

export function describeToolStep(step: ToolStep): ToolHeadline {
  const args = step.arguments;
  const live =
    step.status === "running" ||
    step.status === "pending" ||
    step.status === "sleeping" ||
    step.status === "waiting";
  const category = classifyTool(step.name, args, step.namespace);
  const output = step.outputText ?? step.streamingOutput ?? "";

  switch (category) {
    case "read": {
      const path = strArg(args, "path") ?? strArg(args, "file_path");
      const range = formatLineRange(numArg(args, "offset"), numArg(args, "limit"));
      const hasImage = (step.images?.length ?? 0) > 0;
      const lineCount = !live && !hasImage && output ? output.split(/\r?\n/).length : 0;
      const truncated =
        isRecord(step.details) &&
        isRecord(step.details.truncation) &&
        step.details.truncation.truncated === true;
      return {
        category,
        verb: t(live ? "transcript.tool.read.run" : "transcript.tool.read.done"),
        ...(path ? { target: shortPath(path), targetTooltip: path } : {}),
        ...(range ? { secondary: range } : {}),
        ...(!live && step.status !== "error"
          ? hasImage
            ? { meta: { text: t("transcript.tool.meta.image"), tone: "info" } }
            : truncated
              ? { meta: { text: t("transcript.tool.meta.truncated"), tone: "warning" } }
              : lineCount > 0
                ? { meta: { text: t("transcript.tool.meta.lines", { count: lineCount }) } }
                : {}
          : {}),
      };
    }

    case "search": {
      if (step.name.toLowerCase() === "tool_search") {
        const query = strArg(args, "query") ?? strArg(args, "pattern");
        return {
          category,
          verb: t(live ? "transcript.tool.searchTools.run" : "transcript.tool.searchTools.done"),
          ...(query ? { target: oneLine(query, 56) } : {}),
        };
      }
      if (step.name.toLowerCase() === "find") {
        const pattern = strArg(args, "pattern");
        const dir = strArg(args, "path");
        const count =
          !live && output && !/no files found/i.test(output) ? countNonEmptyLines(output) : 0;
        return {
          category,
          verb: t(live ? "transcript.tool.find.run" : "transcript.tool.find.done"),
          ...(pattern ? { target: oneLine(pattern, 52) } : {}),
          ...(dir && dir !== "." ? { secondary: shortPath(dir), targetTooltip: dir } : {}),
          ...(!live && step.status !== "error"
            ? {
                meta: {
                  text:
                    count > 0
                      ? t("transcript.tool.meta.files", { count })
                      : t("transcript.tool.meta.noMatches"),
                },
              }
            : {}),
        };
      }
      const pattern = strArg(args, "pattern") ?? strArg(args, "query");
      const targetPath = strArg(args, "path");
      const glob = strArg(args, "glob");
      const groups = !live && output ? parseGrepOutput(output) : [];
      const totalHits = groups.reduce(
        (acc, g) => acc + g.matches.filter((m) => !m.context).length,
        0,
      );
      const scopeParts: string[] = [];
      if (targetPath && targetPath !== ".") scopeParts.push(shortPath(targetPath));
      if (glob) scopeParts.push(glob);
      return {
        category,
        verb: t(live ? "transcript.tool.grep.run" : "transcript.tool.grep.done"),
        ...(pattern ? { target: oneLine(pattern, 48) } : {}),
        ...(scopeParts.length > 0 ? { secondary: scopeParts.join(" · ") } : {}),
        ...(targetPath ? { targetTooltip: targetPath } : {}),
        ...(!live && step.status !== "error"
          ? {
              meta: {
                text:
                  totalHits > 0
                    ? t("transcript.tool.meta.matches", { count: totalHits })
                    : t("transcript.tool.meta.noMatches"),
              },
            }
          : {}),
      };
    }

    case "list": {
      const dir = strArg(args, "path") ?? ".";
      const count = !live && output ? countNonEmptyLines(output) : 0;
      return {
        category,
        verb: t(live ? "transcript.tool.ls.run" : "transcript.tool.ls.done"),
        target: dir === "." ? "." : shortPath(dir),
        ...(dir !== "." ? { targetTooltip: dir } : {}),
        ...(!live && step.status !== "error" && count > 0
          ? { meta: { text: t("transcript.tool.meta.items", { count }) } }
          : {}),
      };
    }

    case "codemode": {
      const calls = step.nestedCalls ?? [];
      const summary = summarizeCodemodeCalls(calls);
      const failedCount = calls.filter((c) => c.status === "error").length;
      return {
        category,
        verb: t(live ? "transcript.tool.codemode.run" : "transcript.tool.codemode.done"),
        ...(summary ? { target: summary } : {}),
        ...(calls.length > 0
          ? {
              meta: {
                text:
                  failedCount > 0
                    ? t("transcript.tool.meta.callsFailed", {
                        count: calls.length,
                        failed: failedCount,
                      })
                    : t("transcript.tool.meta.calls", { count: calls.length }),
                ...(failedCount > 0 ? { tone: "danger" as const } : {}),
              },
            }
          : {}),
      };
    }

    case "tasks": {
      const action = strArg(args, "action") ?? "list";
      const taskId = strArg(args, "taskId");
      const verbKey =
        action === "read"
          ? live
            ? "transcript.tool.tasksRead.run"
            : "transcript.tool.tasksRead.done"
          : action === "kill"
            ? live
              ? "transcript.tool.tasksKill.run"
              : "transcript.tool.tasksKill.done"
            : live
              ? "transcript.tool.tasksList.run"
              : "transcript.tool.tasksList.done";
      const filter = strArg(args, "filter");
      return {
        category,
        verb: t(verbKey),
        ...(taskId ? { target: taskId } : {}),
        ...(filter ? { secondary: oneLine(filter, 36) } : {}),
      };
    }

    case "ticket": {
      const action = strArg(args, "action") ?? "read";
      if (action === "todos") {
        const parsed = parseTodoChecklist(output, args);
        const total = parsed.length;
        const completed = parsed.filter((item) => item.status === "completed").length;
        return {
          category,
          verb: t(live ? "transcript.tool.todos.run" : "transcript.tool.todos.done"),
          ...(!live && total > 0
            ? {
                meta: {
                  text: `${completed}/${total}`,
                  tone: completed === total ? "positive" : "info",
                },
              }
            : {}),
        };
      }
      const targetId = strArg(args, "ticketId");
      return {
        category,
        verb: t(live ? "transcript.tool.ticketRead.run" : "transcript.tool.ticketRead.done"),
        ...(targetId ? { target: targetId } : {}),
      };
    }

    case "memory": {
      if (step.name.toLowerCase() === "zoom") {
        const id = numArg(args, "id");
        const n = numArg(args, "n") ?? 1;
        const span = id !== undefined ? `${id}+${n}` : undefined;
        return {
          category,
          verb: t(live ? "transcript.tool.memoryZoom.run" : "transcript.tool.memoryZoom.done"),
          ...(span ? { target: span } : {}),
        };
      }
      const query = strArg(args, "query");
      const hitCount = !live && output ? countMemoryHits(output) : 0;
      return {
        category,
        verb: t(live ? "transcript.tool.memorySearch.run" : "transcript.tool.memorySearch.done"),
        ...(query ? { target: oneLine(query, 48) } : {}),
        ...(!live && step.status !== "error"
          ? {
              meta: {
                text:
                  hitCount > 0
                    ? t("transcript.tool.meta.matches", { count: hitCount })
                    : t("transcript.tool.meta.noMatches"),
              },
            }
          : {}),
      };
    }

    case "mcp": {
      const parsed = parseMcpToolName(step.name, step.namespace);
      const detail = step.label !== step.name ? oneLine(step.label, 52) : undefined;
      return {
        category,
        verb: parsed.toolName,
        ...(parsed.namespace ? { namespace: parsed.namespace } : {}),
        ...(detail ? { target: detail } : {}),
      };
    }

    default: {
      const detail = step.label !== step.name ? oneLine(step.label, 56) : undefined;
      return {
        category,
        verb: step.name,
        ...(detail ? { target: detail } : {}),
      };
    }
  }
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

export function parseUnifiedPatch(patch: string): readonly UnifiedDiffRow[] {
  const rows: UnifiedDiffRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const rawLine of patch.replace(/\r\n/g, "\n").split("\n")) {
    if (!inHunk) {
      if (
        rawLine.startsWith("Index:") ||
        rawLine.startsWith("===") ||
        rawLine.startsWith("--- ") ||
        rawLine.startsWith("+++ ")
      ) {
        continue;
      }
    }
    const hunkMatch = rawLine.match(HUNK_HEADER_RE);
    if (hunkMatch?.[1] && hunkMatch[2]) {
      oldLine = Number.parseInt(hunkMatch[1], 10);
      newLine = Number.parseInt(hunkMatch[2], 10);
      inHunk = true;
      rows.push({ kind: "hunk", header: rawLine });
      continue;
    }
    if (!inHunk) continue;
    if (rawLine.startsWith("\\ No newline")) continue;
    if (rawLine.startsWith("+")) {
      rows.push({ kind: "add", newLine, text: rawLine.slice(1) });
      newLine += 1;
    } else if (rawLine.startsWith("-")) {
      rows.push({ kind: "del", oldLine, text: rawLine.slice(1) });
      oldLine += 1;
    } else if (rawLine.startsWith(" ")) {
      rows.push({ kind: "ctx", oldLine, newLine, text: rawLine.slice(1) });
      oldLine += 1;
      newLine += 1;
    }
  }
  return rows;
}

export function diffLinesToUnifiedRows(
  lines: readonly DiffLine[],
  firstChangedLine?: number,
): readonly UnifiedDiffRow[] {
  let oldLine = firstChangedLine ?? 1;
  let newLine = firstChangedLine ?? 1;
  const rows: UnifiedDiffRow[] = [];
  for (const line of lines) {
    if (line.k === "add") {
      rows.push({
        kind: "add",
        ...(firstChangedLine !== undefined ? { newLine } : {}),
        text: line.text,
      });
      newLine += 1;
    } else if (line.k === "del") {
      rows.push({
        kind: "del",
        ...(firstChangedLine !== undefined ? { oldLine } : {}),
        text: line.text,
      });
      oldLine += 1;
    } else {
      rows.push({
        kind: "ctx",
        ...(firstChangedLine !== undefined ? { oldLine, newLine } : {}),
        text: line.text,
      });
      oldLine += 1;
      newLine += 1;
    }
  }
  return rows;
}

const GREP_MATCH_LINE_RE = /^(.+?):(\d+):(.*)$/;
const GREP_CTX_LINE_RE = /^(.+?)-(\d+)-(.*)$/;

export function parseGrepOutput(text: string): readonly GrepFileGroup[] {
  if (!text.trim() || /^no matches found/i.test(text.trim())) return [];
  const groups = new Map<string, { line?: number; text: string; context?: boolean }[]>();
  for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
    if (!rawLine || rawLine === "--") continue;
    const match = rawLine.match(GREP_MATCH_LINE_RE);
    if (match?.[1] && match[2] !== undefined && match[3] !== undefined) {
      const file = match[1];
      const list = groups.get(file) ?? [];
      list.push({ line: Number.parseInt(match[2], 10), text: match[3] });
      groups.set(file, list);
      continue;
    }
    const ctxMatch = rawLine.match(GREP_CTX_LINE_RE);
    if (ctxMatch?.[1] && ctxMatch[2] !== undefined && ctxMatch[3] !== undefined) {
      const file = ctxMatch[1];
      const list = groups.get(file) ?? [];
      list.push({ line: Number.parseInt(ctxMatch[2], 10), text: ctxMatch[3], context: true });
      groups.set(file, list);
    }
  }
  return [...groups.entries()].map(([file, matches]) => ({ file, matches }));
}

const CODEMODE_CONSOLE_RE = /<console_output>\n?([\s\S]*?)\n?<\/console_output>\s*$/;
const CODEMODE_SECTION_RE = /^==> (text \d+\/\d+) <==$/;

export function parseCodemodeOutput(raw: string): readonly CodemodeOutputSection[] {
  if (!raw.trim()) return [];
  let body = raw.replace(/\r\n/g, "\n");
  let consoleText: string | undefined;
  const consoleMatch = body.match(CODEMODE_CONSOLE_RE);
  if (consoleMatch?.[1] !== undefined) {
    consoleText = consoleMatch[1].trimEnd();
    body = body.slice(0, consoleMatch.index).trimEnd();
  }

  const sections: CodemodeOutputSection[] = [];
  const lines = body.split("\n");
  let currentTitle: string | undefined;
  let buffer: string[] = [];

  const flush = () => {
    const content = buffer.join("\n").trim();
    if (content.length > 0) {
      sections.push({
        kind: "text",
        ...(currentTitle ? { title: currentTitle } : {}),
        content,
      });
    }
    buffer = [];
  };

  for (const line of lines) {
    const header = line.match(CODEMODE_SECTION_RE);
    if (header?.[1]) {
      flush();
      currentTitle = header[1];
      continue;
    }
    buffer.push(line);
  }
  flush();

  if (consoleText && consoleText.length > 0) {
    sections.push({ kind: "console", content: consoleText });
  }
  return sections;
}

const TODO_LINE_RE =
  /^- \[([ x~-])\]\s+(?:`([^`]+)`\s+)?(.+?)(?:\s+\((pending|in_progress|completed)\))?$/;

export function parseTodoChecklist(
  output: string,
  args: Record<string, unknown>,
): readonly TodoChecklistEntry[] {
  const entries: TodoChecklistEntry[] = [];
  for (const line of output.replace(/\r\n/g, "\n").split("\n")) {
    const m = line.trim().match(TODO_LINE_RE);
    if (!m?.[1] || !m[3]) continue;
    const mark = m[1];
    const explicitStatus = m[4];
    const status: TodoChecklistEntry["status"] =
      explicitStatus === "completed" || mark === "x"
        ? "completed"
        : explicitStatus === "in_progress" || mark === "~"
          ? "in_progress"
          : "pending";
    entries.push({
      ...(m[2] ? { id: m[2] } : {}),
      content: m[3].trim(),
      status,
    });
  }
  if (entries.length > 0) return entries;

  const ops = Array.isArray(args.ops) ? args.ops : Array.isArray(args.todos) ? args.todos : [];
  for (const op of ops) {
    if (!isRecord(op)) continue;
    const content = typeof op.content === "string" ? op.content.trim() : undefined;
    const opKind = typeof op.op === "string" ? op.op : undefined;
    if (opKind === "remove") {
      const id = typeof op.id === "string" ? op.id : "";
      if (id) entries.push({ id, content: id, status: "removed" });
      continue;
    }
    const statusRaw = typeof op.status === "string" ? op.status : "pending";
    const status: TodoChecklistEntry["status"] =
      statusRaw === "completed"
        ? "completed"
        : statusRaw === "in_progress"
          ? "in_progress"
          : "pending";
    if (content) {
      entries.push({
        ...(typeof op.id === "string" ? { id: op.id } : {}),
        content,
        status,
      });
    } else if (typeof op.id === "string") {
      entries.push({ id: op.id, content: op.id, status });
    }
  }
  return entries;
}

export type ParsedTicketSnapshot = {
  readonly ticketId: string;
  readonly title: string;
  readonly status?: string;
  readonly metaLines: readonly string[];
  readonly bodyMarkdown: string;
};

const TICKET_ACK_PREFIX_RE =
  /^(?:Created(?:\s+draft)?\s+ticket|Updated\s+ticket)\s+ticket-[a-z0-9]{6}\b[^\n]*\n+/i;
const TICKET_HEADER_LINE_RE = /^#\s+Ticket\s+(ticket-[a-z0-9]{6})\s*:\s*([^\n]+)$/i;
const TICKET_META_LINE_RE =
  /^(Status|Display status|Activity|Forked from|Note|Workspace|Epoch)\s*:\s*(.+)$/i;

export function parseTicketSnapshot(text: string): ParsedTicketSnapshot | undefined {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return undefined;
  const withoutAck = normalized.replace(TICKET_ACK_PREFIX_RE, "");
  const lines = withoutAck.split("\n");
  const headMatch = lines[0]?.trim().match(TICKET_HEADER_LINE_RE);
  if (!headMatch?.[1] || !headMatch[2]) return undefined;

  let idx = 1;
  let status: string | undefined;
  const metaLines: string[] = [];

  while (idx < lines.length) {
    const trimmed = (lines[idx] ?? "").trim();
    if (trimmed === "") {
      idx += 1;
      continue;
    }
    const metaMatch = trimmed.match(TICKET_META_LINE_RE);
    if (!metaMatch?.[1] || !metaMatch[2]) break;
    if (metaMatch[1].toLowerCase() === "status" && status === undefined) {
      status = metaMatch[2].trim();
    } else {
      metaLines.push(`${metaMatch[1]}: ${metaMatch[2].trim()}`);
    }
    idx += 1;
  }

  const bodyMarkdown = lines.slice(idx).join("\n").trim();
  return {
    ticketId: headMatch[1],
    title: headMatch[2].trim(),
    ...(status ? { status } : {}),
    metaLines,
    bodyMarkdown,
  };
}

function countMemoryHits(output: string): number {
  let count = 0;
  for (const line of output.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\d+\+\d+\b/.test(line.trim()) || /^-\s+#?\d+/.test(line.trim())) {
      count += 1;
    }
  }
  return count;
}
