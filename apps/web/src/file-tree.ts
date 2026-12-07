export type FileTreeNode<T> =
  | { kind: "folder"; name: string; path: string; children: FileTreeNode<T>[] }
  | { kind: "file"; name: string; path: string; file: T };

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
