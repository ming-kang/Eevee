import {
  type EeveeMessageRef,
  type EeveeWorkerRef,
  type EeveeFileRef as FileRef,
  type ProjectId,
  parseEeveeRef as parseRef,
  type QuestionId,
  type ResolveProjectFileQuery,
  resolveWorkspaceIndex,
  type TicketId,
  type EeveeTicketRef as TicketRef,
  WorkerId,
  type WorkspaceFile,
  workspaceBaseName,
} from "@eevee/protocol";
import type { BoardSelection } from "./board.ts";
import { isPlaceholderImageUrl, workspaceUrl } from "./preview.ts";
import { questionKey } from "./question-transcript.ts";
import type { MessageFocus } from "./quote.ts";
import type { SourceAnchor } from "./source-resolver.ts";

export type EeveeFileRef = FileRef & { readonly routerEntryId?: number };

type EeveeTicketRef = TicketRef & { readonly selection: BoardSelection };

export type WorkerMessageRef = EeveeMessageRef & { readonly workerId: WorkerId };
export type BoardRef = EeveeTicketRef | EeveeWorkerRef | WorkerMessageRef;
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
  const { workerId } = ref;
  const { ticketId } = await getWorkerTicket(projectId, workerId);
  if (ref.kind === "message") {
    return {
      projectId,
      selection: {
        id: ticketId,
        panel: { kind: "run", workerId },
        messageFocus: {
          kind: "message",
          ticketId,
          conversationId: WorkerId.number(workerId),
          key: `${ref.entryId}:0`,
        },
      },
    };
  }
  return {
    projectId,
    selection: { id: ticketId, panel: { kind: "run", workerId } },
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

export function parseEeveeRef(href: string, routerEntryId?: number): EeveeRef | undefined {
  const ref = parseRef(href);
  if (ref?.kind === "file" && routerEntryId !== undefined) return { ...ref, routerEntryId };
  if (ref?.kind !== "ticket") return ref;
  return { ...ref, selection: { id: ref.ticketId } };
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
