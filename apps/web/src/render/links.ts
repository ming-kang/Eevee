import {
  API_PREFIX,
  assetUrl,
  type EeveeFileRef,
  formatEeveeRef,
  type LinkOrigin,
  type ProjectId,
  parseEeveeRef,
  parseFileLink,
  type WorkerId,
  type WorkspaceKey,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import { createContext } from "react";
import { formatHash, parseHash, type RouteTarget } from "../route.ts";

type MarkdownFile = { workspace: WorkspaceKey; path: string };
export type MarkdownSource = MarkdownFile | LinkOrigin;
export const ContentSource = createContext<MarkdownSource | undefined>(undefined);
export type MarkdownFileRef = EeveeFileRef &
  ({ workspace: WorkspaceKey; origin?: never } | { workspace?: undefined; origin: LinkOrigin });
type FileTarget = RouteTarget & { view: "file"; projectId: ProjectId; path: string };
export type DeferredLink =
  | { kind: "worker"; projectId: ProjectId; workerId: WorkerId; entry?: string }
  | { kind: "workspace"; origin: LinkOrigin; route: FileTarget };
export type MarkdownLinkTarget =
  { kind: "internal"; route: RouteTarget } | { kind: "external"; href: string } | DeferredLink;

function fileLink(projectId: ProjectId, ref: MarkdownFileRef): MarkdownLinkTarget {
  const { workspace, path, diff, start, end, heading } = ref;
  const route: FileTarget = {
    projectId: ref.projectId ?? projectId,
    view: "file",
    path,
    ...(diff && { mode: "diff" }),
    ...(start && { line: end ? `${start}-${end}` : String(start) }),
  };
  if (heading) {
    const page = Number(/^page=([1-9]\d*)$/.exec(heading)?.[1]);
    if (/\.pdf$/i.test(path) && Number.isSafeInteger(page)) route.page = page;
    else route.section = heading;
  }
  if (!workspace) return { kind: "workspace", origin: ref.origin, route };
  route.ws = workspace;
  return { kind: "internal", route };
}

export function headingIndex(headings: string[], section: string) {
  const used = new Set<string>();
  const target = section.trim().toLowerCase();
  return headings.findIndex((heading) => {
    const title = heading.trim().toLowerCase();
    const slug = title.replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, "").replace(/\s+/g, "-");
    let key = slug;
    let occurrence = 0;
    while (used.has(key)) key = `${slug}-${++occurrence}`;
    used.add(key);
    return title === target || key === target;
  });
}

function referenceFromFile(href: string, file: MarkdownFile) {
  if (!href.startsWith("#")) return parseFileLink(href, file.path);
  if (!href.startsWith("#/"))
    return parseEeveeRef(formatEeveeRef({ kind: "file", ...file }) + href);
}

export function markdownReference(href: string, source?: MarkdownSource) {
  const ref =
    source && "workspace" in source && !href.startsWith("eevee:")
      ? referenceFromFile(href, source)
      : parseEeveeRef(href);
  if (ref?.kind !== "file") return ref;
  if (ref.workspace) return { ...ref, workspace: ref.workspace };
  if (ref.projectId || !source) return;
  if ("workspace" in source) return { ...ref, workspace: source.workspace };
  return { ...ref, workspace: undefined, origin: source };
}

export function parseMarkdownLink(
  href: string,
  projectId?: ProjectId,
  origin?: string,
  source?: MarkdownSource,
): MarkdownLinkTarget | undefined {
  if (/^(?:https?:\/\/|mailto:|\/\/)/i.test(href)) {
    const url = URL.parse(href, origin);
    if (!url) return;
    if (
      url.origin !== origin ||
      !/^\/(?:index\.html)?$/.test(url.pathname) ||
      !url.hash.startsWith("#/")
    )
      return { kind: "external", href: url.href };
    href = url.hash;
  }
  href = href.replace(/^\/(?:index\.html)?(?=#\/)/, "");
  if (href.startsWith("#/")) {
    const route = parseHash(href);
    if (route.view === "file" && route.path !== undefined && !route.ws) return;
    const path = (hash: string) => hash.split("?", 1)[0]?.replace(/\/$/, "");
    if (path(formatHash(route)) !== path(href)) return;
    return { kind: "internal", route };
  }
  const ref = markdownReference(href, source);
  if (!ref) return;
  if (ref.kind === "file") {
    const id = ref.projectId ?? projectId;
    return id ? fileLink(id, ref) : undefined;
  }
  const id = ref.projectId ?? projectId;
  if (!id) return;
  if (ref.kind === "asset") return { kind: "external", href: assetUrl(id, ref.assetId) };
  if (ref.kind === "ticket")
    return { kind: "internal", route: { projectId: id, view: "ticket", ticketId: ref.ticketId } };
  const entry = ref.kind === "message" ? String(ref.entryId) : undefined;
  if (ref.workerId)
    return { kind: "worker", projectId: id, workerId: ref.workerId, ...(entry && { entry }) };
  return { kind: "internal", route: { projectId: id, view: "board", panel: "chat", entry } };
}

export function workspaceImage(
  api: Pick<EeveeClient, "resolveProjectFile">,
  projectId: ProjectId,
  { projectId: scopedProjectId, path, workspace, origin }: MarkdownFileRef,
) {
  const id = scopedProjectId ?? projectId;
  return {
    key: JSON.stringify([id, path, workspace, origin]),
    async load(signal: AbortSignal) {
      const result = await api.resolveProjectFile(id, { path, workspace, origin }, signal);
      if (!("file" in result) || !result.file.mimeType.startsWith("image/")) return null;
      const params = new URLSearchParams({
        workspace: result.file.workspace,
        relPath: result.file.path,
      });
      return `${API_PREFIX}/projects/${id}/files/raw?${params}`;
    },
  };
}

export async function resolveLink(
  api: Pick<EeveeClient, "getWorkerTicket" | "resolveProjectFile">,
  link: DeferredLink,
  signal: AbortSignal,
): Promise<RouteTarget> {
  if (link.kind === "worker") {
    const { projectId, workerId, entry } = link;
    const { ticketId } = await api.getWorkerTicket(projectId, workerId, signal);
    return { view: "ticket", projectId, ticketId, workerId, entry };
  }
  const { origin, route } = link;
  const result = await api.resolveProjectFile(
    route.projectId,
    {
      path: route.path,
      origin,
      diff: route.mode === "diff" || undefined,
    },
    signal,
  );
  const file = "file" in result ? result.file : result.directory;
  return { ...route, ws: file.workspace, path: file.path };
}
