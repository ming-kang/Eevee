import assert from "node:assert/strict";
import { test } from "node:test";
import { utils, write } from "@e965/xlsx";
import {
  diffQuotePath,
  extractSelectedDiffLines,
  extractSelectedFileLines,
  type FileFocus,
  fileFocusMatchesFile,
  parseUnifiedDiff,
  resolveDiffFileFocus,
  resolveFileFocus,
} from "./document-quote.ts";
import { pierreCacheKey, readPatchSections } from "./pierre-preview.ts";
import {
  htmlPreviewAttributes,
  parseTable,
  previewKind,
  workspaceImageUrl,
  workspaceServeUrl,
  workspaceUrl,
} from "./preview.ts";
import {
  anchoredQuote,
  markdownQuote,
  parseQuoteAnchor,
  quoteAnchorLabel,
  splitLeadingQuote,
} from "./quote.ts";
import { readSpreadsheet } from "./spreadsheet-model.ts";

test("parseTable handles CSV quoting/line breaks and caps rendered rows", () => {
  assert.deepEqual(parseTable('\ufeffName,Note\r\nEevee,"Hello, ""world""\r\nnext",\r\n', ","), [
    ["Name", "Note"],
    ["Eevee", 'Hello, "world"\r\nnext', ""],
  ]);
});

test("previewKind maps MIME types; HTML sandbox never forwards the referrer", () => {
  assert.deepEqual(
    [
      "text/markdown",
      "application/pdf",
      "text/csv",
      "image/png",
      "text/typescript",
      "application/octet-stream",
      "text/html",
      "application/vnd.ms-excel",
    ].map(previewKind),
    ["markdown", "pdf", "table", "image", "text", "download", "html", "spreadsheet"],
  );
  assert.deepEqual(htmlPreviewAttributes, {
    sandbox: "allow-scripts allow-forms allow-modals allow-downloads",
    referrerPolicy: "no-referrer",
  });
});

test("workspace URLs encode segments and image resolution stays inside the workspace", () => {
  const file = { workspace: 2, path: "docs/A+B #1.md" };
  const url = new URL(workspaceUrl("project #1", file), "http://localhost");
  assert.equal(url.pathname, "/api/projects/project%20%231/files/raw");
  const root = "/api/projects/project%20%231/files/serve/2/";
  assert.equal(workspaceServeUrl("project #1", file), `${root}docs/A%2BB%20%231.md`);
  assert.equal(workspaceImageUrl("project #1", file, "../assets/a.jpg"), `${root}assets/a.jpg`);
  for (const p of [
    "../../1/secret.png",
    "//elsewhere",
    "/api",
    "data:x",
    "a%2fb.jpg",
    "..\\secret",
  ])
    assert.equal(workspaceImageUrl("project #1", file, p), undefined, p);
});

for (const bookType of ["xlsx", "biff8"] as const) {
  test(`spreadsheet previews sheets and caps the range in ${bookType} workbooks`, async () => {
    const workbook = utils.book_new();
    const wide = utils.aoa_to_sheet([["Heading", 12]]);
    utils.sheet_add_aoa(wide, [["Far corner"]], { origin: { r: 550, c: 60 } });
    utils.book_append_sheet(workbook, wide, "Experiment");
    utils.book_append_sheet(workbook, utils.aoa_to_sheet([[true]]), "Summary");
    const [experiment, summary] = await readSpreadsheet(
      write(workbook, { bookType, type: "array" }),
    );
    assert.equal(experiment?.truncated, true);
    assert.equal(experiment?.rows.length, 500);
    assert.equal(experiment?.columns.length, 50);
    assert.deepEqual(summary, {
      name: "Summary",
      columns: ["A"],
      rows: [{ number: 1, cells: ["TRUE"] }],
      truncated: false,
    });
  });
}

test("no-newline marker is metadata; Pierre cache keys cover all dimensions", () => {
  const marker = "\\ No newline at end of file";
  const patch = ["--- a/f.txt", "+++ b/f.txt", "@@ -1 +1 @@", "-old", "+new", marker, ""].join(
    "\n",
  );
  const [section] = readPatchSections("project", 0, "f.txt", patch);
  assert.deepEqual(section?.file.additionLines, ["new"]);
  assert.equal(section?.file.hunks[0]?.noEOFCRAdditions, true);
  assert.deepEqual(parseUnifiedDiff(patch).at(-1), { kind: "meta", text: marker });
  const key = pierreCacheKey("one", 0, "src/f.ts", "code", "let x = 1;");
  assert.equal(pierreCacheKey("one", 0, "src/f.ts", "code", "let x = 1;"), key);
  assert.notEqual(pierreCacheKey("one", 0, "src/f.ts", "code", "let x = 2;"), key);
  assert.notEqual(pierreCacheKey("two", 1, "src/next.ts", "old", "let x = 1;"), key);
});

test("fallback patch holds several file diffs; contents diffs round-trip through serialization", () => {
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
  assert.deepEqual(
    readPatchSections("project", 0, "new.txt", patch).map(({ file }) => file.name),
    ["old.txt", "new.txt"],
  );
});

test("parseUnifiedDiff tracks line numbers; selected lines handle reversed ranges/sides/fallback", () => {
  const diff = [
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -2,3 +2,4 @@ demo() {",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 20;",
    " return a;",
  ].join("\n");
  assert.deepEqual(parseUnifiedDiff(diff), [
    { kind: "hunk", text: "@@ -2,3 +2,4 @@ demo() {" },
    { kind: "ctx", text: "const a = 1;", oldLine: 2, newLine: 2 },
    { kind: "del", text: "const b = 2;", oldLine: 3 },
    { kind: "add", text: "const b = 20;", newLine: 3 },
    { kind: "ctx", text: "return a;", oldLine: 4, newLine: 4 },
  ]);
  assert.deepEqual(extractSelectedFileLines("line 1\nline 2\nline 3\n", { start: 3, end: 2 }), {
    text: "line 2\nline 3",
    start: 2,
    end: 3,
  });
  const contents = { diff: "", oldContent: "old 1\nold 2\n", newContent: "new 1\nnew 2\n" };
  assert.deepEqual(
    extractSelectedDiffLines(contents, {
      start: 2,
      end: 1,
      side: "additions",
      endSide: "additions",
    }),
    { text: "new 1\nnew 2", start: 1, end: 2 },
  );
  const rename = {
    relPath: "new.ts",
    prevRelPath: "old.ts",
    diff: "",
    oldContent: "o",
    newContent: "n",
  };
  assert.equal(diffQuotePath(rename, { start: 1, end: 1, side: "deletions" }), "old.ts");
  assert.equal(
    extractSelectedDiffLines(rename, { start: 1, end: 1, side: "additions", endSide: "deletions" }),
    undefined,
  );
});

test("quotes format multiline text, split leading quotes, and anchor file/note excerpts", () => {
  assert.equal(markdownQuote("first\r\n\r\nsecond"), "> first\n>\n> second");
  assert.deepEqual(splitLeadingQuote("> quoted\n\nMy reply"), {
    quote: "quoted",
    body: "My reply",
  });
  assert.deepEqual(splitLeadingQuote("> quote only"), { body: "> quote only" });
  assert.equal(
    markdownQuote(
      anchoredQuote({ kind: "file", path: "src/a.ts", start: 42, end: 48 }, "one\r\ntwo"),
    ),
    "> `src/a.ts:42-48`\n> one\n> two",
  );
  assert.equal(quoteAnchorLabel({ kind: "note", id: "n-1" }), "@note-n-1");
  assert.deepEqual(parseQuoteAnchor("`paper/method.tex:42-48`\nWe train."), {
    anchor: { kind: "file", path: "paper/method.tex", start: 42, end: 48 },
    excerpt: "We train.",
  });
  assert.deepEqual(parseQuoteAnchor("`@note-3 · Lab notes`\nlr = 3e-4"), {
    anchor: { kind: "note", id: "3", title: "Lab notes" },
    excerpt: "lr = 3e-4",
  });
  for (const q of ["Plain quoted reply", "`npm run check` failed", "`file.ts:9-3`\nbackwards"])
    assert.deepEqual(parseQuoteAnchor(q), { excerpt: q }, q);
});

test("file focus verifies the excerpt at its range and never clamps a changed source", () => {
  const content = "one\ntwo\nthree\nfour\n";
  assert.deepEqual(resolveFileFocus(content, { start: 3, end: 2, excerpt: "two\nthree" }), {
    kind: "match",
    start: 2,
    end: 3,
    verified: true,
  });
  assert.deepEqual(resolveFileFocus(content, { start: 2 }), {
    kind: "match",
    start: 2,
    end: 2,
    verified: false,
  });
  assert.deepEqual(resolveFileFocus(content, { start: 2, end: 3, excerpt: "two\r\nthree" }), {
    kind: "match",
    start: 2,
    end: 3,
    verified: true,
  });
  assert.deepEqual(resolveFileFocus(content, { start: 2, end: 3, excerpt: "three\nfour" }), {
    kind: "changed",
  });
  assert.deepEqual(resolveFileFocus(content, { start: 9, excerpt: "four" }), { kind: "changed" });
  assert.deepEqual(resolveFileFocus(content, { start: 3, end: 99 }), { kind: "changed" });
  assert.deepEqual(resolveFileFocus(content, { start: 0 }), { kind: "changed" });
  assert.deepEqual(resolveFileFocus(content, { start: 1.5 }), { kind: "changed" });
  assert.deepEqual(resolveFileFocus(content, { excerpt: "three" }), {
    kind: "match",
    start: 3,
    end: 3,
    verified: true,
  });
  assert.deepEqual(resolveFileFocus(content, { excerpt: "missing" }), { kind: "changed" });
  assert.deepEqual(resolveFileFocus(content, {}), { kind: "none" });
  assert.deepEqual(resolveFileFocus(content, { excerpt: "  " }), { kind: "none" });
  const indented = "  indented code\nnext\n";
  assert.deepEqual(
    resolveFileFocus(indented, { start: 1, end: 2, excerpt: "indented code\nnext" }),
    {
      kind: "match",
      start: 1,
      end: 2,
      verified: true,
    },
  );
  assert.deepEqual(resolveFileFocus(indented, { excerpt: "indented code\nnext" }), {
    kind: "match",
    start: 1,
    end: 2,
    verified: true,
  });
});

test("file focus applies only to the exact file it was resolved to", () => {
  const file = { workspace: 1, path: "src/a.ts", label: "root/src/a.ts" };
  const focus = (path: string, workspace = 1): FileFocus => ({ path, workspace });
  assert.equal(fileFocusMatchesFile(focus("src/a.ts"), file), true);
  assert.equal(fileFocusMatchesFile(focus("a.ts"), file), false);
  assert.equal(fileFocusMatchesFile(focus("lib/src/a.ts"), file), false);
  assert.equal(fileFocusMatchesFile(focus("src\\a.ts"), file), true);
  assert.equal(fileFocusMatchesFile(focus("src/a.ts", 2), file), false);
  assert.equal(fileFocusMatchesFile(focus("src/b.ts"), file), false);
});

test("diff focus resolves HEAD excerpts against old content and working lines against new content", () => {
  const data = {
    workspace: 1,
    relPath: "src/a.ts",
    prevRelPath: "src/old.ts",
    status: "M" as const,
    diff: "",
    oldContent: "head 1\nhead 2\nhead 3\n",
    newContent: "work 1\nhead 2 changed\nhead 3\n",
    binary: false,
    truncated: false,
  };
  assert.deepEqual(
    resolveDiffFileFocus(data, {
      path: "src/old.ts",
      workspace: 1,
      start: 2,
      end: 2,
      excerpt: "head 2",
      revision: "HEAD",
    }),
    { kind: "match", side: "deletions", start: 2, end: 2, verified: true },
  );
  assert.deepEqual(
    resolveDiffFileFocus(data, {
      path: "src/old.ts",
      workspace: 1,
      start: 2,
      excerpt: "head 2 changed",
      revision: "HEAD",
    }),
    { kind: "changed", side: "deletions" },
  );
  assert.deepEqual(
    resolveDiffFileFocus(data, {
      path: "root/src/a.ts",
      workspace: 1,
      start: 2,
      excerpt: "head 2 changed",
    }),
    { kind: "match", side: "additions", start: 2, end: 2, verified: true },
  );
  assert.deepEqual(
    resolveDiffFileFocus(data, { path: "src/a.ts", workspace: 2, start: 2, revision: "HEAD" }),
    { kind: "unavailable", side: "deletions" },
  );
});

test("diff focus falls back to parsed hunks and reports added-file HEAD sides as unavailable", () => {
  const diff = [
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,3 +1,3 @@",
    " ctx 1",
    "-head 2",
    "+work 2",
    " ctx 3",
  ].join("\n");
  const parsedOnly = {
    workspace: 0,
    relPath: "src/a.ts",
    diff,
    binary: false,
    truncated: false,
  };
  assert.deepEqual(
    resolveDiffFileFocus(parsedOnly, {
      path: "src/a.ts",
      workspace: 0,
      start: 2,
      excerpt: "head 2",
      revision: "HEAD",
    }),
    { kind: "match", side: "deletions", start: 2, end: 2, verified: true },
  );
  assert.deepEqual(
    resolveDiffFileFocus(parsedOnly, {
      path: "src/a.ts",
      workspace: 0,
      excerpt: "head 2",
      revision: "HEAD",
    }),
    { kind: "match", side: "deletions", start: 2, end: 2, verified: true },
  );
  assert.deepEqual(
    resolveDiffFileFocus(
      { ...parsedOnly, diff: "@@ -0,0 +1 @@\n+new", relPath: "src/new.ts" },
      { path: "src/new.ts", workspace: 0, start: 1, excerpt: "new", revision: "HEAD" },
    ),
    { kind: "unavailable", side: "deletions" },
  );
});
