import {
  type ProjectSummary,
  type ResolveProjectFileQuery,
  type WorkspaceFile,
  workspaceKey,
  workspaceRoot,
} from "@eevee/protocol";
import { useCallback, useMemo } from "react";
import { spotRoot } from "./address.ts";
import { api } from "./api.ts";
import { fileSpot, spotId } from "./document-tabs.ts";
import { navigation } from "./navigation.ts";
import {
  documentPlace,
  type EnterPlace,
  type FileSpot,
  type LeavePlace,
  withoutFile,
} from "./place.ts";
import { noticeWorkspaces } from "./project-list-refresh.ts";
import { showError } from "./toast.ts";
import type { useWorkbenchLayout } from "./workbench-layout.ts";

const { update, pending } = navigation;

export function useWorkbenchFiles({
  project: { id: projectId, workspaces },
  layout,
  folderSpot,
  roots,
  openIds,
  openDocument,
  enter,
  leave,
}: {
  project: ProjectSummary;
  layout: ReturnType<typeof useWorkbenchLayout>;
  folderSpot?: FileSpot;
  roots: readonly string[];
  openIds: ReadonlySet<string>;
  openDocument: (file: WorkspaceFile) => boolean;
  enter: EnterPlace;
  leave: LeavePlace;
}) {
  const { kind, navOverlays, openNav } = layout;
  const openFile = useCallback(
    (file: WorkspaceFile) => {
      if (openDocument(file)) enter(documentPlace(fileSpot(workspaces, file)));
    },
    [openDocument, enter, workspaces],
  );
  const openFolder = useCallback(
    (target: Pick<WorkspaceFile, "workspace" | "path">) => {
      const folder = fileSpot(workspaces, target);
      if (kind === "mobile") enter({ ...documentPlace(), folder });
      else if (navOverlays) enter({ surface: "sidebar", folder });
      else {
        update({ folder });
        openNav();
      }
    },
    [enter, kind, workspaces, navOverlays, openNav],
  );
  const folder = useMemo(() => {
    const root = folderSpot && spotRoot(workspaces, folderSpot);
    return root === undefined
      ? undefined
      : { workspace: workspaceKey(root), path: folderSpot?.path ?? "" };
  }, [folderSpot, workspaces]);
  const resolveFile = useCallback(
    async (ref: ResolveProjectFileQuery) => {
      const found = await api.resolveProjectFile(projectId, ref);
      noticeWorkspaces(projectId, ["file" in found ? found.file : found.directory]);
      return found;
    },
    [projectId],
  );

  const revisitFile = (file: FileSpot, landing = false) => {
    const pointed = landing && Boolean(file.start || file.heading || file.diff);
    const id = spotId(roots, file);
    if (!pointed && id !== undefined && openIds.has(id)) return;
    const current = pending();
    const missing = () => {
      if (!current()) return;
      showError("Can’t find {message}", file.path);
      leave(withoutFile(kind));
    };
    const root = spotRoot(workspaces, file);
    if (file.key && root === undefined) return missing();
    const named = file.key ?? file.workspace;
    resolveFile({ path: file.path, workspace: named && (root ?? named) }).then((found) => {
      if (!current()) return;
      const target = "file" in found ? found.file : found.directory;
      if (workspaceRoot(workspaces, target.workspace) === undefined) return missing();
      if ("directory" in found) {
        update({
          ...withoutFile(kind),
          folder: fileSpot(workspaces, found.directory),
          ...(navOverlays && { surface: "sidebar" }),
        });
        if (kind === "wide") openNav();
        return;
      }
      const { path, workspace } = found.file;
      const { start, end, heading, diff } = file;
      openDocument(found.file);
      update({
        file: { ...file, ...fileSpot(workspaces, found.file) },
        ...(pointed && { fileFocus: { path, workspace, start, end, heading, diff } }),
      });
    }, missing);
  };

  return { openFile, openFolder, folder, resolveFile, revisitFile };
}
