import { parseReportId, type QuoteAnchor } from "@eevee/protocol";
import { Marked, type Token, type Tokens } from "marked";
import type { BoardSelection } from "./board.ts";
import { plainText } from "./markdown-text.ts";
import { isPlaceholderImageUrl, workspaceUrl } from "./preview.ts";

export type EeveeTicketRef = {
  readonly kind: "ticket";
  readonly ticketId: string;
  readonly selection: BoardSelection;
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

export type RichCardItem =
  | {
      readonly key: string;
      readonly kind: "eevee";
      readonly href: string;
      readonly label: string;
      readonly ref: EeveeRef;
    }
  | {
      readonly key: string;
      readonly kind: "external";
      readonly href: string;
      readonly label: string;
    };

export type RichImageItem = {
  readonly key: string;
  readonly href: string;
  readonly alt: string;
  readonly ref: EeveeFileRef;
};

export type RichMarkdownSegment =
  | { readonly key: string; readonly kind: "markdown"; readonly raw: string }
  | { readonly key: string; readonly kind: "cards"; readonly items: readonly RichCardItem[] }
  | { readonly key: string; readonly kind: "images"; readonly items: readonly RichImageItem[] };

const TICKET_LINK = /^eevee:(tk-[a-z0-9]{8})(?:\/([1-9]\d*)(?:\/([0-9a-f]{16}))?)?$/;
const REPORT_LINK = /^eevee:(tk-[a-z0-9]{8})\/report\/(R-[0-9]{5,})$/;
const LINE_HASH = /^L([1-9]\d*)(?:-L?([1-9]\d*))?$/;
const SAFE_EXTERNAL_URL = /^https?:\/\//i;
const REF_DEF_PATTERN = /^\s*\[[^\]]+\]:/m;
const HAS_RICH_CANDIDATE = /(?:eevee:|https?:\/\/)/i;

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
      selection: { kind: "ticket", id: ticketId, resultFocus: { run } },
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
    selection: {
      kind: "ticket",
      id: ticketId,
      ...(revision !== undefined && {
        delivery: { revision, ...(artifactId && { artifactId }) },
      }),
    },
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

function workspaceBaseName(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts.at(-1) ?? trimmed;
}

function resolveWorkspaceIndex(workspaces: readonly string[], hint: string): number | undefined {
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

export function eeveeFileToQuoteAnchor(
  ref: EeveeFileRef,
  workspaces: readonly string[],
): Extract<QuoteAnchor, { kind: "file" }> {
  const workspaceIndex =
    ref.workspace === undefined ? undefined : resolveWorkspaceIndex(workspaces, ref.workspace);
  const workspace = workspaceIndex !== undefined ? workspaces[workspaceIndex] : ref.workspace;
  return {
    kind: "file",
    path: ref.path,
    ...(workspace !== undefined && { workspace }),
    ...(ref.start !== undefined && { start: ref.start }),
    ...(ref.end !== undefined && { end: ref.end }),
    ...(ref.diff && { diff: true }),
  };
}

export function fastWorkspaceImageUrl(
  projectId: string,
  workspaces: readonly string[],
  ref: EeveeFileRef,
): { readonly url: string; readonly exact: boolean } | undefined {
  if (!workspaces.length || isPlaceholderImageUrl(ref.path)) return undefined;
  if (ref.workspace !== undefined) {
    const index = resolveWorkspaceIndex(workspaces, ref.workspace);
    if (index === undefined) return undefined;
    return { url: workspaceUrl(projectId, { workspace: index, path: ref.path }), exact: true };
  }
  if (workspaces.length > 1) {
    const slash = ref.path.indexOf("/");
    if (slash > 0) {
      const prefix = ref.path.slice(0, slash);
      const rest = ref.path.slice(slash + 1);
      const named = resolveWorkspaceIndex(workspaces, prefix);
      if (named !== undefined && rest) {
        return { url: workspaceUrl(projectId, { workspace: named, path: rest }), exact: false };
      }
    }
  }
  return {
    url: workspaceUrl(projectId, { workspace: 0, path: ref.path }),
    exact: workspaces.length === 1,
  };
}

export function formatFileRefLocation(ref: EeveeFileRef): string {
  const lines =
    ref.start === undefined
      ? ""
      : ref.end !== undefined && ref.end > ref.start
        ? `:${ref.start}-${ref.end}`
        : `:${ref.start}`;
  return `${ref.path}${lines}${ref.diff ? " (diff)" : ""}`;
}

export function formatFileLineBadge(ref: EeveeFileRef): string | undefined {
  if (ref.start === undefined) return undefined;
  return ref.end !== undefined && ref.end > ref.start
    ? `L${ref.start}–${ref.end}`
    : `L${ref.start}`;
}

export function splitDisplayPath(path: string): { readonly name: string; readonly dir: string } {
  const slash = path.lastIndexOf("/");
  return slash < 0
    ? { name: path, dir: "" }
    : { name: path.slice(slash + 1), dir: path.slice(0, slash) };
}

export function externalHost(href: string): string {
  try {
    const url = new URL(href);
    return url.host + (url.pathname && url.pathname !== "/" ? url.pathname : "");
  } catch {
    return href;
  }
}

const blockLexer = new Marked({ gfm: true });

function isWhitespaceToken(token: Token): boolean {
  return token.type === "br" || (token.type === "text" && !token.text.trim());
}

function classifyStandaloneParagraph(
  token: Tokens.Paragraph,
  offset: number,
): Extract<RichMarkdownSegment, { kind: "cards" | "images" }> | undefined {
  const children = token.tokens;
  if (!children?.length) return undefined;
  const significant = children.filter((child) => !isWhitespaceToken(child));
  if (!significant.length) return undefined;

  if (significant.every((child): child is Tokens.Image => child.type === "image")) {
    const counts = new Map<string, number>();
    const items: RichImageItem[] = [];
    for (const child of significant) {
      if (isPlaceholderImageUrl(child.href)) return undefined;
      const ref = parseEeveeRef(child.href);
      if (ref?.kind !== "file") return undefined;
      const seen = counts.get(child.href) ?? 0;
      counts.set(child.href, seen + 1);
      items.push({ key: `${child.href}#${seen}`, href: child.href, alt: child.text.trim(), ref });
    }
    return { key: `images:${offset}`, kind: "images", items };
  }

  if (significant.every((child): child is Tokens.Link => child.type === "link")) {
    const counts = new Map<string, number>();
    const items: RichCardItem[] = [];
    for (const child of significant) {
      const seen = counts.get(child.href) ?? 0;
      counts.set(child.href, seen + 1);
      const key = `${child.href}#${seen}`;
      const ref = parseEeveeRef(child.href);
      const label = plainText(child.text) || child.text.trim();
      if (ref) {
        items.push({ key, kind: "eevee", href: child.href, label: label || child.href, ref });
        continue;
      }
      if (SAFE_EXTERNAL_URL.test(child.href) && label && label !== child.href.trim()) {
        items.push({ key, kind: "external", href: child.href, label });
        continue;
      }
      return undefined;
    }
    return { key: `cards:${offset}`, kind: "cards", items };
  }

  return undefined;
}

export function extractRichBlocks(source: string): readonly RichMarkdownSegment[] {
  const cleaned = source.replace(/^\uFEFF/, "");
  if (!HAS_RICH_CANDIDATE.test(cleaned) || REF_DEF_PATTERN.test(cleaned)) {
    return [{ key: "md:0", kind: "markdown", raw: cleaned }];
  }
  const tokens = blockLexer.lexer(cleaned);
  const segments: RichMarkdownSegment[] = [];
  let prose = "";
  let proseOffset = 0;
  let offset = 0;
  let hasRich = false;

  const flushProse = () => {
    if (!prose.trim()) {
      prose = "";
      return;
    }
    segments.push({ key: `md:${proseOffset}`, kind: "markdown", raw: prose });
    prose = "";
  };

  for (const token of tokens) {
    const tokenOffset = offset;
    offset += token.raw.length;
    const rich =
      token.type === "paragraph"
        ? classifyStandaloneParagraph(token as Tokens.Paragraph, tokenOffset)
        : undefined;
    if (rich) {
      hasRich = true;
      flushProse();
      segments.push(rich);
    } else if (!(token.type === "space" && !prose && segments.length > 0)) {
      if (!prose) proseOffset = tokenOffset;
      prose += token.raw;
    }
  }
  flushProse();

  return hasRich ? segments : [{ key: "md:0", kind: "markdown", raw: cleaned }];
}
