import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { ProjectError } from "./errors.ts";

export type WorkspaceFileRef = { readonly workspace?: string; readonly path: string };
export type WorkspacePath = { readonly workspace: string; readonly path: string };

const caseInsensitive = process.platform === "win32";

function samePath(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return caseInsensitive ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function within(root: string, target: string): string | undefined {
  const rel = relative(resolve(root), target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

function deepestWorkspace(workspaces: readonly string[], target: string): WorkspacePath[] {
  let best: { root: string; path: string } | undefined;
  for (const root of workspaces) {
    const path = within(root, target);
    if (path !== undefined && (!best || resolve(root).length > resolve(best.root).length))
      best = { root, path };
  }
  return best ? [{ workspace: best.root, path: best.path }] : [];
}

export function workspacePathCandidates(
  workspaces: readonly string[],
  ref: WorkspaceFileRef,
): WorkspacePath[] {
  const path = ref.path.trim();
  if (!path || path.includes("\0")) return [];
  if (ref.workspace !== undefined) {
    const base = ref.workspace;
    if (!isAbsolute(base)) return [];
    return deepestWorkspace(workspaces, resolve(base, path));
  }
  if (isAbsolute(path)) return deepestWorkspace(workspaces, resolve(path));
  const [primary] = workspaces;
  const candidates =
    primary === undefined ? [] : deepestWorkspace([primary], resolve(primary, path));
  const [name, ...rest] = path.replaceAll("\\", "/").replace(/^\.\//, "").split("/");
  const named = workspaces.filter((root) => basename(resolve(root)) === name);
  const [root] = named;
  if (workspaces.length > 1 && named.length === 1 && root !== undefined && rest.length) {
    const labelled = within(root, resolve(root, rest.join("/")));
    if (
      labelled !== undefined &&
      !candidates.some((item) => samePath(item.workspace, root) && item.path === labelled)
    )
      candidates.push({ workspace: root, path: labelled });
  }
  return candidates;
}

export async function pinWorkspacePath(
  workspaces: readonly string[],
  path: string,
  accepts: (found: Stats) => boolean = (found) => found.isFile() || found.isDirectory(),
): Promise<WorkspacePath | undefined> {
  for (const candidate of workspacePathCandidates(workspaces, { path })) {
    const root = await realpath(candidate.workspace).catch(() => undefined);
    if (!root) continue;
    const target = await realpath(resolve(root, candidate.path)).catch(() => undefined);
    if (!target || !within(root, target)) continue;
    const found = await stat(target).catch(() => undefined);
    if (found && accepts(found)) return candidate;
  }
  return undefined;
}

export async function pinWorkspaceFile(
  workspaces: readonly string[],
  path: string,
): Promise<WorkspacePath> {
  const pinned = await pinWorkspacePath(workspaces, path, (found) => found.isFile());
  if (pinned) return pinned;
  throw new ProjectError(
    "invalid_request",
    `Delivered file ${path} was not found in the project workspaces. Use a path relative to ${workspaces[0]} or an absolute path inside a workspace.`,
  );
}
