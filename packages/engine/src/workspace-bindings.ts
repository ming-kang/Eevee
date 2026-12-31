import { randomUUID } from "node:crypto";
import type { ProjectSummary, UpdateProjectRequest, Workspace } from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";

type WorkspaceState = Pick<ProjectSummary, "workspaceRevision" | "workspaces">;

export function initialWorkspaces(paths: readonly string[]): WorkspaceState {
  const workspaces = paths.map((path) => newWorkspace(path, 1));
  if (!validRoots(workspaces, 1))
    throw new EngineError("invalid_request", "Duplicate workspace path");
  return { workspaces, workspaceRevision: 1 };
}

function newWorkspace(path: string, binding: number): Workspace {
  return { key: `ws-${randomUUID().replaceAll("-", "")}`, path, binding };
}

export function validRoots(roots: readonly Workspace[], revision: number) {
  const paths = new Set<string>();
  const keys = new Set<string>();
  for (const { key, path, binding } of roots) {
    paths.add(process.platform === "win32" ? path.toLowerCase() : path);
    keys.add(key);
    if (key === "work" || binding > revision) return false;
  }
  return paths.size === roots.length && keys.size === roots.length;
}

export function updateWorkspaces(
  doc: WorkspaceState,
  patch: NonNullable<UpdateProjectRequest["workspaces"]>,
) {
  if (patch.revision !== doc.workspaceRevision)
    throw new EngineError("revision_conflict", "Workspace list changed");
  const prior = new Map(doc.workspaces.map((root) => [root.key, root]));
  const revision = doc.workspaceRevision + 1;
  const roots = patch.roots.map(({ key, path }) => {
    if (key === undefined) return newWorkspace(path, revision);
    const root = prior.get(key);
    if (!root) throw new EngineError("revision_conflict", "Unknown workspace identity");
    return root.path === path ? root : { key, path, binding: revision };
  });
  if (!validRoots(roots, revision))
    throw new EngineError("invalid_request", "Workspace paths and identities must be unique");
  if (
    roots.length === doc.workspaces.length &&
    roots.every((root, i) => root === doc.workspaces[i])
  )
    return;
  doc.workspaces = roots;
  doc.workspaceRevision = revision;
}
