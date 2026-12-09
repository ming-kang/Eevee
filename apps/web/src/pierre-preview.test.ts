import assert from "node:assert/strict";
import { test } from "node:test";
import { parseUnifiedDiff } from "./document-quote.ts";
import { pierreCacheKey, readPatchSections } from "./pierre-preview.ts";

test("a Git no-newline marker is metadata, not an added source line", () => {
  const marker = "\\ No newline at end of file";
  const patch = [
    "--- a/file.txt",
    "+++ b/file.txt",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    marker,
    "",
  ].join("\n");
  const [section] = readPatchSections("project", 0, "file.txt", patch);
  assert.deepEqual(section?.file.additionLines, ["new"]);
  assert.equal(section?.file.hunks[0]?.noEOFCRAdditions, true);
  assert.deepEqual(parseUnifiedDiff(patch).at(-1), { kind: "meta", text: marker });
});

test("Pierre cache keys cover project, workspace, path, variant, and same-length edits", () => {
  const key = pierreCacheKey("one", 0, "src/file.ts", "code", "let x = 1;");
  assert.equal(pierreCacheKey("one", 0, "src/file.ts", "code", "let x = 1;"), key);
  assert.notEqual(pierreCacheKey("one", 0, "src/file.ts", "code", "let x = 2;"), key);
  assert.notEqual(pierreCacheKey("two", 0, "src/file.ts", "code", "let x = 1;"), key);
  assert.notEqual(pierreCacheKey("one", 1, "src/file.ts", "code", "let x = 1;"), key);
  assert.notEqual(pierreCacheKey("one", 0, "src/next.ts", "code", "let x = 1;"), key);
  assert.notEqual(pierreCacheKey("one", 0, "src/file.ts", "old", "let x = 1;"), key);
});

test("a fallback patch can contain several file diffs or a metadata-only change", () => {
  const patch = [
    "diff --git a/old.txt b/old.txt",
    "deleted file mode 100644",
    "--- a/old.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-old",
    "diff --git a/new.txt b/new.txt",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/new.txt",
    "@@ -0,0 +1 @@",
    "+new",
    "",
  ].join("\n");
  const files = readPatchSections("project", 0, "new.txt", patch);
  assert.deepEqual(
    files.map(({ file }) => file.name),
    ["old.txt", "new.txt"],
  );
  assert.equal(
    files.every(({ file }) => file.hunks.length === 1),
    true,
  );
  const mode = "diff --git a/file b/file\nold mode 100644\nnew mode 100755\n";
  assert.equal(readPatchSections("project", 0, "file", mode)[0]?.file.hunks.length, 0);
});
