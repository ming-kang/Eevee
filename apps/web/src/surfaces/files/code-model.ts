import type { WorkspaceGitDiffResponse } from "@eevee/protocol";
import {
  type CodeViewItem,
  type FileDiffMetadata,
  parseDiffFromFile,
  parsePatchFiles,
  type SelectedLineRange,
} from "@pierre/diffs";
import { quoteLines } from "./anchors.ts";
import type { FileRef } from "./tree-model.ts";

export function diffItems(data: WorkspaceGitDiffResponse): CodeViewItem<undefined>[] {
  const { oldContent, newContent, relPath, prevRelPath } = data;
  const oldFile =
    oldContent == null ? null : { name: prevRelPath ?? relPath, contents: oldContent };
  const newFile = newContent == null ? null : { name: relPath, contents: newContent };
  const complete =
    (oldFile && newFile) ||
    ((data.status === "A" || data.status === "U") && newFile) ||
    (data.status === "D" && oldFile);
  const files: FileDiffMetadata[] =
    complete && oldContent !== newContent
      ? [parseDiffFromFile(oldFile, newFile)]
      : data.diff
        ? parsePatchFiles(data.diff, { throwOnError: true }).flatMap((patch) => patch.files)
        : [];
  return files
    .filter((file) => file.hunks.length)
    .map((fileDiff, index) => ({ id: String(index), type: "diff", fileDiff }));
}
export function diffCounts(items: CodeViewItem<undefined>[]) {
  let added = 0,
    deleted = 0;
  for (const item of items)
    if (item.type === "diff")
      for (const hunk of item.fileDiff.hunks) {
        added += hunk.additionLines;
        deleted += hunk.deletionLines;
      }
  return { added, deleted };
}
function linesForRange(item: CodeViewItem<undefined>, start: number, end: number, head: boolean) {
  if (item.type === "file")
    return item.file.contents
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .slice(start - 1, end);
  const diff = item.fileDiff;
  const lines = head ? diff.deletionLines : diff.additionLines;
  const selected = diff.isPartial
    ? diff.hunks.flatMap((hunk) => {
        const first = head ? hunk.deletionStart : hunk.additionStart;
        const length = head ? hunk.deletionCount : hunk.additionCount;
        const offset = head ? hunk.deletionLineIndex : hunk.additionLineIndex;
        if (start >= first + length || end < first) return [];
        return lines.slice(
          offset + Math.max(0, start - first),
          offset + Math.min(length, end - first + 1),
        );
      })
    : lines.slice(start - 1, end);
  return selected.map((line) => line.replace(/(?:\r\n?|\n)$/, ""));
}
export function lineAnnotation(
  file: FileRef,
  item: CodeViewItem<undefined>,
  range: SelectedLineRange,
  oldPath?: string,
) {
  if (range.side && range.endSide && range.side !== range.endSide) return;
  const start = Math.min(range.start, range.end),
    end = Math.max(range.start, range.end);
  const lines = linesForRange(item, start, end, (range.side ?? range.endSide) === "deletions");
  if (!lines.length || lines.length !== end - start + 1) return;
  return quoteLines(file, range, lines.join("\n"), item.type === "diff", oldPath);
}
