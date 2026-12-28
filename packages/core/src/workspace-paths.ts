import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { type Workspace, type WorkspaceKey, workspaceRoot } from "@eevee/protocol";

export type WorkspaceFileRef = { readonly workspace?: string; readonly path: string };
export type WorkspacePath = { readonly workspace: WorkspaceKey; readonly path: string };

type WorkspaceMatch = { target: WorkspacePath; stats?: Stats };

function within(root: string, target: string): string | undefined {
  const rel = relative(resolve(root), target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

function deepestWorkspace(workspaces: readonly Workspace[], target: string): WorkspacePath[] {
  let best: WorkspacePath | undefined;
  let depth = -1;
  for (const workspace of workspaces) {
    const root = resolve(workspace.path);
    const path = within(root, target);
    if (path !== undefined && root.length > depth) {
      best = { workspace: workspace.key, path };
      depth = root.length;
    }
  }
  return best ? [best] : [];
}

function workspacePathCandidates(
  workspaces: readonly Workspace[],
  { workspace, path }: WorkspaceFileRef,
): WorkspacePath[] {
  if (!path || path.includes("\0")) return [];
  if (workspace !== undefined) {
    const root = workspaceRoot(workspaces, workspace);
    return root ? deepestWorkspace([root], resolve(root.path, path)) : [];
  }
  if (isAbsolute(path)) return deepestWorkspace(workspaces, resolve(path));
  const [name, ...rest] = path.replaceAll("\\", "/").replace(/^\.\//, "").split("/");
  const candidates: WorkspacePath[] = [];
  for (const { path: root, key } of workspaces) {
    const direct = within(root, resolve(root, path));
    if (direct) candidates.push({ workspace: key, path: direct });
    if (!rest.length || basename(resolve(root)) !== name) continue;
    const labelled = within(root, resolve(root, rest.join("/")));
    if (labelled && labelled !== direct) candidates.push({ workspace: key, path: labelled });
  }
  return candidates;
}

export async function resolveUniqueWorkspacePath(
  workspaces: readonly Workspace[],
  ref: WorkspaceFileRef,
  isDeleted?: (workspace: string, path: string) => Promise<boolean>,
  snapshot: readonly Workspace[] = workspaces,
): Promise<WorkspaceMatch | undefined> {
  let match: WorkspaceMatch | undefined;
  for (const target of workspacePathCandidates(snapshot, ref)) {
    const workspace = workspaceRoot(workspaces, target.workspace);
    if (!workspace) return;
    const root = await realpath(workspace.path).catch(() => undefined);
    if (!root) continue;
    const file = await realpath(resolve(root, target.path)).catch(() => undefined);
    if (file) {
      if (!within(root, file)) continue;
      const stats = await stat(file).catch(() => undefined);
      if (!stats?.isFile() && !stats?.isDirectory()) continue;
      if (match) return;
      match = { target, stats };
    } else if (await isDeleted?.(workspace.path, target.path)) {
      if (match) return;
      match = { target };
    }
  }
  return match;
}
