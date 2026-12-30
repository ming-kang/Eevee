import assert from "node:assert/strict";
import test from "node:test";
import { isAnnotation, type WorkspaceGitDiffResponse } from "@eevee/protocol";
import {
  fileThreads,
  followUp,
  lineRange,
  locatePassage,
  markdownLine,
  readingMode,
} from "./anchors.ts";
import { diffCounts, diffItems, lineAnnotation } from "./code-model.ts";
import { decode, isImage, isMarkdown, pageBytes, slicePage, tooLarge } from "./text.ts";

const file = { workspace: "ws-a", path: "src/new.ts" } as const;
const patch: WorkspaceGitDiffResponse = {
  workspace: file.workspace,
  relPath: file.path,
  prevRelPath: "src/old.ts",
  oldContent: "before\nold\nafter\n",
  newContent: "before\nnew\nnewer\nafter\n",
  status: "R",
  binary: false,
  truncated: false,
  diff: "",
};
test("Deep-link ranges are positive, bounded integers and reveal in document order", () => {
  assert.deepEqual(lineRange("7-3"), { start: 3, end: 7 });
  assert.deepEqual(lineRange("77", "deletions"), {
    start: 77,
    end: 77,
    side: "deletions",
    endSide: "deletions",
  });
  for (const invalid of ["3-0", "1.1", "-6", "3-9-1", "99999999999999999"])
    assert.equal(lineRange(invalid), undefined);
});
test("Source and diff share working-tree lines, never HEAD, preview sections or pages", () => {
  const route = { line: "21-23", section: "heading", page: 1, mode: "diff" };
  const source = readingMode("source", route);
  assert.deepEqual(source, {
    mode: "source",
    line: "21-23",
    section: undefined,
    revision: undefined,
    page: undefined,
  });
  assert.equal(readingMode("diff", source).line, "21-23");
  assert.equal(readingMode("source", { ...route, revision: "HEAD" }).line, undefined);
  assert.equal(readingMode("preview", route).line, undefined);
  const current = { kind: "file" as const, ...file, start: 9, end: 13 };
  assert.equal(readingMode("source", route, current).line, "9-13");
  assert.equal(readingMode("source", route, { kind: "file", ...file, diff: true }).line, undefined);
  assert.equal(readingMode("source", route, { ...current, revision: "HEAD" }).line, undefined);
});
test("Diff citations retain previous path and HEAD only for old-side lines", () => {
  const items = diffItems(patch);
  assert.deepEqual(diffCounts(items), { added: 2, deleted: 1 });
  const item = items[0];
  assert.ok(item);
  const old = lineAnnotation(
    file,
    item,
    { start: 2, end: 2, side: "deletions" },
    patch.prevRelPath,
  );
  assert.deepEqual(old, {
    source: {
      kind: "file",
      workspace: "ws-a",
      path: "src/old.ts",
      diff: true,
      revision: "HEAD",
      start: 2,
      end: 2,
    },
    excerpt: "old",
  });
  assert.ok(isAnnotation(old));
  const current = lineAnnotation(
    file,
    item,
    { start: 3, end: 2, side: "additions" },
    patch.prevRelPath,
  );
  assert.deepEqual(current, {
    source: { kind: "file", ...file, diff: true, start: 2, end: 3 },
    excerpt: "new\nnewer",
  });
  assert.equal(
    lineAnnotation(file, item, { start: 2, end: 3, side: "deletions", endSide: "additions" }),
    undefined,
  );
});
test("Patch-only hunks preserve actual line numbers; omitted context cannot be quoted as contiguous", () => {
  const [item] = diffItems({
    ...patch,
    prevRelPath: undefined,
    oldContent: undefined,
    newContent: undefined,
    status: "M",
    diff: "diff --git a/src/new.ts b/src/new.ts\n--- a/src/new.ts\n+++ b/src/new.ts\n@@ -24,2 +24,2 @@\n a\n-x\n+y\n@@ -88 +88 @@\n-d\n+e\n",
  });
  assert.ok(item);
  assert.equal(
    lineAnnotation(file, item, { start: 24, end: 25, side: "additions" })?.excerpt,
    "a\ny",
  );
  assert.equal(lineAnnotation(file, item, { start: 88, end: 88, side: "deletions" })?.excerpt, "d");
  assert.equal(lineAnnotation(file, item, { start: 24, end: 88 }), undefined);
});
test("Markdown block offsets disambiguate repeated lines and inline formatting in CRLF files", () => {
  const block = "阅读**工作台**与[文件](doc.md)。";
  const prefix = `# 标题\n\n${block}\n\n`;
  const text = `\uFEFF${prefix}${block}`.replaceAll("\n", "\r\n");
  const visible = "阅读工作台与文件。";
  assert.deepEqual(markdownLine(text, "0", "标题"), { start: 1, end: 1 });
  const lines = markdownLine(text, String(prefix.length), visible);
  assert.deepEqual(lines, { start: 5, end: 5 });
  const anchor = { kind: "file" as const, ...file, ...lines, context: { before: "", after: "。" } };
  assert.deepEqual(locatePassage(text, anchor, "阅读工作台与文件"), lines);
  for (const offset of [undefined, "", "0", "1", "2.5", "-1", "9999"]) {
    assert.equal(markdownLine(text, offset, visible), undefined);
  }
  assert.equal(markdownLine(text, String(prefix.length), "工作台"), undefined);
  assert.equal(locatePassage(text, { kind: "file", ...file }, "工作台"), undefined);
});
test("Threads only merge replies on this file; stale excerpts relocate when unambiguous", () => {
  const note = { source: { kind: "file" as const, ...file, start: 2 }, excerpt: "question" };
  const threads = fileThreads(
    [
      {
        entryId: 5,
        at: 100,
        text: "First",
        annotations: [note, { source: { ...note.source, workspace: "ws-b" } }],
        replies: [],
      },
      {
        entryId: 7,
        at: 200,
        text: "Second",
        annotations: [{ ...note, replyTo: "eevee:m-5" }],
        replies: [{ entryId: 8, at: 300, text: "Answer" }],
      },
    ],
    file,
  );
  assert.equal(threads.length, 1);
  const thread = threads[0];
  assert.ok(thread);
  assert.equal(thread.count, 2);
  assert.equal(thread.answer, "Answer");
  assert.equal(followUp(thread).replyTo, "eevee:m-7");
  assert.ok(isAnnotation(followUp(thread)));
  assert.deepEqual(locatePassage("a\nb\nquestion", note.source, note.excerpt), {
    start: 3,
    end: 3,
  });
  assert.equal(locatePassage("question\nb\nquestion", note.source, note.excerpt), undefined);
});
test("Preview boundaries preserve UTF-8, including BOM, and never edit decoded legacy content", () => {
  assert.ok(isMarkdown("notes.MARKDOWN", "application/octet-stream"));
  assert.ok(!isMarkdown("note.md.ts", "text/plain"));
  assert.ok(isImage("image/svg+xml"));
  assert.equal(decode(Uint8Array.of(0, 1, 2)), undefined);
  assert.equal(decode(Uint8Array.of(255, 254, 65, 0))?.encoding, "utf-16le");
  assert.equal(decode(new TextEncoder().encode("\uFEFF文\r\n"))?.text, "\uFEFF文\r\n");
  assert.ok(tooLarge("文".repeat(350000)));
  assert.ok(!tooLarge("a".repeat(350000)));
  const text = `${"a".repeat(pageBytes - 1)}🌻\nnext line\n`;
  const bytes = new TextEncoder().encode(text);
  const first = slicePage(bytes, 0, bytes.length),
    second = slicePage(bytes.subarray(pageBytes - 1), 1, bytes.length);
  assert.equal(new TextDecoder().decode(first) + new TextDecoder().decode(second), text);
});
