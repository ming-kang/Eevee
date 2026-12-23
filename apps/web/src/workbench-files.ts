import {
  type ProjectSummary,
  type ResolveProjectFileQuery,
  resolveWorkspaceIndex,
  type WorkspaceFile,
} from "@eevee/protocol";
import { useCallback, useMemo } from "react";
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
import { showError } from "./toast.ts";
import type { useWorkbenchLayout } from "./workbench-layout.ts";

const { update, pending } = navigation;

export function useWorkbenchFiles({
  project: { id: projectId, workspaces },
  layout,
  folderSpot,
  openIds,
  openDocument,
  enter,
  leave,
}: {
  project: ProjectSummary;
  layout: ReturnType<typeof useWorkbenchLayout>;
  folderSpot?: FileSpot;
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
    const workspace = folderSpot && resolveWorkspaceIndex(workspaces, folderSpot.workspace ?? "0");
    return workspace === undefined ? undefined : { workspace, path: folderSpot?.path ?? "" };
  }, [folderSpot, workspaces]);
  const resolveFile = useCallback(
    (ref: ResolveProjectFileQuery) => api.resolveProjectFile(projectId, ref),
    [projectId],
  );

  const revisitFile = (file: FileSpot, landing = false) => {
    const pointed = landing && Boolean(file.start || file.heading || file.diff);
    const id = spotId(workspaces, file);
    if (!pointed && id !== undefined && openIds.has(id)) return;
    const current = pending();
    resolveFile({ path: file.path, workspace: file.workspace }).then(
      (found) => {
        if (!current()) return;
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
      },
      () => {
        if (!current()) return;
        showError("Can’t find {message}", file.path);
        leave(withoutFile(kind));
      },
    );
  };

  return { openFile, openFolder, folder, resolveFile, revisitFile };
}
