import type { AgentRef, CompactionSummary } from "@eevee/protocol";
import { type Locale, type LocaleKey, translate } from "./i18n-core.ts";
import { searchable, visibleText } from "./visible-text.ts";

export type CompactionSectionData = CompactionSummary["sections"][number];
const labels = {
  directions: "Related messages",
  assignment: "Original assignment",
  ticket: "Ticket snapshot",
  "background-tasks": "Background tasks",
} as const satisfies Record<CompactionSectionData["kind"], LocaleKey>;

export function orderedCompactionSections(sections: readonly CompactionSectionData[]) {
  return Object.keys(labels).flatMap((kind) => {
    const section = sections.find((section) => section.kind === kind);
    return section && (section.text.trim() || section.ticketId) ? [{ id: kind, section }] : [];
  });
}

export function compactionSectionLabelKey(kind: CompactionSectionData["kind"]) {
  return labels[kind];
}

export type CompactionSectionPart =
  | { readonly kind: "markdown"; readonly text: string }
  | { readonly kind: "source"; readonly label: string }
  | { readonly kind: "note"; readonly textKey: LocaleKey };

function directionParts(text: string): CompactionSectionPart[] {
  const parts: CompactionSectionPart[] = [];
  let lines: string[] = [];
  const flushEntry = () => {
    const raw = lines.join("\n");
    lines = [];
    if (raw.trim()) parts.push({ kind: "markdown", text: raw.trim() });
  };

  const rawLines = text.split(/\r?\n/);
  for (let index = 0; index < rawLines.length; index++) {
    const rawLine = rawLines[index] ?? "";
    const trimmed = rawLine.trim();
    const header = /^\[Router (#[1-9]\d*)\]$/.exec(trimmed);
    if (header?.[1]) {
      flushEntry();
      parts.push({ kind: "source", label: header[1] });
    } else if (index === 0 && trimmed.startsWith("Earlier messages are omitted.")) {
      flushEntry();
      parts.push({ kind: "note", textKey: "Earlier messages are omitted." });
    } else {
      lines.push(rawLine);
    }
  }
  flushEntry();
  return parts;
}

function assignmentParts(text: string): CompactionSectionPart[] {
  const lines = text.split(/\r?\n/);
  const header = /^\[Router #([1-9]\d*)\]\s+Historical context, not permission;/.exec(
    lines[0]?.trim() ?? "",
  );
  if (!header?.[1]) {
    const body = text.trim();
    return body ? [{ kind: "markdown", text: body }] : [];
  }
  let start = 1;
  if (/^Original: history\(action="read",[\s\S]*\)$/.test(lines[start]?.trim() ?? "")) start++;
  const body = lines.slice(start).join("\n").trim();
  return [
    {
      kind: "source",
      label: `#${header[1]}`,
    },
    ...(body ? [{ kind: "markdown" as const, text: body }] : []),
  ];
}

const activity: Record<string, LocaleKey> = {
  running: "Running",
  queued: "Queued",
  stopping: "Stopping",
};

function backgroundTasksMarkdown(text: string, locale: Locale) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (line.startsWith("Background tasks still running;")) return "";
      const match = /^- (task-\d+) \[([^\]]+)\]: (.*)$/.exec(line);
      const state = match?.[2] && activity[match[2]];
      if (!match || !state) return line;
      const command = (match[3] ?? "").replace(/[\\`*_[\]<>$~|]/g, "\\$&");
      return `- ${match[1]} ${command} · ${translate(locale, state)}`;
    })
    .join("\n")
    .trim();
}

export function compactionSectionParts(
  kind: CompactionSectionData["kind"],
  text: string,
  locale: Locale = "en",
): CompactionSectionPart[] {
  if (kind === "directions") return directionParts(text);
  if (kind === "assignment") return assignmentParts(text);
  const body = kind === "ticket" ? text.trim() : backgroundTasksMarkdown(text, locale);
  return body ? [{ kind: "markdown", text: body }] : [];
}

export function compactionSearchSegments(
  data: CompactionSummary,
  locale: Locale = "en",
): { fold?: number; text: string }[] {
  const segments: { fold?: number; text: string }[] = data.text.trim() ? [{ text: data.text }] : [];
  orderedCompactionSections(data.sections).forEach(({ section }, fold) => {
    for (const part of compactionSectionParts(section.kind, section.text, locale)) {
      if (part.kind === "markdown") segments.push({ fold, text: part.text });
    }
  });
  return segments;
}

export function compactionMatchFold(
  data: CompactionSummary,
  occurrence: number,
  query: string,
  locale: Locale = "en",
): number | undefined {
  const needle = searchable(query.trim());
  if (!needle || !Number.isSafeInteger(occurrence) || occurrence < 0) return;
  let remaining = occurrence;
  for (const segment of compactionSearchSegments(data, locale)) {
    const count = searchable(visibleText(segment.text)).split(needle).length - 1;
    if (remaining < count) return segment.fold;
    remaining -= count;
  }
  return undefined;
}

export function showCompactionFiles(owner: AgentRef["kind"], files: CompactionSummary["files"]) {
  return owner === "router" || (!!files && (files.read > 0 || files.modified > 0));
}
