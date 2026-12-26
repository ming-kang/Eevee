import type { ProjectId } from "@eevee/protocol";
import {
  directWorkspaceImage,
  type EeveeFileRef,
  parseEeveeRef,
  resolveWorkspaceImage,
  type WorkspaceImage,
} from "../eevee-links.ts";

export type ImagePlace = {
  readonly projectId: ProjectId;
  readonly workspaces: readonly string[];
  /** Set once the reply is part of the history; its links then keep the files they were written for. */
  readonly routerEntryId?: number;
};
/** Null while it is looked up, undefined when there is no such file. */
export type ImageSource = WorkspaceImage | null | undefined;
type Resolve = Parameters<typeof resolveWorkspaceImage>[3];

export type ImageSources = {
  readonly place: ImagePlace;
  readonly read: (link: string) => ImageSource;
  /** Tells that an image has loaded and can be seen, until the returned function is called. */
  readonly show: (link: string, image: WorkspaceImage) => () => void;
  readonly shown: () => ReadonlyMap<string, WorkspaceImage>;
  /** Looks up a link once, or again if there was no file last time. */
  readonly want: (link: string) => void;
  readonly subscribe: (listener: () => void) => () => void;
};

export const samePlace = (a: ImagePlace, b: ImagePlace) =>
  a.projectId === b.projectId &&
  a.routerEntryId === b.routerEntryId &&
  a.workspaces.length === b.workspaces.length &&
  a.workspaces.every((root, index) => root === b.workspaces[index]);

/** Whether a block that was being written is now part of the history, with nothing else changed. */
const settles = (now: ImagePlace, before: ImagePlace) =>
  before.routerEntryId === undefined &&
  now.routerEntryId !== undefined &&
  samePlace(before, { projectId: now.projectId, workspaces: now.workspaces });

const roots = new Map<string, number>();
/**
 * The Engine numbers workspaces by their place in a list that can change, and browsers reuse an image
 * with the same address. So the address also tells the folder apart, without naming it.
 */
function withRoot(image: WorkspaceImage | undefined): WorkspaceImage | undefined {
  const root = image?.ref.workspace;
  if (!image || root === undefined) return image;
  const number = roots.get(root) ?? roots.size + 1;
  roots.set(root, number);
  return { ...image, url: `${image.url}&root=${number}` };
}

/** Finds the files of one block's images. Every answer belongs to one place and one link. */
export function createImageSources(
  place: ImagePlace,
  resolveFile: Resolve,
  before?: Pick<ImageSources, "place" | "shown">,
): ImageSources {
  const { projectId, workspaces, routerEntryId } = place;
  const kept = before && settles(place, before.place) ? before.shown() : undefined;
  const found = new Map<string, ImageSource>();
  const known = new Set<string>();
  const pending = new Set<string>();
  const listeners = new Set<() => void>();
  const showing = new Set<readonly [string, WorkspaceImage]>();

  const refOf = (link: string): EeveeFileRef | undefined => {
    const ref = parseEeveeRef(link, routerEntryId);
    return ref?.kind === "file" ? ref : undefined;
  };
  function read(link: string): ImageSource {
    if (found.has(link)) return found.get(link);
    const ref = refOf(link);
    const direct = ref && withRoot(directWorkspaceImage(projectId, workspaces, ref));
    if (direct || !ref) known.add(link);
    const source = ref && (direct ?? kept?.get(link) ?? null);
    found.set(link, source);
    return source;
  }
  async function want(link: string) {
    read(link);
    const ref = refOf(link);
    if (!ref || known.has(link) || pending.has(link)) return;
    pending.add(link);
    const image = withRoot(await resolveWorkspaceImage(projectId, workspaces, ref, resolveFile));
    pending.delete(link);
    if (image) known.add(link);
    if (found.get(link) === image) return;
    found.set(link, image);
    for (const listener of listeners) listener();
  }
  return {
    place,
    read,
    show(link, image) {
      const entry = [link, image] as const;
      showing.add(entry);
      return () => showing.delete(entry);
    },
    shown: () => new Map(showing),
    want: (link) => void want(link),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
