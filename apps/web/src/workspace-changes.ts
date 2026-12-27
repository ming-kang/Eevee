import {
  mimeForFilename,
  type WorkspaceFile,
  type WorkspaceGitEntry,
  type WorkspaceKey,
  workspaceKey,
} from "@eevee/protocol";
import { createContext } from "react";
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
  workspaces: readonly string[],
): WorkspaceChange[] {
  return workspaces.flatMap((directory) => {
    const workspace = workspaceKey(directory);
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

const slashes = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/, "");

export function findChange(
  changes: readonly WorkspaceChange[],
  workspaces: readonly string[],
  path: string,
  directory?: string,
): WorkspaceChange | undefined {
  const wanted = slashes(path).replace(/^\.\//, "");
  const roots = new Map(workspaces.map((root) => [workspaceKey(root), slashes(root)]));
  return changes.find(({ file }) => {
    const root = roots.get(file.workspace);
    if (wanted === `${root}/${file.path}`) return true;
    return wanted === file.path && (directory === undefined || slashes(directory) === root);
  });
}

type FindChange = (path: string, directory?: string) => WorkspaceChange | undefined;

export const ChangesContext = createContext<FindChange>(() => undefined);
