import {
  type GrepToolDetails,
  type MemoryRowDetail,
  type MemoryRowKind,
  parseMemorySearchToolDetails,
  parseMemoryZoomToolDetails,
  parseTicketToolDetails,
  type TicketId,
  type TicketRecord,
  type TicketToolDetails,
} from "@eevee/protocol";
import { shortPath } from "../format.ts";
import { isRecord } from "../object.ts";
import type { ParsedMemoryRow } from "./compaction.ts";
import type { DiffLine, ToolStep } from "./types.ts";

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
    readonly line: number;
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

export type TicketSnapshot = {
  readonly ticketId: TicketId;
  readonly title: string;
  readonly status: string;
  readonly metaLines: readonly string[];
  readonly bodyMarkdown: string;
};

export type ParsedMemoryView =
  | {
      readonly mode: "leaf";
      readonly span: string;
      readonly kind: MemoryRowKind;
      readonly timestamp?: string;
      readonly body: string;
    }
  | {
      readonly mode: "rows";
      readonly rows: readonly ParsedMemoryRow[];
      readonly nextBefore?: number;
    };

function formatMemoryTimestamp(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  try {
    return new Date(ms).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return undefined;
  }
}

export function groupGrepMatches(details: GrepToolDetails): readonly GrepFileGroup[] {
  const groups = new Map<string, { line: number; text: string; context?: boolean }[]>();
  for (const match of details.matches) {
    const list = groups.get(match.file) ?? [];
    list.push({
      line: match.line,
      text: match.text,
      ...(match.context ? { context: true } : {}),
    });
    groups.set(match.file, list);
  }
  return [...groups.entries()].map(([file, matches]) => ({ file, matches }));
}

export function ticketRecordFromDetails(
  details: TicketToolDetails | undefined,
): TicketRecord | undefined {
  return details?.ticket ?? details?.view?.ticket;
}

export function todoEntriesFromStep(
  step: Pick<ToolStep, "details" | "arguments">,
): readonly TodoChecklistEntry[] {
  const ticket = ticketRecordFromDetails(parseTicketToolDetails(step.details));
  if (ticket) {
    return ticket.todos.map((item) => ({
      id: item.id,
      content: item.content,
      status: item.status,
    }));
  }

  const ops = Array.isArray(step.arguments.ops)
    ? step.arguments.ops
    : Array.isArray(step.arguments.todos)
      ? step.arguments.todos
      : [];
  const entries: TodoChecklistEntry[] = [];
  for (const op of ops) {
    if (!isRecord(op)) continue;
    const id = typeof op.id === "string" ? op.id : undefined;
    if (op.op === "remove") {
      if (id) entries.push({ id, content: id, status: "removed" });
      continue;
    }
    const content = typeof op.content === "string" ? op.content.trim() : undefined;
    const status: TodoChecklistEntry["status"] =
      op.status === "completed" || op.status === "in_progress" ? op.status : "pending";
    if (content) entries.push({ ...(id ? { id } : {}), content, status });
    else if (id) entries.push({ id, content: id, status });
  }
  return entries;
}

export function ticketSnapshotFromDetails(details: unknown): TicketSnapshot | undefined {
  const parsed = parseTicketToolDetails(details);
  const ticket = ticketRecordFromDetails(parsed);
  if (!ticket) return undefined;

  const status = parsed?.view?.displayStatus ?? `${ticket.status} (r${ticket.revision})`;
  const metaLines: string[] = [];
  if (ticket.sourceTicketId) metaLines.push(`@${ticket.sourceTicketId}`);
  if (ticket.execution?.cwd) metaLines.push(shortPath(ticket.execution.cwd));
  if (ticket.note) metaLines.push(ticket.note);

  return {
    ticketId: ticket.id,
    title: ticket.title,
    status,
    metaLines,
    bodyMarkdown: ticket.body.trim(),
  };
}

function memoryRowsFromDetails(
  rows: readonly MemoryRowDetail[],
  prefix: string,
): readonly ParsedMemoryRow[] {
  return rows.map((row, index) => {
    const timestamp = formatMemoryTimestamp(row.at);
    return {
      id: `${prefix}:${row.span}:${index}`,
      span: row.span,
      start: row.start,
      size: row.size,
      ...(row.kind ? { kind: row.kind } : {}),
      ...(row.pending ? { pending: true } : {}),
      ...(timestamp ? { timestamp } : {}),
      summaryText: row.text,
      fullText: row.text,
    };
  });
}

export function memoryViewFromDetails(details: unknown): ParsedMemoryView | undefined {
  const zoom = parseMemoryZoomToolDetails(details);
  if (zoom) {
    if (zoom.mode === "leaf") {
      const timestamp = formatMemoryTimestamp(zoom.at);
      return {
        mode: "leaf",
        span: zoom.span,
        kind: zoom.leafKind,
        ...(timestamp ? { timestamp } : {}),
        body: zoom.text,
      };
    }
    return { mode: "rows", rows: memoryRowsFromDetails(zoom.rows, "zoom") };
  }

  const search = parseMemorySearchToolDetails(details);
  if (search) {
    return {
      mode: "rows",
      rows: memoryRowsFromDetails(search.hits, "search"),
      ...(search.nextBefore !== undefined ? { nextBefore: search.nextBefore } : {}),
    };
  }
  return undefined;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

export function parseUnifiedPatch(patch: string): readonly UnifiedDiffRow[] {
  const rows: UnifiedDiffRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const rawLine of patch.replace(/\r\n/g, "\n").split("\n")) {
    if (
      !inHunk &&
      (rawLine.startsWith("Index:") ||
        rawLine.startsWith("===") ||
        rawLine.startsWith("--- ") ||
        rawLine.startsWith("+++ "))
    ) {
      continue;
    }
    const hunkMatch = rawLine.match(HUNK_HEADER_RE);
    if (hunkMatch?.[1] && hunkMatch[2]) {
      oldLine = Number.parseInt(hunkMatch[1], 10);
      newLine = Number.parseInt(hunkMatch[2], 10);
      inHunk = true;
      rows.push({ kind: "hunk", header: rawLine });
      continue;
    }
    if (!inHunk || rawLine.startsWith("\\ No newline")) continue;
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
  return lines.map((line) => {
    if (line.k === "add") {
      return {
        kind: "add",
        ...(firstChangedLine !== undefined ? { newLine: newLine++ } : {}),
        text: line.text,
      };
    }
    if (line.k === "del") {
      return {
        kind: "del",
        ...(firstChangedLine !== undefined ? { oldLine: oldLine++ } : {}),
        text: line.text,
      };
    }
    return {
      kind: "ctx",
      ...(firstChangedLine !== undefined ? { oldLine: oldLine++, newLine: newLine++ } : {}),
      text: line.text,
    };
  });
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
  let currentTitle: string | undefined;
  let buffer: string[] = [];

  const flush = () => {
    const content = buffer.join("\n").trim();
    if (content.length > 0) {
      sections.push({ kind: "text", ...(currentTitle ? { title: currentTitle } : {}), content });
    }
    buffer = [];
  };

  for (const line of body.split("\n")) {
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
