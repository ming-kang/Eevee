import type { ToolDiagnostic } from "@earendil-works/pi-durable";
import { DEFAULT_MAX_BYTES, utf8HeadClip } from "@eevee/agent";

const DEFAULT_MAX_LINES = 2000;

export type TicketPageQuery = {
  readonly revision?: number;
  readonly offset?: number;
  readonly limit?: number;
  readonly charOffset?: number;
};

function positiveInt(value: string, label: string): number {
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`Invalid Ticket link ${label}: ${value}.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Invalid Ticket link ${label}: ${value}.`);
  return parsed;
}

export function parseTicketPath(path: string): { basePath: string; query: TicketPageQuery } {
  const at = path.indexOf("?");
  if (at < 0) return { basePath: path, query: {} };
  const basePath = path.slice(0, at);
  const params = new URLSearchParams(path.slice(at + 1));
  if (!params.size) throw new Error("Empty Ticket query.");
  let revision: number | undefined;
  let offset: number | undefined;
  let limit: number | undefined;
  let charOffset: number | undefined;
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    if (values.length !== 1) throw new Error(`Repeat Ticket link parameter ${key} is not allowed.`);
    const value = values[0] ?? "";
    if (key === "revision") revision = positiveInt(value, "revision");
    else if (key === "offset") offset = positiveInt(value, "offset");
    else if (key === "limit") limit = positiveInt(value, "limit");
    else if (key === "charOffset") {
      if (!/^(?:0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value)))
        throw new Error(`Invalid Ticket link charOffset: ${value}.`);
      charOffset = Number(value);
    } else {
      throw new Error(
        `Unsupported Ticket link parameter "${key}". Use revision, offset, limit, or charOffset.`,
      );
    }
  }
  return {
    basePath,
    query: {
      ...(revision !== undefined && { revision }),
      ...(offset !== undefined && { offset }),
      ...(limit !== undefined && { limit }),
      ...(charOffset !== undefined && { charOffset }),
    },
  };
}

export function ticketPageHref(
  basePath: string,
  revision: number | undefined,
  position: { readonly offset: number; readonly charOffset?: number },
): string {
  const params = new URLSearchParams();
  if (revision !== undefined) params.set("revision", String(revision));
  params.set("offset", String(position.offset));
  if (position.charOffset) params.set("charOffset", String(position.charOffset));
  return `${basePath}?${params.toString()}`;
}

function alignedStart(line: string, charOffset: number): number {
  if (charOffset <= 0 || charOffset >= line.length) return charOffset;
  const code = line.charCodeAt(charOffset);
  return code >= 0xdc00 && code <= 0xdfff ? charOffset - 1 : charOffset;
}

export function ticketPageLines(
  text: string,
  options: {
    readonly basePath: string;
    readonly revision?: number;
    readonly offset?: number;
    readonly limit?: number;
    readonly charOffset?: number;
  },
) {
  const lines = text.split("\n");
  const totalLines = lines.length;
  const requestedOffset = options.offset ?? 1;
  if (!Number.isInteger(requestedOffset) || requestedOffset < 1)
    throw new Error(`Invalid line offset ${options.offset}; offset is a positive line number.`);
  const startIndex = requestedOffset - 1;
  if (startIndex >= totalLines)
    throw new Error(`Offset ${requestedOffset} beyond end of text (${totalLines} lines).`);
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1))
    throw new Error(`Invalid limit ${options.limit}; limit must be a positive integer.`);

  let startChar = options.charOffset ?? 0;
  if (!Number.isInteger(startChar) || startChar < 0)
    throw new Error(`Invalid charOffset ${options.charOffset}; charOffset must be non-negative.`);
  const firstLine = lines[startIndex] ?? "";
  if (startChar > firstLine.length)
    throw new Error(
      `charOffset ${startChar} beyond end of line ${requestedOffset} (${firstLine.length} characters).`,
    );
  startChar = alignedStart(firstLine, startChar);

  const maxLines = Math.min(DEFAULT_MAX_LINES - 2, options.limit ?? DEFAULT_MAX_LINES - 2);
  const maxBytes = DEFAULT_MAX_BYTES - 1024;
  const endIndex =
    startChar > 0
      ? Math.min(totalLines, startIndex + 1)
      : Math.min(totalLines, startIndex + maxLines);
  const parts: string[] = [];
  let bytes = 0;
  let next: { offset: number; charOffset?: number } | undefined;
  let lastShownLine = startIndex;
  let shownCharEnd = startChar;
  let partialLine = false;

  for (let i = startIndex; i < endIndex; i++) {
    const line = lines[i] ?? "";
    const segment = i === startIndex ? line.slice(startChar) : line;
    const separatorBytes = parts.length > 0 ? 1 : 0;
    const segmentBytes = Buffer.byteLength(segment, "utf8");
    const remaining = maxBytes - bytes - separatorBytes;
    if (segmentBytes <= remaining) {
      parts.push(segment);
      bytes += separatorBytes + segmentBytes;
      lastShownLine = i + 1;
      shownCharEnd = line.length;
      continue;
    }
    if (parts.length === 0) {
      const chunk = utf8HeadClip(segment, remaining);
      parts.push(chunk);
      partialLine = true;
      lastShownLine = i + 1;
      shownCharEnd = startChar + chunk.length;
      next = { offset: i + 1, charOffset: shownCharEnd };
    } else {
      next = { offset: i + 1 };
    }
    break;
  }
  if (next === undefined && endIndex < totalLines) next = { offset: endIndex + 1 };

  const body = parts.join("\n");
  const href = next ? ticketPageHref(options.basePath, options.revision, next) : undefined;
  const content = href ? `${body}\n[Continue Ticket: open({ ref: "${href}" })]` : body;
  const revLabel =
    options.revision !== undefined ? `Ticket revision ${options.revision}. ` : "Ticket ";
  const diagnostics: ToolDiagnostic[] = [];
  if (next) {
    if (partialLine) {
      diagnostics.push({
        severity: "warn",
        code: "truncated",
        message: `${revLabel}Line ${next.offset} is long; showed characters ${startChar}-${shownCharEnd} of ${(lines[next.offset - 1] ?? "").length} (0-indexed character offsets in that line). Continuation is appended below; do not combine pages across revisions.`,
      });
    } else {
      diagnostics.push({
        severity: "info",
        code: "truncated",
        message: `${revLabel}Lines ${requestedOffset}-${lastShownLine} of ${totalLines} shown. Continuation is appended below.`,
      });
    }
  } else {
    const note =
      startChar > 0
        ? `Remainder of line ${lastShownLine} shown; continue at line ${lastShownLine + 1} of ${totalLines} if more text is needed.`
        : requestedOffset === 1
          ? `Full Ticket content shown (${totalLines} lines).`
          : `End of requested range (lines ${requestedOffset}-${lastShownLine} of ${totalLines}).`;
    diagnostics.push({ severity: "info", message: `${revLabel}${note}` });
  }
  return {
    output: [{ type: "text" as const, text: content }],
    structuredOutput: { text: body, truncated: !!href, ...(href && { next: { ref: href } }) },
    diagnostics,
  };
}
