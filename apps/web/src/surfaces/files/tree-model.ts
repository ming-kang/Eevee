import type {
  GitFileStatusCode,
  Workspace,
  WorkspaceFile,
  WorkspaceGitStatus,
  WorkspaceKey,
  WorkspaceTreeSnapshot,
} from "@eevee/protocol";
import { rootLabels, rootPrefix } from "../../lib/workspace-labels.ts";

export type FileRef = { workspace: WorkspaceKey; path: string };
export type TreeRow = FileRef & {
  id: string;
  parent?: string;
  name: string;
  label: string;
  depth: number;
  directory: boolean;
  status?: GitFileStatusCode;
  changed?: boolean;
};
export const rowId = ({ workspace, path }: FileRef) => `${workspace}/${path}`;
export const basename = (path: string) =>
  path
    .replace(/[/\\]+$/, "")
    .split(/[/\\]/)
    .at(-1) || path;
export function absolutePath(root: string, path: string) {
  const separator = /^(?:[a-z]:|\\\\)/i.test(root) ? "\\" : "/";
  return root.replace(/[/\\]+$/, "") + separator + path.replaceAll("/", separator);
}
function pathLabel(root: string, path: string, multi: boolean) {
  if (!path) return root;
  return multi ? rootPrefix(root) + path : path;
}
export function parents(ref: FileRef) {
  const segments = ref.path.split("/");
  const path = [""];
  for (let i = 1; i < segments.length; i++) path.push(segments.slice(0, i).join("/"));
  return path.map((item) => rowId({ workspace: ref.workspace, path: item }));
}
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const compare = (a: TreeRow, b: TreeRow) =>
  Number(b.directory) - Number(a.directory) || byName.compare(a.name, b.name);

export function buildIndex(
  roots: readonly Workspace[],
  snapshots: readonly WorkspaceTreeSnapshot[],
  statuses: readonly WorkspaceGitStatus[],
  reveal?: FileRef & { directory?: boolean },
) {
  const labels = rootLabels(roots);
  const children = new Map<string, TreeRow[]>();
  const rows = new Map<string, TreeRow>();
  const changes: TreeRow[] = [];
  for (const { key: workspace, path: directory } of roots) {
    const rootName = labels.get(workspace) ?? directory;
    const ensure = (path: string, folder: boolean, status?: GitFileStatusCode): TreeRow => {
      const id = rowId({ workspace, path });
      const known = rows.get(id);
      if (known) {
        if (status) known.status = status;
        return known;
      }
      const split = path.lastIndexOf("/");
      const parent = path ? ensure(path.slice(0, Math.max(0, split)), true) : undefined;
      const row: TreeRow = {
        workspace,
        path,
        id,
        parent: parent?.id,
        depth: parent ? parent.depth + 1 : 0,
        name: path ? path.slice(split + 1) : rootName,
        label: pathLabel(rootName, path, roots.length > 1),
        directory: folder,
        status,
      };
      rows.set(id, row);
      const key = parent?.id ?? "";
      const list = children.get(key) ?? [];
      list.push(row);
      children.set(key, list);
      return row;
    };
    ensure("", true);
    for (const path of snapshots.find((item) => item.workspace === workspace)?.paths ?? []) {
      ensure(path.replace(/\/$/, ""), path.endsWith("/"));
    }
    const git = statuses.find((item) => item.workspace === workspace && item.isGitRepo);
    for (const entry of git?.entries ?? []) {
      const row = ensure(entry.relPath, false, entry.status);
      changes.push(row);
      for (
        let item: TreeRow | undefined = row;
        item && !item.changed;
        item = item.parent ? rows.get(item.parent) : undefined
      )
        item.changed = true;
    }
    if (reveal?.workspace === workspace) ensure(reveal.path, !!reveal.directory);
  }
  for (const [key, items] of children) if (key) items.sort(compare);
  return { rows, children, changes };
}
export type TreeIndex = ReturnType<typeof buildIndex>;
export function visibleRows(
  index: TreeIndex,
  workspace: WorkspaceKey | undefined,
  expanded: ReadonlySet<string>,
  changedOnly: boolean,
) {
  const output: TreeRow[] = [];
  function visit(key: string) {
    for (const row of index.children.get(key) ?? []) {
      if (changedOnly && !row.changed) continue;
      output.push(workspace ? { ...row, depth: row.depth - 1 } : row);
      if (row.directory && expanded.has(row.id)) visit(row.id);
    }
  }
  visit(workspace ? `${workspace}/` : "");
  return output;
}
export function fileMatches(
  index: TreeIndex,
  workspace: WorkspaceKey | undefined,
  changedOnly: boolean,
  query: string,
  extra: readonly WorkspaceFile[] = [],
) {
  const terms = query.trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase().split(/\s+/);
  const hits = new Map<string, { row: TreeRow; score: number }>();
  function add(row: TreeRow, remote = false) {
    if (row.directory || (workspace && workspace !== row.workspace) || (changedOnly && !row.status))
      return;
    const name = row.name.toLowerCase(),
      path = (workspace ? row.path : row.label).toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (name === term) continue;
      if (name.startsWith(term)) score += 1;
      else if (name.includes(term)) score += 2;
      else if (path.startsWith(term) || path.includes(`/${term}`)) score += 3;
      else if (path.includes(term)) score += 4;
      else {
        score = Infinity;
        break;
      }
    }
    if (remote || Number.isFinite(score)) hits.set(row.id, { row, score });
  }
  for (const row of index.rows.values()) add(row);
  if (!changedOnly) {
    const roots = index.children.get("") ?? [];
    for (const file of extra) {
      const id = rowId(file);
      const root = roots.find((row) => row.workspace === file.workspace);
      if (!root || hits.has(id)) continue;
      add(
        index.rows.get(id) ?? {
          ...file,
          id,
          depth: 0,
          directory: false,
          label: pathLabel(root.name, file.path, roots.length > 1),
        },
        true,
      );
    }
  }
  return [...hits.values()]
    .sort((a, b) => a.score - b.score || byName.compare(a.row.label, b.row.label))
    .map(({ row }) => ({ ...row, depth: 0 }));
}
