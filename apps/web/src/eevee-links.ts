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
  type WorkerId,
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
      selection: { id: ticketId, tab: "workers", workerId, entryId: ref.entryId },
    };
  }
  return {
    projectId,
    selection: { id: ticketId, tab: "workers", workerId },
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

export type ImagePlace = {
  readonly projectId: ProjectId;
  readonly workspaces: readonly string[];
  /** Set once the reply is part of the history; its links then keep the files they were written for. */
  readonly routerEntryId?: number;
};

const sameFolders = (a: ImagePlace, b: ImagePlace) =>
  a.projectId === b.projectId &&
  a.workspaces.length === b.workspaces.length &&
  a.workspaces.every((root, index) => root === b.workspaces[index]);

export const samePlace = (a: ImagePlace, b: ImagePlace) =>
  a.routerEntryId === b.routerEntryId && sameFolders(a, b);

/** Whether a reply that was being written is now part of the history, with nothing else changed. */
export const settles = (now: ImagePlace, before: ImagePlace) =>
  before.routerEntryId === undefined && now.routerEntryId !== undefined && sameFolders(now, before);

export function retainWorkspaceImages(
  next: WorkspaceImageSources,
  place: ImagePlace,
  previous: { readonly place: ImagePlace; readonly sources: WorkspaceImageSources },
): WorkspaceImageSources {
  if (!samePlace(place, previous.place) && !settles(place, previous.place)) return next;
  return new Map(
    Array.from(next, ([href, image]) => [
      href,
      image === null ? (previous.sources.get(href) ?? null) : image,
    ]),
  );
}

type ImageFile = Pick<WorkspaceFile, "workspace" | "path">;

const rootNumbers = new Map<string, number>();
/**
 * The Engine numbers workspaces by their place in a list that can change, and browsers reuse an image
 * with the same address. So the address also tells the folder apart, without naming it.
 */
function rootNumber(root: string) {
  const number = rootNumbers.get(root) ?? rootNumbers.size + 1;
  rootNumbers.set(root, number);
  return number;
}

function workspaceImage(
  projectId: ProjectId,
  workspaces: readonly string[],
  ref: EeveeFileRef,
  file: ImageFile,
): WorkspaceImage | undefined {
  const workspace = workspaces[file.workspace];
  if (!workspace) return undefined;
  const { routerEntryId: _, ...source } = ref;
  return {
    url: `${workspaceUrl(projectId, file)}&root=${rootNumber(workspace)}`,
    ref: { ...source, workspace, path: file.path },
  };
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

/** Names the file inside its workspace; never where that workspace is on the disk. */
export function imageLocation(
  { workspace, path }: EeveeFileRef,
  workspaces: readonly string[],
): string {
  return workspace !== undefined && workspaces.length > 1
    ? `${workspaceBaseName(workspace)}/${path}`
    : path;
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
