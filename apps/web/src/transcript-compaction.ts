import { type CompactionSummary, splitAnnotations } from "@eevee/protocol";
import { type Locale, type LocaleKey, translate } from "./i18n-core.ts";
import { searchable, visibleText } from "./visible-text.ts";

export type CompactionSectionData = CompactionSummary["sections"][number];
const labels = {
  directions: "Related messages",
  assignment: "Original assignment",
  ticket: "Ticket snapshot",
  opening: "Work snapshot",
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
  | { readonly kind: "quote"; readonly text: string }
  | {
      readonly kind: "source";
      readonly label: string;
      readonly labelKey: LocaleKey;
      readonly entryId?: number;
    }
  | { readonly kind: "note"; readonly textKey: LocaleKey };

export function compactionPartMarkdown(part: CompactionSectionPart): string | undefined {
  if (part.kind === "markdown") return part.text;
  if (part.kind === "quote") return `> ${part.text.replaceAll("\n", "\n> ")}`;
  return undefined;
}

function safeEntryId(raw: string): number | undefined {
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function directionHeader(line: string, canJump: boolean): CompactionSectionPart | undefined {
  const mRef = /^\[(User|Router) eevee:m-([1-9]\d*)\]$/.exec(line);
  if (mRef?.[1] && mRef[2]) {
    const entryId = canJump ? safeEntryId(mRef[2]) : undefined;
    return {
      kind: "source",
      labelKey: mRef[1] === "User" ? "User" : "Router",
      label: `m-${mRef[2]}`,
      ...(entryId !== undefined ? { entryId } : {}),
    };
  }
  const numberRef = /^\[(User|Router) #([1-9]\d*)\]$/.exec(line);
  if (numberRef?.[1] && numberRef[2])
    return {
      kind: "source",
      labelKey: numberRef[1] === "User" ? "User" : "Router",
      label: `#${numberRef[2]}`,
    };
  const answer = /^\[User answer ([^\];]+?)(?:;[^\]]*)?\]$/.exec(line);
  if (answer?.[1]) return { kind: "source", labelKey: "User answer", label: answer[1] };
  const ticket = /^\[Ticket notice ([^\]\n]+)\]$/.exec(line);
  if (ticket?.[1]) return { kind: "source", labelKey: "Ticket notice", label: ticket[1] };
  return undefined;
}

function originalBodyParts(text: string): CompactionSectionPart[] {
  const { annotations, body } = splitAnnotations(text);
  const quotes: CompactionSectionPart[] = [];
  for (const annotation of annotations) {
    const excerpt = annotation.excerpt?.trim();
    if (excerpt) quotes.push({ kind: "quote", text: excerpt });
  }
  const ownText = [
    ...annotations.flatMap((annotation) =>
      annotation.feedback?.trim() ? [annotation.feedback.trim()] : [],
    ),
    body.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
  return [...quotes, ...(ownText ? [{ kind: "markdown" as const, text: ownText }] : [])];
}

function directionParts(text: string, canJump: boolean): CompactionSectionPart[] {
  const parts: CompactionSectionPart[] = [];
  let lines: string[] = [];
  const flushEntry = () => {
    const raw = lines.join("\n");
    lines = [];
    if (raw.trim()) parts.push(...originalBodyParts(raw));
  };

  const rawLines = text.split(/\r?\n/);
  for (let index = 0; index < rawLines.length; index++) {
    const rawLine = rawLines[index] ?? "";
    const trimmed = rawLine.trim();
    const header = directionHeader(trimmed, canJump);
    if (header) {
      flushEntry();
      parts.push(header);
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
      labelKey: "Router",
      label: `#${header[1]}`,
    },
    ...(body ? originalBodyParts(body) : []),
  ];
}

const activity: Record<string, LocaleKey> = {
  idle: "Idle",
  running: "Running",
  queued: "Queued",
  pending: "Waiting for you",
  stopping: "Stopping",
};

function snapshotMarkdown(text: string, locale: Locale) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (line.startsWith("Background tasks still running;")) return "";
      const match = /^( *)- ((?:t|w|q|task)-\d+) \[([^\]]+)\]: (.*)$/.exec(line);
      if (!match?.[2] || !match[3]) return line;
      const id = match[2];
      const fields = match[3].split(", ");
      const reply = fields.find((field) => /^eevee:w-\d+\/m-\d+$/.test(field));
      const ticket = fields.find((field) => /^t-\d+$/.test(field));
      const link = reply ?? (/^[tw]-/.test(id) ? `eevee:${id}` : undefined);
      const label = link ? `[${id}](${link})` : id;
      const title = (match[4] ?? "").replace(/[\\`*_[\]<>$~|]/g, "\\$&");
      const parts = [`${match[1]}- ${label} ${title}`];
      if (ticket) parts.push(`[${ticket}](eevee:${ticket})`);
      for (const field of fields) {
        const key = field === "idle" && reply ? "Replied" : activity[field];
        if (key) parts.push(translate(locale, key));
        if (field.startsWith("tasks="))
          parts.push(`${translate(locale, "Background tasks")} ${field.slice(6)}`);
      }
      return parts.join(" · ");
    })
    .join("\n")
    .trim();
}

export function compactionSectionParts(
  kind: CompactionSectionData["kind"],
  text: string,
  canJump: boolean,
  locale: Locale = "en",
): CompactionSectionPart[] {
  if (kind === "directions") return directionParts(text, canJump);
  if (kind === "assignment") return assignmentParts(text);
  const body = kind === "ticket" ? text.trim() : snapshotMarkdown(text, locale);
  return body ? [{ kind: "markdown", text: body }] : [];
}

export function compactionSearchSegments(
  data: CompactionSummary,
  locale: Locale = "en",
): { fold?: number; text: string }[] {
  const segments: { fold?: number; text: string }[] = data.text.trim() ? [{ text: data.text }] : [];
  orderedCompactionSections(data.sections).forEach(({ section }, fold) => {
    for (const part of compactionSectionParts(section.kind, section.text, false, locale)) {
      const markdown = compactionPartMarkdown(part);
      if (markdown !== undefined) segments.push({ fold, text: markdown });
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

export function hasCompactionFiles(files: CompactionSummary["files"]): boolean {
  return !!files && (files.read > 0 || files.modified > 0 || files.paths.length > 0);
}
