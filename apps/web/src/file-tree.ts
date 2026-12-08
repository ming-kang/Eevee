import type {
  GitFileStatusCode,
  WorkspaceFile,
  WorkspaceGitDiffResponse,
  WorkspaceGitEntry,
  WorkspaceTreeSnapshot,
} from "@eevee/protocol";
import { mimeForFilename } from "./preview.ts";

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

export type LineRangeSelection = {
  readonly start: number;
  readonly end: number;
  readonly side?: "additions" | "deletions";
  readonly endSide?: "additions" | "deletions";
};

export type ExtractedLineSelection = {
  readonly text: string;
  readonly start: number;
  readonly end: number;
};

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

export function ancestorDirPaths(path: string): string[] {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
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
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.rootName, (counts.get(item.rootName) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const result = new Map<number, string>();
  for (const item of items) {
    const base = item.rootName || `workspace-${item.workspace + 1}`;
    if ((counts.get(item.rootName) ?? 0) <= 1) {
      result.set(item.workspace, base);
      continue;
    }
    const next = (seen.get(base) ?? 0) + 1;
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
  readonly total: number;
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
  let total = 0;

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
      total += gitEntries.length;
    } else {
      if (snap.truncated) truncated = true;
      total += snap.total;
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
    total,
    resolveFile,
    toTreePath,
  };
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function parseUnifiedDiff(raw: string): DiffLine[] {
  if (!raw) return [];
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const result: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of lines) {
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      result.push({ kind: "hunk", text: line });
      continue;
    }
    if (!inHunk) {
      if (
        line.startsWith("diff --git ") ||
        line.startsWith("index ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ ") ||
        line.startsWith("new file mode ") ||
        line.startsWith("deleted file mode ") ||
        line.startsWith("old mode ") ||
        line.startsWith("new mode ") ||
        line.startsWith("rename ") ||
        line.startsWith("similarity ")
      ) {
        continue;
      }
      result.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("+")) {
      result.push({ kind: "add", text: line.slice(1), newLine });
      newLine += 1;
    } else if (line.startsWith("-")) {
      result.push({ kind: "del", text: line.slice(1), oldLine });
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      result.push({ kind: "ctx", text: line.slice(1), oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    } else if (line.startsWith("\\")) {
      result.push({ kind: "meta", text: line });
    }
  }

  return result;
}

function splitContentLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function extractSelectedFileLines(
  content: string,
  range: Pick<LineRangeSelection, "start" | "end">,
): ExtractedLineSelection | undefined {
  const lines = splitContentLines(content);
  if (lines.length === 0) return undefined;
  const start = Math.max(1, Math.min(range.start, range.end));
  const end = Math.min(lines.length, Math.max(range.start, range.end));
  if (start > end) return undefined;
  const text = lines.slice(start - 1, end).join("\n");
  if (!text.trim()) return undefined;
  return { text, start, end };
}

export function extractSelectedDiffLines(
  data: Pick<WorkspaceGitDiffResponse, "diff" | "oldContent" | "newContent">,
  range: LineRangeSelection,
): ExtractedLineSelection | undefined {
  const preferDeletions = range.side === "deletions" && range.endSide !== "additions";

  if (data.oldContent !== undefined || data.newContent !== undefined) {
    const primary = preferDeletions ? data.oldContent : data.newContent;
    const fallback = preferDeletions ? data.newContent : data.oldContent;
    const target = primary ?? fallback;
    if (target != null) {
      return extractSelectedFileLines(target, range);
    }
  }

  const parsed = parseUnifiedDiff(data.diff);
  if (parsed.length === 0) return undefined;
  const minLine = Math.min(range.start, range.end);
  const maxLine = Math.max(range.start, range.end);
  const picked: string[] = [];
  const lineNumbers: number[] = [];

  for (const line of parsed) {
    if (line.kind === "hunk" || line.kind === "meta") continue;
    const lineNum = preferDeletions
      ? line.kind === "del" || line.kind === "ctx"
        ? line.oldLine
        : undefined
      : line.kind === "add" || line.kind === "ctx"
        ? line.newLine
        : undefined;
    if (lineNum !== undefined && lineNum >= minLine && lineNum <= maxLine) {
      picked.push(line.text);
      lineNumbers.push(lineNum);
    }
  }

  if (picked.length === 0) return undefined;
  const text = picked.join("\n");
  if (!text.trim()) return undefined;
  return {
    text,
    start: Math.min(...lineNumbers),
    end: Math.max(...lineNumbers),
  };
}
