import {
  type EeveeMessageRef,
  type EeveeWorkerRef,
  type EeveeFileRef as FileRef,
  type ProjectId,
  parseEeveeRef as parseRef,
  plainText,
  type QuestionId,
  type ResolveProjectFileQuery,
  resolveWorkspaceIndex,
  type TicketId,
  type EeveeTicketRef as TicketRef,
  type WorkerId,
  type WorkspaceFile,
  workspaceBaseName,
} from "@eevee/protocol";
import { Marked, type Token, type Tokens } from "marked";
import type { BoardSelection } from "./board.ts";
import { isPlaceholderImageUrl, workspaceUrl } from "./preview.ts";
import { questionKey } from "./question-transcript.ts";
import type { MessageFocus } from "./quote.ts";
import type { SourceAnchor } from "./source-resolver.ts";

export type EeveeFileRef = FileRef & { readonly routerEntryId?: number };

type EeveeTicketRef = TicketRef & { readonly selection: BoardSelection };

export type BoardRef = EeveeTicketRef | EeveeWorkerRef;
export type EeveeRef = BoardRef | EeveeFileRef | EeveeMessageRef;

export type RouterFocus =
  | MessageFocus
  | EeveeMessageRef
  | { readonly kind: "question"; readonly id: QuestionId };

export function routerFocusKey(focus: RouterFocus): string {
  if ("key" in focus) return focus.key;
  return focus.kind === "question" ? questionKey(focus.id) : `${focus.entryId}:0`;
}

export function resolveRouterFocus(
  focus: RouterFocus | undefined,
  conversationId: number | undefined,
): MessageFocus | undefined {
  if (!focus || "key" in focus) return focus;
  if (conversationId === undefined) return;
  return { kind: "message", conversationId, key: routerFocusKey(focus) };
}

export async function resolveBoardRef(
  ref: BoardRef,
  origin: ProjectId,
  getWorkerTicket: (projectId: ProjectId, workerId: WorkerId) => Promise<{ ticketId: TicketId }>,
): Promise<{ projectId: ProjectId; selection: BoardSelection }> {
  const projectId = ref.projectId ?? origin;
  if (ref.kind === "ticket") return { projectId, selection: ref.selection };
  const { workerId, view } = ref;
  const { ticketId } = await getWorkerTicket(projectId, workerId);
  return {
    projectId,
    selection: {
      id: ticketId,
      ...(view ? { resultFocus: { workerId, view } } : { panel: { kind: "run", workerId } }),
    },
  };
}

export type RichCardItem =
  | {
      readonly key: string;
      readonly kind: "eevee";
      readonly href: string;
      readonly label: string;
      readonly ref: BoardRef | EeveeFileRef;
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

type RichMarkdownSegment =
  | { readonly key: string; readonly kind: "markdown"; readonly raw: string }
  | { readonly key: string; readonly kind: "cards"; readonly items: readonly RichCardItem[] }
  | { readonly key: string; readonly kind: "images"; readonly items: readonly RichImageItem[] };

const SAFE_EXTERNAL_URL = /^https?:\/\//i;
const REF_DEF_PATTERN = /^\s*\[[^\]]+\]:/m;
const HAS_RICH_CANDIDATE = /eevee:|https?:\/\/|\]\(/i;

export function parseEeveeRef(href: string, routerEntryId?: number): EeveeRef | undefined {
  const ref = parseRef(href);
  if (ref?.kind === "file" && routerEntryId !== undefined) return { ...ref, routerEntryId };
  if (ref?.kind !== "ticket") return ref;
  const { ticketId, revision, item } = ref;
  return {
    ...ref,
    selection: {
      id: ticketId,
      ...(revision !== undefined && {
        delivery: { revision, ...(item && { item }) },
      }),
    },
  };
}

export function eeveeFileToQuoteAnchor(
  ref: EeveeFileRef,
  workspaces: readonly string[],
): Extract<SourceAnchor, { kind: "file" }> {
  if (ref.routerEntryId !== undefined) return ref;
  const workspaceIndex =
    ref.workspace === undefined ? undefined : resolveWorkspaceIndex(workspaces, ref.workspace);
  const workspace = workspaceIndex !== undefined ? workspaces[workspaceIndex] : ref.workspace;
  return {
    kind: "file",
    path: ref.path,
    ...(workspace !== undefined && { workspace }),
    ...(ref.start !== undefined && { start: ref.start }),
    ...(ref.end !== undefined && { end: ref.end }),
    ...(ref.heading !== undefined && { heading: ref.heading }),
    ...(ref.diff && { diff: true }),
  };
}

export type WorkspaceImage = { readonly url: string; readonly ref: EeveeFileRef };

export type WorkspaceImageSources = ReadonlyMap<string, WorkspaceImage | null | undefined>;

export type WorkspaceImageSnapshot = {
  readonly projectId?: ProjectId;
  readonly routerEntryId?: number;
  readonly sources: WorkspaceImageSources;
};

export function retainWorkspaceImages(
  nextInitial: WorkspaceImageSources,
  previous: WorkspaceImageSnapshot | undefined,
  current: { readonly projectId?: ProjectId; readonly routerEntryId?: number },
): WorkspaceImageSources {
  if (
    !previous ||
    !current.projectId ||
    previous.projectId !== current.projectId ||
    (previous.routerEntryId !== undefined && previous.routerEntryId !== current.routerEntryId)
  ) {
    return nextInitial;
  }
  let merged: Map<string, WorkspaceImage | null | undefined> | undefined;
  for (const [href, value] of nextInitial) {
    if (value !== null) continue;
    const retained = previous.sources.get(href);
    if (!retained) continue;
    merged ??= new Map(nextInitial);
    merged.set(href, retained);
  }
  return merged ?? nextInitial;
}

type ImageFile = Pick<WorkspaceFile, "workspace" | "path">;

function workspaceImage(
  projectId: ProjectId,
  workspaces: readonly string[],
  ref: EeveeFileRef,
  file: ImageFile,
): WorkspaceImage | undefined {
  const workspace = workspaces[file.workspace];
  if (!workspace) return undefined;
  const { routerEntryId: _, ...source } = ref;
  return { url: workspaceUrl(projectId, file), ref: { ...source, workspace, path: file.path } };
}

export function directWorkspaceImage(
  projectId: ProjectId,
  workspaces: readonly string[],
  ref: EeveeFileRef,
): WorkspaceImage | undefined {
  if (ref.routerEntryId !== undefined || !workspaces.length || isPlaceholderImageUrl(ref.path))
    return undefined;
  if (ref.workspace === undefined && workspaces.length > 1) {
    const slash = ref.path.indexOf("/");
    if (
      slash > 0 &&
      workspaces.some((root) => workspaceBaseName(root) === ref.path.slice(0, slash))
    )
      return undefined;
  }
  const workspace =
    ref.workspace === undefined ? 0 : resolveWorkspaceIndex(workspaces, ref.workspace);
  if (workspace === undefined) return undefined;
  return workspaceImage(projectId, workspaces, ref, { workspace, path: ref.path });
}

export async function resolveWorkspaceImage(
  projectId: ProjectId,
  workspaces: readonly string[],
  ref: EeveeFileRef,
  resolveFile: (
    ref: ResolveProjectFileQuery,
  ) => Promise<{ file: ImageFile } | { directory: unknown }>,
): Promise<WorkspaceImage | undefined> {
  const { path, workspace, routerEntryId } = eeveeFileToQuoteAnchor(ref, workspaces);
  try {
    const found = await resolveFile({
      path,
      ...(workspace && { workspace }),
      ...(routerEntryId && { routerEntryId }),
    });
    return "file" in found ? workspaceImage(projectId, workspaces, ref, found.file) : undefined;
  } catch {
    return undefined;
  }
}

export function formatFileRefLocation(ref: EeveeFileRef): string {
  const lines =
    ref.start === undefined
      ? ""
      : ref.end !== undefined && ref.end > ref.start
        ? `:${ref.start}-${ref.end}`
        : `:${ref.start}`;
  const spot = lines || (ref.heading ? `#${ref.heading}` : "");
  return `${ref.path}${spot}${ref.diff ? " (diff)" : ""}`;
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
  routerEntryId?: number,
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
      const ref = parseEeveeRef(child.href, routerEntryId);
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
      const ref = parseEeveeRef(child.href, routerEntryId);
      if (ref?.kind === "message") return undefined;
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

export function extractRichBlocks(
  source: string,
  onImage?: (href: string) => void,
  routerEntryId?: number,
): readonly RichMarkdownSegment[] {
  const cleaned = source.replace(/^\uFEFF/, "");
  if (!HAS_RICH_CANDIDATE.test(cleaned)) {
    return [{ key: "md:0", kind: "markdown", raw: cleaned }];
  }
  const tokens = blockLexer.lexer(cleaned);
  if (onImage && cleaned.includes("![")) {
    blockLexer.walkTokens(tokens, (token) => {
      if (
        token.type === "image" &&
        parseRef(token.href)?.kind === "file" &&
        !isPlaceholderImageUrl(token.href)
      )
        onImage(token.href);
    });
  }
  if (REF_DEF_PATTERN.test(cleaned)) return [{ key: "md:0", kind: "markdown", raw: cleaned }];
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
        ? classifyStandaloneParagraph(token as Tokens.Paragraph, tokenOffset, routerEntryId)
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
