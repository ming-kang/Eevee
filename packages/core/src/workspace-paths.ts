import type { Stats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { errorCode } from "@eevee/agent";
import { formatEeveeRef, type Workspace, type WorkspaceKey, workspaceRoot } from "@eevee/protocol";

export type WorkspaceFileRef = { readonly workspace?: string; readonly path: string };
export type WorkspacePath = { readonly workspace: WorkspaceKey; readonly path: string };
export type WorkspaceLocation = {
  readonly target: WorkspacePath;
  readonly nativePath: string;
  readonly binding: number;
  readonly stats?: Stats;
};

type Options = {
  intent?: "existing" | "directory" | "create";
  isDeleted?: (workspace: string, path: string) => Promise<boolean>;
  snapshot?: readonly Workspace[];
};

export class WorkspacePathError extends Error {
  readonly code:
    | "workspace_not_found"
    | "file_not_found"
    | "workspace_unreadable"
    | "path_outside_workspace"
    | "ambiguous_workspace"
    | "not_a_directory"
    | "not_a_file";
  readonly path: string;
  readonly candidates: readonly WorkspacePath[];

  constructor(
    code: WorkspacePathError["code"],
    path: string,
    message: string,
    candidates: readonly WorkspacePath[] = [],
  ) {
    super(message);
    this.code = code;
    this.path = path;
    this.candidates = candidates;
  }
}

export function isContainedIn(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function outside(path: string): never {
  throw new WorkspacePathError(
    "path_outside_workspace",
    path,
    `Expected a path inside the workspace: ${path}`,
  );
}

function unreadable(path: string): never {
  throw new WorkspacePathError(
    "workspace_unreadable",
    path,
    `Workspace path is unreadable: ${path}`,
  );
}

function missing(path: string): never {
  throw new WorkspacePathError("file_not_found", path, `Workspace file not found: ${path}`);
}

function checkRelative(path: string) {
  if (path.includes("\0") || (sep === "\\" && path.includes("\\"))) outside(path);
  for (const part of path.split("/")) {
    if (!part || part === "." || part === ".." || /^[a-z]:/i.test(part)) outside(path);
    if (
      process.platform === "win32" &&
      (/:|[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
    )
      outside(path);
  }
}

function notDirectory(path: string): never {
  throw new WorkspacePathError("not_a_directory", path, `Not a directory: ${path}`);
}

async function creationPath(root: string, file: string, path: string) {
  let current = file;
  while (current !== root) {
    const info = await lstat(current).catch((error: unknown) => {
      if (errorCode(error) === "ENOTDIR") notDirectory(path);
      if (errorCode(error) !== "ENOENT") unreadable(path);
    });
    if (info) {
      const ancestor = await realpath(current).catch(() => outside(path));
      if (!isContainedIn(root, ancestor)) outside(path);
      if (current === file) unreadable(path);
      const directory = info.isSymbolicLink()
        ? await stat(ancestor).catch(() => unreadable(path))
        : info;
      if (!directory.isDirectory()) notDirectory(path);
      return resolve(ancestor, relative(current, file));
    }
    current = dirname(current);
  }
  return file;
}

export async function resolveWorkspaceMember(
  root: string,
  path: string,
  intent: "existing" | "directory" | "create" | "git" = "existing",
) {
  if (path || intent !== "directory") checkRelative(path);
  const realRoot = await realpath(root).catch(() => unreadable(root));
  if (!path) return { nativePath: realRoot, exists: true };
  const file = resolve(realRoot, path);
  if (!isContainedIn(realRoot, file)) outside(path);
  const nativePath = await realpath(file).catch((error: unknown) => {
    const code = errorCode(error);
    if (code === "ENOTDIR" && intent === "create") notDirectory(path);
    if (code !== "ENOENT" && code !== "ENOTDIR") unreadable(path);
  });
  if (!nativePath) {
    if (intent !== "create" && intent !== "git") return;
    return { nativePath: await creationPath(realRoot, file, path), exists: false };
  }
  if (!isContainedIn(realRoot, nativePath)) outside(path);
  return { nativePath, exists: true };
}

function candidates(
  roots: readonly Workspace[],
  { workspace, path }: WorkspaceFileRef,
  intent: Options["intent"],
): WorkspacePath[] {
  if (workspace === undefined && (intent === "create" || !path))
    throw new WorkspacePathError(
      "workspace_not_found",
      path,
      "Specify ?workspace=<key> to select a workspace root.",
    );
  if (workspace !== undefined) {
    const selected = workspaceRoot(roots, workspace);
    if (!selected)
      throw new WorkspacePathError(
        "workspace_not_found",
        path,
        `Unknown workspace: ${workspace}. Check the project roots.`,
      );
    return [{ workspace: selected.key, path }];
  }
  const targets: WorkspacePath[] = [];
  for (const root of roots) {
    targets.push({ workspace: root.key, path });
    const label = `${basename(resolve(root.path))}/`;
    if (path.startsWith(label))
      targets.push({ workspace: root.key, path: path.slice(label.length) });
  }
  return targets;
}

export async function locateWorkspacePath(
  workspaces: readonly Workspace[],
  ref: WorkspaceFileRef,
  options: Options = {},
): Promise<WorkspaceLocation> {
  let match: WorkspaceLocation | undefined;
  for (const target of candidates(options.snapshot ?? workspaces, ref, options.intent)) {
    const root = workspaceRoot(workspaces, target.workspace);
    if (!root)
      throw new WorkspacePathError(
        "workspace_not_found",
        ref.path,
        `Workspace ${target.workspace} was removed.`,
      );
    const intent = !target.path ? "directory" : options.isDeleted ? "git" : options.intent;
    const result = await resolveWorkspaceMember(root.path, target.path, intent);
    if (!result) continue;
    if (!result.exists && intent === "git" && !(await options.isDeleted?.(root.path, target.path)))
      continue;
    const { nativePath } = result;
    const stats = result.exists
      ? await stat(nativePath).catch(() => unreadable(target.path))
      : undefined;
    if (stats && !stats.isFile() && !stats.isDirectory())
      throw new WorkspacePathError(
        "not_a_file",
        target.path,
        `Not a regular workspace file: ${target.path}`,
      );
    if (!target.path && !stats?.isDirectory()) notDirectory(root.path);
    if (match) {
      const choices = [match.target, target];
      const links = choices.map((choice) => formatEeveeRef({ kind: "file", ...choice }));
      throw new WorkspacePathError(
        "ambiguous_workspace",
        ref.path,
        `Ambiguous workspace path: ${ref.path}. Specify a workspace key, e.g. ${links.join(" or ")}.`,
        choices,
      );
    }
    match = { target, binding: root.binding, nativePath, stats };
  }
  if (!match) missing(ref.path);
  if (options.intent === "directory" && !match.stats?.isDirectory()) notDirectory(ref.path);
  if (options.intent === "create" && match.stats?.isDirectory())
    throw new WorkspacePathError("not_a_file", ref.path, `Cannot write a directory: ${ref.path}`);
  return match;
}
