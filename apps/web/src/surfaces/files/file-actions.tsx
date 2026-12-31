import {
  API_PREFIX,
  formatEeveeRef,
  opensInDefaultApp,
  type ProjectId,
  type Workspace,
} from "@eevee/protocol";
import { AppWindow, AtSign, Copy, FolderOpen, Link, Route } from "lucide-react";
import { addAnnotation } from "../../composer/draft-actions.ts";
import { client } from "../../lib/client.ts";
import { errorToast, type MenuItem, pushToast } from "../../ui/index.ts";
import type { Labels } from "./labels.ts";
import { absolutePath, basename, type FileRef } from "./tree-model.ts";

export const rawPath = (projectId: ProjectId, file: FileRef) =>
  `/projects/${projectId}/files/raw?${new URLSearchParams({ workspace: file.workspace, relPath: file.path })}`;
export function downloadFile(projectId: ProjectId, file: FileRef) {
  const link = document.createElement("a");
  link.href = API_PREFIX + rawPath(projectId, file);
  link.download = basename(file.path);
  link.click();
}
export async function copy(t: Labels, text: string) {
  try {
    await navigator.clipboard.writeText(text);
    pushToast({ title: t.copied, tone: "success" });
  } catch (error) {
    errorToast(t.copyFailed, error);
  }
}
export function fileActions(
  t: Labels,
  projectId: ProjectId,
  root: Workspace,
  file: FileRef,
  folder = false,
  deleted = false,
) {
  const { workspace, path } = file;
  const launch = (action: "open" | "reveal") =>
    void client
      .openWorkspaceFile(projectId, { workspace, path }, action)
      .catch((error) => errorToast(t.openFailed, error));
  const items: MenuItem[] = [];
  if (!folder && !deleted)
    items.push({
      label: t.mention,
      icon: <AtSign size={15} />,
      onSelect: () => addAnnotation(projectId, { source: { kind: "file", path, workspace } }),
    });
  items.push({
    label: t.copyReference,
    icon: <Link size={15} />,
    onSelect: () =>
      void copy(t, formatEeveeRef({ kind: "file", workspace, path, diff: deleted || undefined })),
  });
  if (path)
    items.push({
      label: t.copyRelative,
      icon: <Copy size={15} />,
      onSelect: () => void copy(t, path),
    });
  items.push({
    label: t.copyAbsolute,
    icon: <Route size={15} />,
    onSelect: () => void copy(t, absolutePath(root.path, path)),
  });
  if (!deleted && path) {
    if (!folder && opensInDefaultApp(basename(path)))
      items.push({
        label: t.native,
        icon: <AppWindow size={15} />,
        onSelect: () => launch("open"),
      });
    items.push({
      label: t.folder,
      icon: <FolderOpen size={15} />,
      onSelect: () => launch("reveal"),
    });
  }
  return items;
}
