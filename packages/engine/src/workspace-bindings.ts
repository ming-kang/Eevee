import { type ProjectSummary, type UpdateProjectRequest, WorkspaceId } from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";

type WorkspaceState = Pick<ProjectSummary, "workspaceRevision" | "workspaces"> & {
  workspaceSerial: number;
};

export function initialWorkspaces(paths: readonly string[]): WorkspaceState {
  const workspaces = paths.map((path, i) => ({ key: WorkspaceId.from(i + 1), path, binding: 1 }));
  const state = { workspaces, workspaceRevision: 1, workspaceSerial: paths.length };
  if (!validRoots(state)) throw new EngineError("invalid_request", "Duplicate workspace path");
  return state;
}

export function validRoots({ workspaces, workspaceRevision, workspaceSerial }: WorkspaceState) {
  const paths = new Set<string>();
  const keys = new Set<string>();
  for (const { key, path, binding } of workspaces) {
    paths.add(process.platform === "win32" ? path.toLowerCase() : path);
    keys.add(key);
    if (
      !WorkspaceId.is(key) ||
      WorkspaceId.number(key) > workspaceSerial ||
      binding > workspaceRevision
    )
      return false;
  }
  return paths.size === workspaces.length && keys.size === workspaces.length;
}

export function updateWorkspaces(
  doc: WorkspaceState,
  patch: NonNullable<UpdateProjectRequest["workspaces"]>,
) {
  if (patch.revision !== doc.workspaceRevision)
    throw new EngineError("revision_conflict", "Workspace list changed");
  const prior = new Map(doc.workspaces.map((root) => [root.key, root]));
  const revision = doc.workspaceRevision + 1;
  let serial = doc.workspaceSerial;
  const roots = patch.roots.map(({ key, path }) => {
    if (key === undefined) return { key: WorkspaceId.from(++serial), path, binding: revision };
    const root = prior.get(key);
    if (!root) throw new EngineError("revision_conflict", "Unknown workspace identity");
    return root.path === path ? root : { key, path, binding: revision };
  });
  const next = { workspaces: roots, workspaceRevision: revision, workspaceSerial: serial };
  if (!validRoots(next))
    throw new EngineError("invalid_request", "Workspace paths and identities must be unique");
  if (
    roots.length === doc.workspaces.length &&
    roots.every((root, i) => root === doc.workspaces[i])
  )
    return;
  Object.assign(doc, next);
}
