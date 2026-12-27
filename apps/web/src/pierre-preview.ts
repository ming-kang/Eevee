import type { ProjectId, WorkspaceKey } from "@eevee/protocol";
import {
  type DiffFileInput,
  type FileDiffMetadata,
  parseDiffFromFile,
  parsePatchFiles,
  type SelectedLineRange,
  type VirtualizedFileDiff,
  type Virtualizer,
} from "@pierre/diffs";

export function pierreCacheKey(
  projectId: ProjectId,
  workspace: WorkspaceKey,
  path: string,
  variant: string,
  content: string,
) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < content.length; i++) {
    hash = Math.imul(hash ^ content.charCodeAt(i), 0x01000193);
  }
  return JSON.stringify([projectId, workspace, path, variant, content.length, hash >>> 0]);
}

export function countParsedLines(files: readonly FileDiffMetadata[]) {
  let additions = 0;
  let deletions = 0;
  for (const { hunks } of files) {
    for (const hunk of hunks) {
      additions += hunk.additionLines;
      deletions += hunk.deletionLines;
    }
  }
  return { additions, deletions };
}

export function readFileDiff({ oldFile, newFile }: DiffFileInput): FileDiffMetadata | undefined {
  try {
    return parseDiffFromFile(oldFile, newFile);
  } catch {
    return undefined;
  }
}

const NO_NEWLINE_MARKER = "\\ No newline at end of file";

export function serializeFilePatch(file: FileDiffMetadata): string {
  const oldName = file.prevName ?? file.name;
  const lines = [`diff --git a/${oldName} b/${file.name}`];
  if (file.type === "new") lines.push(`new file mode ${file.mode ?? "100644"}`);
  if (file.type === "deleted") lines.push(`deleted file mode ${file.mode ?? "100644"}`);
  lines.push(
    `--- ${file.type === "new" ? "/dev/null" : `a/${oldName}`}`,
    `+++ ${file.type === "deleted" ? "/dev/null" : `b/${file.name}`}`,
  );
  const pushLines = (prefix: string, source: readonly string[], start: number, count: number) => {
    for (let index = start; index < start + count; index++) {
      lines.push(prefix + (source[index] ?? "").replace(/(?:\r\n|\n|\r)$/, ""));
    }
  };
  for (const hunk of file.hunks) {
    const context = hunk.hunkContext ? ` ${hunk.hunkContext}` : "";
    lines.push(
      `@@ -${hunk.deletionStart},${hunk.deletionCount} +${hunk.additionStart},${hunk.additionCount} @@${context}`,
    );
    hunk.hunkContent.forEach((block, index) => {
      const last = index === hunk.hunkContent.length - 1;
      if (block.type === "context") {
        pushLines(" ", file.additionLines, block.additionLineIndex, block.lines);
        if (last && hunk.noEOFCRAdditions) lines.push(NO_NEWLINE_MARKER);
        return;
      }
      pushLines("-", file.deletionLines, block.deletionLineIndex, block.deletions);
      if (last && block.deletions && hunk.noEOFCRDeletions) lines.push(NO_NEWLINE_MARKER);
      pushLines("+", file.additionLines, block.additionLineIndex, block.additions);
      if (last && block.additions && hunk.noEOFCRAdditions) lines.push(NO_NEWLINE_MARKER);
    });
  }
  return `${lines.join("\n")}\n`;
}

export function readPatchSections(
  projectId: ProjectId,
  workspace: WorkspaceKey,
  path: string,
  patch: string,
) {
  if (!patch.trim()) return [];
  return patch.split(/(?=^diff --git )/m).flatMap((raw, index) => {
    const files = parsePatchFiles(raw, {
      cacheKeyPrefix: pierreCacheKey(projectId, workspace, path, `patch:${index}`, raw),
    }).flatMap((entry) => entry.files);
    return files.map((file) => ({ file, raw: files.length === 1 ? raw : "" }));
  });
}

export function revealPierreRange(
  virtualizer: Pick<Virtualizer, "scrollSpanIntoView" | "cancelScroll">,
  view: Pick<VirtualizedFileDiff, "getLinePosition" | "top" | "scale">,
  range: SelectedLineRange,
) {
  const onDone = () => {};
  virtualizer.scrollSpanIntoView({
    align: "center",
    resolveSpan() {
      const line = view.getLinePosition(range.start, range.side);
      if (!line) return;
      return { top: (view.top ?? 0) + line.top * view.scale, height: line.height * view.scale };
    },
    onDone,
  });
  return () => virtualizer.cancelScroll(onDone);
}
