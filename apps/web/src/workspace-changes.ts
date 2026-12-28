import {
  mimeForFilename,
  type Workspace,
  type WorkspaceFile,
  type WorkspaceGitEntry,
  type WorkspaceKey,
} from "@eevee/protocol";
import { directoryBreadcrumbs } from "./directory-browser-core.ts";
import type { WorkspaceGitInfo } from "./file-tree.ts";

export type WorkspaceChange = {
  readonly file: WorkspaceFile;
  readonly entry: WorkspaceGitEntry;
};

function compareTreeOrder(left: string, right: string) {
  const a = left.split("/");
  const b = right.split("/");
  const shared = a.findIndex((segment, index) => segment !== b[index]);
  if (shared < 0) return a.length - b.length;
  const leftIsFile = shared === a.length - 1;
  const rightIsFile = shared === b.length - 1;
  if (leftIsFile !== rightIsFile) return leftIsFile ? 1 : -1;
  return (a[shared] ?? "").localeCompare(b[shared] ?? "", undefined, { sensitivity: "base" });
}

export function listChanges(
  byWorkspace: ReadonlyMap<WorkspaceKey, WorkspaceGitInfo>,
  workspaces: readonly Workspace[],
): WorkspaceChange[] {
  return workspaces.flatMap(({ key: workspace, path: directory }) => {
    const info = byWorkspace.get(workspace);
    if (!info?.isGitRepo) return [];
    const root = workspaces.length > 1 ? (directoryBreadcrumbs(directory).at(-1)?.name ?? "") : "";
    return info.entries
      .toSorted((left, right) => compareTreeOrder(left.relPath, right.relPath))
      .map((entry) => {
        const { relPath: path } = entry;
        const name = path.slice(path.lastIndexOf("/") + 1);
        const folder = path.slice(0, Math.max(0, path.length - name.length - 1));
        return {
          entry,
          file: {
            workspace,
            path,
            name,
            dir: [root, folder].filter(Boolean).join("/"),
            label: root ? `${root}/${path}` : path,
            mimeType: mimeForFilename(name),
            size: 0,
          },
        };
      });
  });
}
