import { basename, dirname, join } from "node:path";
import { stripBom } from "../shared/json.ts";
import {
  canonicalizePath,
  type GitPaths,
  isFile,
  isPathWithin,
  type PromptContextOptions,
  pathKey,
  pathsEqual,
  type ResolvedWorkspace,
  readTextFile,
  resolveWorkspaces,
} from "./git-worktree.ts";

export const CONTEXT_FILE = "AGENTS.md";
export const CONTEXT_FILENAMES = [
  "AGENTS.override.md",
  "AGENTS.md",
  "AGENTS.MD",
  "CLAUDE.md",
  "CLAUDE.MD",
] as const;

export type ContextFile = {
  readonly path: string;
  readonly content: string;
  readonly workspace?: string;
};

async function loadContextFileFromDir(
  dir: string,
): Promise<{ path: string; content: string } | undefined> {
  const candidates = CONTEXT_FILENAMES.map((filename) => join(dir, filename));
  const matches = await Promise.all(candidates.map((candidate) => isFile(candidate)));
  for (let index = 0; index < candidates.length; index++) {
    if (!matches[index]) continue;
    const candidate = candidates[index];
    if (candidate === undefined) continue;
    const raw = await readTextFile(candidate);
    if (raw !== undefined) {
      return { path: candidate, content: stripBom(raw) };
    }
  }
  return undefined;
}

async function findShadowedContextFile(
  gitPaths: GitPaths | undefined,
  loadDir: (dir: string) => Promise<{ path: string; content: string } | undefined>,
): Promise<string | undefined> {
  if (gitPaths === undefined) return undefined;
  const commonGitDir = await canonicalizePath(gitPaths.commonGitDir);
  const worktreeRoot = await canonicalizePath(gitPaths.repoDir);
  const mainRepoRoot = dirname(commonGitDir);
  if (!isPathWithin(mainRepoRoot, worktreeRoot) || pathsEqual(worktreeRoot, mainRepoRoot)) {
    return undefined;
  }
  if (!pathsEqual(await canonicalizePath(join(mainRepoRoot, ".git")), commonGitDir)) {
    return undefined;
  }
  const worktreeContextFile = await loadDir(worktreeRoot);
  return worktreeContextFile === undefined
    ? undefined
    : join(mainRepoRoot, basename(worktreeContextFile.path));
}

export async function discoverContextFilesForWorkspaces(
  options: PromptContextOptions,
  workspaces: readonly ResolvedWorkspace[],
): Promise<ContextFile[]> {
  const found: ContextFile[] = [];
  const seen = new Set<string>();

  const contextDirCache = new Map<string, Promise<{ path: string; content: string } | undefined>>();
  const loadDirCached = (dir: string) => {
    const key = pathKey(dir);
    let pending = contextDirCache.get(key);
    if (pending === undefined) {
      pending = loadContextFileFromDir(dir);
      contextDirCache.set(key, pending);
    }
    return pending;
  };

  const canonicalCache = new Map<string, Promise<string>>();
  const canonicalizeCached = (path: string) => {
    const key = pathKey(path);
    let pending = canonicalCache.get(key);
    if (pending === undefined) {
      pending = canonicalizePath(path);
      canonicalCache.set(key, pending);
    }
    return pending;
  };

  const multipleWorkspaces = workspaces.length > 1;
  const [globalFile, workspaceResults] = await Promise.all([
    options.globalDir === undefined ? Promise.resolve(undefined) : loadDirCached(options.globalDir),
    Promise.all(
      workspaces.map(async (workspace) => {
        const [shadowedContextFile, candidates] = await Promise.all([
          findShadowedContextFile(workspace.gitPaths, loadDirCached),
          Promise.all(workspace.rootToLeafAncestors.map((dir) => loadDirCached(dir))),
        ]);
        return { workspace, shadowedContextFile, candidates };
      }),
    ),
  ]);

  if (globalFile !== undefined) {
    seen.add(pathKey(await canonicalizeCached(globalFile.path)));
    found.push(globalFile);
  }

  for (const { workspace, shadowedContextFile, candidates } of workspaceResults) {
    for (let index = 0; index < workspace.rootToLeafAncestors.length; index++) {
      const candidate = candidates[index];
      if (candidate === undefined) continue;
      const dir = workspace.rootToLeafAncestors[index];
      if (dir === undefined) continue;
      const canonicalDir = await canonicalizeCached(dir);
      // Compare the directory's real path: a worktree context file symlinked to the main repo resolves to the shadowed path.
      const isShadowed =
        shadowedContextFile !== undefined &&
        pathsEqual(join(canonicalDir, basename(candidate.path)), shadowedContextFile);
      if (isShadowed) continue;

      const canonical = pathKey(await canonicalizeCached(candidate.path));
      if (seen.has(canonical)) continue;
      seen.add(canonical);

      if (!multipleWorkspaces) {
        found.push(candidate);
        continue;
      }
      const matchingWorkspaces = workspaces.filter((ws) =>
        isPathWithin(canonicalDir, ws.canonical),
      );
      found.push(
        matchingWorkspaces.length === 1
          ? { ...candidate, workspace: workspace.resolved }
          : candidate,
      );
    }
  }

  return found;
}

export async function discoverContextFiles(options: PromptContextOptions): Promise<ContextFile[]> {
  const workspaces = await resolveWorkspaces(options.workspaces);
  return discoverContextFilesForWorkspaces(options, workspaces);
}
