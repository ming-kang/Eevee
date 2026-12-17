import { parseReportId } from "./report-id.ts";

export type EeveeTicketRef = {
  readonly kind: "ticket";
  readonly ticketId: string;
  readonly revision?: number;
  readonly artifactId?: string;
  readonly reportId?: string;
};

export type EeveeFileRef = {
  readonly kind: "file";
  readonly path: string;
  readonly workspace?: string;
  readonly start?: number;
  readonly end?: number;
  readonly diff?: true;
};

export type EeveeRef = EeveeTicketRef | EeveeFileRef;

const TICKET_LINK = /^eevee:(tk-[a-z0-9]{8})(?:\/([1-9]\d*)(?:\/([0-9a-f]{16}))?)?$/;
const REPORT_LINK = /^eevee:(tk-[a-z0-9]{8})\/report\/(R-[0-9]{5,})$/;
const LINE_HASH = /^L([1-9]\d*)(?:-L?([1-9]\d*))?$/;

function safePositiveInt(raw: string): number | undefined {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 && value < Number.MAX_SAFE_INTEGER
    ? value
    : undefined;
}

function parseTicketRef(href: string): EeveeTicketRef | undefined {
  const reportMatch = REPORT_LINK.exec(href);
  if (reportMatch?.[1] && reportMatch[2]) {
    const run = parseReportId(reportMatch[2]);
    if (run === undefined) return undefined;
    const ticketId = reportMatch[1];
    return {
      kind: "ticket",
      ticketId,
      reportId: reportMatch[2],
    };
  }
  const match = TICKET_LINK.exec(href);
  if (!match?.[1]) return undefined;
  const [, ticketId, rawRevision, artifactId] = match;
  const revision = rawRevision === undefined ? undefined : safePositiveInt(rawRevision);
  if (rawRevision !== undefined && revision === undefined) return undefined;
  return {
    kind: "ticket",
    ticketId,
    ...(revision !== undefined && { revision }),
    ...(artifactId && { artifactId }),
  };
}

function normalizeRelativeFilePath(raw: string): string | undefined {
  if (!raw || raw.startsWith("/") || raw.startsWith("\\")) return undefined;
  const parts = raw.replaceAll("\\", "/").split("/");
  const clean: string[] = [];
  for (const part of parts) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return undefined;
    }
    if (!decoded || decoded === ".") continue;
    if (
      decoded === ".." ||
      decoded.includes("\0") ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return undefined;
    }
    if (clean.length === 0 && /^[a-zA-Z]:/.test(decoded)) return undefined;
    clean.push(decoded);
  }
  return clean.length ? clean.join("/") : undefined;
}

function parseFileRef(href: string): EeveeFileRef | undefined {
  if (!href.startsWith("eevee:file/")) return undefined;
  let rest = href.slice("eevee:file/".length);
  let start: number | undefined;
  let end: number | undefined;
  const hashIndex = rest.indexOf("#");
  if (hashIndex >= 0) {
    const hash = rest.slice(hashIndex + 1);
    rest = rest.slice(0, hashIndex);
    const match = LINE_HASH.exec(hash);
    if (!match?.[1]) return undefined;
    start = safePositiveInt(match[1]);
    if (start === undefined) return undefined;
    if (match[2] !== undefined) {
      end = safePositiveInt(match[2]);
      if (end === undefined || end < start) return undefined;
    }
  }
  let workspace: string | undefined;
  let diff: true | undefined;
  const queryIndex = rest.indexOf("?");
  if (queryIndex >= 0) {
    const query = rest.slice(queryIndex + 1);
    rest = rest.slice(0, queryIndex);
    const params = new URLSearchParams(query);
    for (const [key, value] of params.entries()) {
      if (key === "diff") {
        if (value === "" || value === "1" || value === "true") diff = true;
        else return undefined;
      } else if (key === "mode") {
        if (value === "diff") diff = true;
        else return undefined;
      } else if (key === "workspace") {
        if (!value || value.includes("\0")) return undefined;
        workspace = value;
      } else {
        return undefined;
      }
    }
  }
  const path = normalizeRelativeFilePath(rest);
  if (!path) return undefined;
  return {
    kind: "file",
    path,
    ...(workspace !== undefined && { workspace }),
    ...(start !== undefined && { start }),
    ...(start !== undefined && end !== undefined && end > start && { end }),
    ...(diff && { diff }),
  };
}

export function parseEeveeRef(href: string): EeveeRef | undefined {
  if (!href.startsWith("eevee:")) return undefined;
  return href.startsWith("eevee:file/") ? parseFileRef(href) : parseTicketRef(href);
}

export function workspaceBaseName(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts.at(-1) ?? trimmed;
}

export function resolveWorkspaceIndex(
  workspaces: readonly string[],
  hint: string,
): number | undefined {
  if (/^\d+$/.test(hint)) {
    const index = Number(hint);
    return index >= 0 && index < workspaces.length ? index : undefined;
  }
  const exact = workspaces.indexOf(hint);
  if (exact >= 0) return exact;
  const named = workspaces.flatMap((root, index) =>
    workspaceBaseName(root) === hint ? [index] : [],
  );
  if (named.length === 1) return named[0];
  const insensitive = workspaces.flatMap((root, index) =>
    workspaceBaseName(root).toLowerCase() === hint.toLowerCase() ? [index] : [],
  );
  return insensitive.length === 1 ? insensitive[0] : undefined;
}
