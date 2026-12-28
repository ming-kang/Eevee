import {
  type EeveeMessageRef,
  type EeveeWorkerRef,
  type EeveeFileRef as FileRef,
  type ProjectId,
  parseEeveeRef as parseRef,
  publicWorkspaceHint,
  type QuestionId,
  type ResolveProjectFileQuery,
  type RouterFileSource,
  type TicketId,
  type EeveeTicketRef as TicketRef,
  type WorkerId,
  type Workspace,
  type WorkspaceKey,
  workspaceBaseName,
  workspaceRoot,
} from "@eevee/protocol";
import { hintedWorkspace } from "./address.ts";
import type { BoardSelection } from "./board.ts";
import { isPlaceholderImageUrl, workspaceUrl } from "./preview.ts";
import { questionKey } from "./question-transcript.ts";
import type { MessageFocus } from "./quote.ts";

export type EeveeFileRef = FileRef & { readonly routerSource?: RouterFileSource };

type EeveeTicketRef = TicketRef & { readonly selection: BoardSelection };

export type WorkerMessageRef = EeveeMessageRef & { readonly workerId: WorkerId };
export type BoardRef = EeveeTicketRef | EeveeWorkerRef | WorkerMessageRef;
export type EeveeRef = BoardRef | EeveeFileRef | EeveeMessageRef;

export type RouterFocus =
  MessageFocus | EeveeMessageRef | { readonly kind: "question"; readonly id: QuestionId };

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
      selection: { id: ticketId, workerId, entryId: ref.entryId },
    };
  }
  return {
    projectId,
    selection: { id: ticketId, workerId },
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

export function parseEeveeRef(href: string, routerSource?: RouterFileSource): EeveeRef | undefined {
  const ref = parseRef(href);
  if (ref?.kind === "file" && routerSource !== undefined) return { ...ref, routerSource };
  if (ref?.kind !== "ticket") return ref;
  return { ...ref, selection: { id: ref.ticketId } };
}

export function fileQuery(
  {
    path,
    workspace,
    routerSource,
    diff,
  }: Pick<EeveeFileRef, "path" | "workspace" | "routerSource" | "diff">,
  workspaces: readonly Workspace[],
): ResolveProjectFileQuery {
  const hint =
    routerSource === undefined && workspace
      ? (hintedWorkspace(workspaces, workspace)?.key ?? workspace)
      : publicWorkspaceHint(workspace);
  return {
    path,
    ...(hint && { workspace: hint }),
    ...(typeof routerSource === "number" && { routerEntryId: routerSource }),
    ...(typeof routerSource === "string" && { routerGeneration: routerSource }),
    ...(diff && { diff }),
  };
}

export type WorkspaceImage = { readonly url: string; readonly ref: EeveeFileRef };

export type WorkspaceImageSources = ReadonlyMap<string, WorkspaceImage | null | undefined>;

export type ImagePlace = {
  readonly projectId: ProjectId;
  readonly workspaces: readonly Workspace[];
  readonly routerSource?: RouterFileSource;
};

function sameFolders(a: ImagePlace, b: ImagePlace) {
  if (a.projectId !== b.projectId || a.workspaces.length !== b.workspaces.length) return false;
  const pinned = a.routerSource !== undefined && b.routerSource !== undefined;
  return a.workspaces.every(({ key, binding }, index) => {
    const other = pinned ? workspaceRoot(b.workspaces, key) : b.workspaces[index];
    return other?.key === key && other.binding === binding;
  });
}

export const samePlace = (a: ImagePlace, b: ImagePlace) =>
  a.routerSource === b.routerSource && sameFolders(a, b);

export const settles = (now: ImagePlace, before: ImagePlace) =>
  typeof before.routerSource !== "number" &&
  typeof now.routerSource === "number" &&
  sameFolders(now, before);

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

type FoundPath = { readonly workspace: WorkspaceKey; readonly path: string };

function workspaceImage(
  projectId: ProjectId,
  { routerSource: _, ...ref }: EeveeFileRef,
  root: Workspace | undefined,
  path: string,
): WorkspaceImage | undefined {
  if (!root) return undefined;
  return {
    url: workspaceUrl(projectId, root.key, path),
    ref: { ...ref, workspace: root.key, path },
  };
}

export function directWorkspaceImage(
  projectId: ProjectId,
  workspaces: readonly Workspace[],
  ref: EeveeFileRef,
): WorkspaceImage | undefined {
  if (ref.routerSource !== undefined || !workspaces.length || isPlaceholderImageUrl(ref.path))
    return undefined;
  if (ref.workspace === undefined) {
    const [root] = workspaces;
    if (!root || workspaces.length > 1 || ref.path.startsWith(`${workspaceBaseName(root.path)}/`))
      return undefined;
  }
  return workspaceImage(projectId, ref, hintedWorkspace(workspaces, ref.workspace), ref.path);
}

export async function resolveWorkspaceImage(
  projectId: ProjectId,
  workspaces: readonly Workspace[],
  ref: EeveeFileRef,
  resolveFile: (
    ref: ResolveProjectFileQuery,
  ) => Promise<{ file: FoundPath } | { directory: unknown }>,
): Promise<WorkspaceImage | undefined> {
  const { path, workspace, routerSource } = ref;
  try {
    const found = await resolveFile(fileQuery({ path, workspace, routerSource }, workspaces));
    if (!("file" in found)) return undefined;
    const { file } = found;
    return workspaceImage(projectId, ref, workspaceRoot(workspaces, file.workspace), file.path);
  } catch {
    return undefined;
  }
}

/** Names the file inside its workspace; never where that workspace is on the disk. */
export function imageLocation(
  { workspace, path }: EeveeFileRef,
  workspaces: readonly Workspace[],
): string {
  return workspace !== undefined && workspaces.length > 1
    ? `${workspaceBaseName(workspaceRoot(workspaces, workspace)?.path ?? workspace)}/${path}`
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
