import type {
  GitFileStatusCode,
  WorkspaceFile,
  WorkspaceGitEntry,
  WorkspaceTreeEntry,
} from "@eevee/protocol";
import { mimeForFilename } from "./preview.ts";

export type FileTreeNode<T> =
  | { kind: "folder"; name: string; path: string; children: FileTreeNode<T>[] }
  | { kind: "file"; name: string; path: string; file: T };

export type DiffLine =
  | { kind: "hunk"; text: string }
  | { kind: "meta"; text: string }
  | { kind: "add"; text: string; newLine: number }
  | { kind: "del"; text: string; oldLine: number }
  | { kind: "ctx"; text: string; oldLine: number; newLine: number };

const NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" });

function alphabetical(first: string, second: string): number {
  return NAME_COLLATOR.compare(first, second) || (first < second ? -1 : first > second ? 1 : 0);
}

export function splitFilePath(path: string) {
  const parts = path.split(/[/\\]+/);
  const name = parts.pop() ?? "";
  return { name, directory: parts.join("/") };
}

export function buildFileTree<T extends { path: string }>(files: readonly T[]): FileTreeNode<T>[] {
  type Directory = {
    folders: Map<string, Directory>;
    files: Map<string, T>;
  };
  const makeDirectory = (): Directory => ({ folders: new Map(), files: new Map() });
  const root = makeDirectory();
  for (const file of files) {
    const { name, directory } = splitFilePath(file.path);
    const folders = directory ? directory.split("/") : [];
    if (
      !name ||
      /^(?:[/\\]|[a-z]:)/i.test(file.path) ||
      name === "." ||
      name === ".." ||
      folders.some((part) => part === "." || part === "..")
    )
      continue;
    let current = root;
    for (const folder of folders) {
      let child = current.folders.get(folder);
      if (!child) {
        child = makeDirectory();
        current.folders.set(folder, child);
      }
      current = child;
    }
    if (!current.files.has(name)) current.files.set(name, file);
  }

  function children(directory: Directory, prefix: string): FileTreeNode<T>[] {
    return [
      ...[...directory.folders.entries()]
        .sort(([a], [b]) => alphabetical(a, b))
        .map(([name, folder]): FileTreeNode<T> => {
          const path = prefix + name;
          return { kind: "folder", name, path, children: children(folder, `${path}/`) };
        }),
      ...[...directory.files.entries()]
        .sort(([a], [b]) => alphabetical(a, b))
        .map(
          ([name, file]): FileTreeNode<T> => ({ kind: "file", name, path: prefix + name, file }),
        ),
    ];
  }
  return children(root, "");
}

export function compactFileTree<T>(nodes: readonly FileTreeNode<T>[]): FileTreeNode<T>[] {
  return nodes.map((node) => {
    if (node.kind === "file") return node;
    let name = node.name;
    let path = node.path;
    let currentChildren = node.children;
    while (currentChildren.length === 1 && currentChildren[0]?.kind === "folder") {
      const only = currentChildren[0];
      name = `${name}/${only.name}`;
      path = only.path;
      currentChildren = only.children;
    }
    return {
      kind: "folder",
      name,
      path,
      children: compactFileTree(currentChildren),
    };
  });
}

export function collectDirtyFolders(relPaths: Iterable<string>): Set<string> {
  const dirty = new Set<string>();
  for (const raw of relPaths) {
    const normalized = raw.replaceAll("\\", "/");
    if (!normalized) continue;
    dirty.add("");
    const parts = normalized.split("/");
    parts.pop();
    let current = "";
    for (const part of parts) {
      if (!part) continue;
      current = current ? `${current}/${part}` : part;
      dirty.add(current);
    }
  }
  return dirty;
}

export function filterFileTree<T>(
  nodes: readonly FileTreeNode<T>[],
  predicate: (file: T) => boolean,
): FileTreeNode<T>[] {
  const result: FileTreeNode<T>[] = [];
  for (const node of nodes) {
    if (node.kind === "file") {
      if (predicate(node.file)) result.push(node);
    } else {
      const children = filterFileTree(node.children, predicate);
      if (children.length > 0) result.push({ ...node, children });
    }
  }
  return result;
}

export function ancestorDirs(relPath: string): string[] {
  const normalized = relPath.replaceAll("\\", "/");
  const parts = normalized.split("/");
  parts.pop();
  const ancestors: string[] = [];
  let current = "";
  for (const part of parts) {
    if (!part) continue;
    current = current ? `${current}/${part}` : part;
    ancestors.push(current);
  }
  return ancestors;
}

export function workspaceFileFromGitEntry(
  workspace: number,
  rootName: string,
  entry: WorkspaceGitEntry,
  prefixed: boolean,
): WorkspaceFile {
  const { name, directory: relDir } = splitFilePath(entry.relPath);
  return {
    workspace,
    path: entry.relPath,
    name,
    dir: prefixed ? (relDir ? `${rootName}/${relDir}` : rootName) : relDir,
    label: prefixed ? `${rootName}/${entry.relPath}` : entry.relPath,
    mimeType: mimeForFilename(name),
    size: 0,
  };
}

export function buildGitChangedTree(
  workspace: number,
  rootName: string,
  entries: readonly WorkspaceGitEntry[],
  prefixed: boolean,
): FileTreeNode<WorkspaceFile>[] {
  const files = entries.map((entry) =>
    workspaceFileFromGitEntry(workspace, rootName, entry, prefixed),
  );
  return compactFileTree(buildFileTree(files));
}

export type DirectorySnapshot = {
  readonly status: "loading" | "loaded" | "error";
  readonly entries: readonly WorkspaceTreeEntry[];
  readonly truncated: boolean;
  readonly total: number;
  readonly error?: string;
};

export type WorkspaceGitInfo = {
  readonly isGitRepo: boolean;
  readonly statusByPath: ReadonlyMap<string, GitFileStatusCode>;
  readonly dirtyFolders: ReadonlySet<string>;
  readonly entries: readonly WorkspaceGitEntry[];
};

export type FlatTreeRow =
  | {
      readonly kind: "root";
      readonly key: string;
      readonly workspace: number;
      readonly directory: string;
      readonly name: string;
      readonly depth: 0;
      readonly expanded: boolean;
      readonly hasChanges: boolean;
      readonly loading: boolean;
    }
  | {
      readonly kind: "folder";
      readonly key: string;
      readonly workspace: number;
      readonly directory: string;
      readonly path: string;
      readonly parentKey: string;
      readonly name: string;
      readonly depth: number;
      readonly expanded: boolean;
      readonly hasChanges: boolean;
      readonly ignored: boolean;
      readonly loading: boolean;
    }
  | {
      readonly kind: "file";
      readonly key: string;
      readonly workspace: number;
      readonly directory: string;
      readonly path: string;
      readonly parentKey: string;
      readonly name: string;
      readonly depth: number;
      readonly file: WorkspaceFile;
      readonly gitStatus?: GitFileStatusCode;
      readonly ignored: boolean;
    }
  | {
      readonly kind: "notice";
      readonly key: string;
      readonly parentKey: string;
      readonly depth: number;
      readonly kindNotice: "empty" | "loading" | "truncated" | "error";
      readonly text?: string;
      readonly shown?: number;
      readonly total?: number;
    };

export const treeDirKey = (workspace: number, dir: string) => `${workspace}\0${dir}`;

export function flattenLazyWorkspaceTree(params: {
  workspace: number;
  directory: string;
  rootName: string;
  dirCache: ReadonlyMap<string, DirectorySnapshot>;
  expandedDirs: ReadonlySet<string>;
  git?: WorkspaceGitInfo;
}): FlatTreeRow[] {
  const { workspace, directory, rootName, dirCache, expandedDirs, git } = params;
  const rootKey = treeDirKey(workspace, "");
  const rootExpanded = expandedDirs.has(rootKey);
  const rootSnapshot = dirCache.get(rootKey);
  const rows: FlatTreeRow[] = [
    {
      kind: "root",
      key: rootKey,
      workspace,
      directory,
      name: rootName,
      depth: 0,
      expanded: rootExpanded,
      hasChanges: Boolean(git?.isGitRepo && git.dirtyFolders.has("")),
      loading: rootExpanded && rootSnapshot?.status === "loading",
    },
  ];
  if (!rootExpanded) return rows;

  function pushDirChildren(dirPath: string, parentKey: string, depth: number) {
    const snap = dirCache.get(treeDirKey(workspace, dirPath));
    if (!snap || snap.status === "loading") {
      rows.push({
        kind: "notice",
        key: `loading:${workspace}\0${dirPath}`,
        parentKey,
        depth,
        kindNotice: "loading",
      });
      return;
    }
    if (snap.status === "error") {
      rows.push({
        kind: "notice",
        key: `error:${workspace}\0${dirPath}`,
        parentKey,
        depth,
        kindNotice: "error",
        text: snap.error ?? "Failed to load directory.",
      });
      return;
    }
    if (snap.entries.length === 0) {
      rows.push({
        kind: "notice",
        key: `empty:${workspace}\0${dirPath}`,
        parentKey,
        depth,
        kindNotice: "empty",
      });
      return;
    }

    for (const entry of snap.entries) {
      if (entry.kind === "folder") {
        let name = entry.name;
        let path = entry.path;
        let ignored = Boolean(entry.ignored);
        let childSnap = dirCache.get(treeDirKey(workspace, path));
        while (
          childSnap?.status === "loaded" &&
          !childSnap.truncated &&
          childSnap.entries.length === 1 &&
          childSnap.entries[0]?.kind === "folder" &&
          Boolean(childSnap.entries[0].ignored) === ignored
        ) {
          const only = childSnap.entries[0];
          name = `${name}/${only.name}`;
          path = only.path;
          ignored = Boolean(only.ignored);
          childSnap = dirCache.get(treeDirKey(workspace, path));
        }

        const key = treeDirKey(workspace, path);
        const expanded = expandedDirs.has(key);
        const loading = expanded && childSnap?.status === "loading";
        rows.push({
          kind: "folder",
          key,
          workspace,
          directory,
          path,
          parentKey,
          name,
          depth,
          expanded,
          hasChanges: Boolean(git?.isGitRepo && git.dirtyFolders.has(path)),
          ignored,
          loading,
        });
        if (expanded) {
          pushDirChildren(path, key, depth + 1);
        }
      } else {
        rows.push({
          kind: "file",
          key: `file:${workspace}\0${entry.path}`,
          workspace,
          directory,
          path: entry.path,
          parentKey,
          name: entry.name,
          depth,
          file: {
            workspace: entry.workspace,
            path: entry.path,
            name: entry.name,
            dir: entry.dir,
            label: entry.label,
            mimeType: entry.mimeType,
            size: entry.size,
          },
          gitStatus: git?.isGitRepo ? git.statusByPath.get(entry.path) : undefined,
          ignored: Boolean(entry.ignored),
        });
      }
    }

    if (snap.truncated) {
      rows.push({
        kind: "notice",
        key: `truncated:${workspace}\0${dirPath}`,
        parentKey,
        depth,
        kindNotice: "truncated",
        shown: snap.entries.length,
        total: snap.total,
      });
    }
  }

  pushDirChildren("", rootKey, 1);
  return rows;
}

export function flattenChangedWorkspaceTree(params: {
  workspace: number;
  directory: string;
  rootName: string;
  nodes: readonly FileTreeNode<WorkspaceFile>[];
  collapsedDirs: ReadonlySet<string>;
  git: WorkspaceGitInfo;
}): FlatTreeRow[] {
  const { workspace, directory, rootName, nodes, collapsedDirs, git } = params;
  if (nodes.length === 0) return [];
  const rootKey = treeDirKey(workspace, "");
  const rootExpanded = !collapsedDirs.has(rootKey);
  const rows: FlatTreeRow[] = [
    {
      kind: "root",
      key: rootKey,
      workspace,
      directory,
      name: rootName,
      depth: 0,
      expanded: rootExpanded,
      hasChanges: true,
      loading: false,
    },
  ];
  if (!rootExpanded) return rows;

  function walk(list: readonly FileTreeNode<WorkspaceFile>[], parentKey: string, depth: number) {
    for (const node of list) {
      if (node.kind === "folder") {
        const key = treeDirKey(workspace, node.path);
        const expanded = !collapsedDirs.has(key);
        rows.push({
          kind: "folder",
          key,
          workspace,
          directory,
          path: node.path,
          parentKey,
          name: node.name,
          depth,
          expanded,
          hasChanges: true,
          ignored: false,
          loading: false,
        });
        if (expanded) walk(node.children, key, depth + 1);
      } else {
        rows.push({
          kind: "file",
          key: `file:${workspace}\0${node.file.path}`,
          workspace,
          directory,
          path: node.file.path,
          parentKey,
          name: node.name,
          depth,
          file: node.file,
          gitStatus: git.statusByPath.get(node.file.path),
          ignored: false,
        });
      }
    }
  }

  walk(nodes, rootKey, 1);
  return rows;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function parseUnifiedDiff(raw: string): DiffLine[] {
  if (!raw) return [];
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();

  const parsed: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of lines) {
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      parsed.push({ kind: "hunk", text: line });
      continue;
    }
    if (!inHunk) {
      continue;
    }
    if (line.startsWith("+")) {
      parsed.push({ kind: "add", text: line.slice(1), newLine });
      newLine += 1;
    } else if (line.startsWith("-")) {
      parsed.push({ kind: "del", text: line.slice(1), oldLine });
      oldLine += 1;
    } else if (line.startsWith("\\")) {
      parsed.push({ kind: "meta", text: line });
    } else {
      const text = line.startsWith(" ") ? line.slice(1) : line;
      parsed.push({ kind: "ctx", text, oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    }
  }

  return parsed;
}
