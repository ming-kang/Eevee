import type {
  GitFileStatusCode,
  WorkspaceFile,
  WorkspaceGitEntry,
  WorkspaceTreeSnapshot,
} from "@eevee/protocol";
import { mimeForFilename } from "./preview.ts";
import { removeStorage, removeStoragePrefix } from "./storage.ts";

export type WorkspaceGitInfo = {
  readonly isGitRepo: boolean;
  readonly statusByPath: ReadonlyMap<string, GitFileStatusCode>;
  readonly entries: readonly WorkspaceGitEntry[];
};

export type PierreGitStatus =
  | "added"
  | "deleted"
  | "ignored"
  | "modified"
  | "renamed"
  | "untracked";

export type PierreGitStatusEntry = {
  readonly path: string;
  readonly status: PierreGitStatus;
};

export function splitFilePath(path: string) {
  const parts = path.split("/");
  const name = parts.pop() ?? "";
  return { name, directory: parts.join("/") };
}

export function ancestorDirPaths(path: string): string[] {
  const normalized = path.replace(/\/+$/, "");
  const parts = normalized.split("/");
  parts.pop();
  const ancestors: string[] = [];
  let current = "";
  for (const part of parts) {
    if (!part) continue;
    current = current ? `${current}/${part}` : part;
    ancestors.push(`${current}/`);
  }
  return ancestors;
}

export function collectAllAncestorDirPaths(paths: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const path of paths) {
    if (path.endsWith("/")) {
      dirs.add(path);
    }
    for (const ancestor of ancestorDirPaths(path)) {
      dirs.add(ancestor);
    }
  }
  return [...dirs];
}

export function mapGitStatusToPierre(code: GitFileStatusCode): PierreGitStatus {
  switch (code) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "M":
      return "modified";
    case "R":
      return "renamed";
    case "U":
      return "untracked";
  }
}

function uniqueRootSegments(
  items: readonly { readonly workspace: number; readonly rootName: string }[],
): Map<number, string> {
  const name = ({ rootName, workspace }: (typeof items)[number]) =>
    rootName || `workspace-${workspace + 1}`;
  const reserved = new Set(items.map(name));
  const seen = new Map<string, number>();
  const result = new Map<number, string>();
  for (const item of items) {
    const base = name(item);
    let next = (seen.get(base) ?? 0) + 1;
    while (next > 1 && reserved.has(`${base} (${next})`)) next++;
    seen.set(base, next);
    result.set(item.workspace, next === 1 ? base : `${base} (${next})`);
  }
  return result;
}

export type PierreTreeData = {
  readonly paths: readonly string[];
  readonly gitStatus: readonly PierreGitStatusEntry[];
  readonly rootDirs: readonly string[];
  readonly truncated: boolean;
  readonly resolveFile: (treePath: string) => WorkspaceFile | undefined;
  readonly toTreePath: (workspace: number, relPath: string) => string | undefined;
};

export function buildPierreTreeData(params: {
  readonly snapshots: readonly WorkspaceTreeSnapshot[];
  readonly workspaceCount: number;
  readonly selectedWorkspace: number;
  readonly gitByWorkspace: ReadonlyMap<number, WorkspaceGitInfo>;
  readonly changedOnly: boolean;
}): PierreTreeData {
  const { snapshots, workspaceCount, selectedWorkspace, gitByWorkspace, changedOnly } = params;
  const multiRoot = selectedWorkspace < 0 && workspaceCount > 1;
  const activeSnapshots = snapshots.filter(
    (snap) => selectedWorkspace < 0 || snap.workspace === selectedWorkspace,
  );
  const rootByWorkspace = multiRoot ? uniqueRootSegments(activeSnapshots) : undefined;
  const workspaceByRoot = new Map<
    string,
    { readonly workspace: number; readonly rootName: string }
  >();
  const rootDirs: string[] = [];

  const pathSet = new Set<string>();
  const paths: string[] = [];
  const gitStatus: PierreGitStatusEntry[] = [];
  let truncated = false;

  const addPath = (path: string) => {
    if (!path || pathSet.has(path)) return;
    pathSet.add(path);
    paths.push(path);
  };

  for (const snap of activeSnapshots) {
    const prefix = rootByWorkspace
      ? `${rootByWorkspace.get(snap.workspace) ?? snap.rootName}/`
      : "";
    if (rootByWorkspace) {
      const seg = rootByWorkspace.get(snap.workspace) ?? snap.rootName;
      workspaceByRoot.set(seg, { workspace: snap.workspace, rootName: snap.rootName });
      rootDirs.push(`${seg}/`);
    }

    const wsGit = gitByWorkspace.get(snap.workspace);
    const gitEntries = wsGit?.isGitRepo ? wsGit.entries : [];

    if (changedOnly) {
      for (const entry of gitEntries) {
        const treePath = `${prefix}${entry.relPath}`;
        addPath(treePath);
        gitStatus.push({ path: treePath, status: mapGitStatusToPierre(entry.status) });
      }
    } else {
      if (snap.truncated) truncated = true;
      if (snap.paths.length === 0 && prefix) {
        addPath(prefix);
      } else {
        for (const relPath of snap.paths) {
          addPath(`${prefix}${relPath}`);
        }
      }
      for (const entry of gitEntries) {
        const treePath = `${prefix}${entry.relPath}`;
        addPath(treePath);
        gitStatus.push({ path: treePath, status: mapGitStatusToPierre(entry.status) });
      }
    }
  }

  const singleSnapshot = !multiRoot ? activeSnapshots[0] : undefined;
  const prefixedLabel = workspaceCount > 1;

  const resolveFile = (treePath: string): WorkspaceFile | undefined => {
    const normalized = treePath.replace(/^\/+/, "");
    if (!normalized || normalized.endsWith("/")) return undefined;

    let workspace: number;
    let rootName: string;
    let relPath: string;

    if (multiRoot) {
      const slash = normalized.indexOf("/");
      if (slash <= 0 || slash === normalized.length - 1) return undefined;
      const rootSeg = normalized.slice(0, slash);
      const mapped = workspaceByRoot.get(rootSeg);
      if (!mapped) return undefined;
      workspace = mapped.workspace;
      rootName = mapped.rootName;
      relPath = normalized.slice(slash + 1);
    } else {
      if (!singleSnapshot) return undefined;
      workspace = singleSnapshot.workspace;
      rootName = singleSnapshot.rootName;
      relPath = normalized;
    }

    const { name, directory } = splitFilePath(relPath);
    if (!name) return undefined;
    return {
      workspace,
      path: relPath,
      name,
      dir: prefixedLabel ? (directory ? `${rootName}/${directory}` : rootName) : directory,
      label: prefixedLabel ? `${rootName}/${relPath}` : relPath,
      mimeType: mimeForFilename(name),
      size: 0,
    };
  };

  const toTreePath = (workspace: number, relPath: string): string | undefined => {
    if (!relPath) return undefined;
    if (selectedWorkspace >= 0 && workspace !== selectedWorkspace) return undefined;
    if (!multiRoot) {
      return singleSnapshot && singleSnapshot.workspace === workspace ? relPath : undefined;
    }
    const seg = rootByWorkspace?.get(workspace);
    return seg ? `${seg}/${relPath}` : undefined;
  };

  return {
    paths,
    gitStatus,
    rootDirs,
    truncated,
    resolveFile,
    toTreePath,
  };
}

type TreeExpansionStorage = Pick<Storage, "length" | "key" | "removeItem">;

export function treeExpansionStorageKey(expansionKey: string) {
  return `eevee:pierre-tree-open:${expansionKey}`;
}

function sessionStore(): TreeExpansionStorage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

export function clearProjectTreeExpansion(
  projectId: string,
  storage: TreeExpansionStorage | undefined = sessionStore(),
) {
  if (storage === undefined) return;
  removeStorage(treeExpansionStorageKey(projectId), storage);
  removeStoragePrefix(treeExpansionStorageKey(`[${JSON.stringify(projectId)},`), storage);
}
