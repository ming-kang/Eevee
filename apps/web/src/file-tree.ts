export type FileTreeNode<T> =
  | { kind: "folder"; name: string; path: string; children: FileTreeNode<T>[] }
  | { kind: "file"; name: string; path: string; file: T };

export type DiffLine =
  | { kind: "hunk"; text: string }
  | { kind: "meta"; text: string }
  | { kind: "add"; text: string; newLine: number }
  | { kind: "del"; text: string; oldLine: number }
  | { kind: "ctx"; text: string; oldLine: number; newLine: number };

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
      [...folders, name].some((part) => part === "." || part === "..")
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

  const alphabetical = (first: string, second: string) =>
    first.localeCompare(second, undefined, { sensitivity: "base" }) || first.localeCompare(second);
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
