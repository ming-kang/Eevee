import assert from "node:assert/strict";
import { test } from "node:test";
import { utils, write } from "@e965/xlsx";
import type { WorkspaceKey } from "@eevee/protocol";
import type { SpanScrollRequest } from "@pierre/diffs";
import {
  createDocumentDrafts,
  isDirty,
  type LeaveRequest,
  requestLeave,
  settleLeave,
} from "./document-drafts.ts";
import { readFile } from "./document-file.ts";
import {
  documentLocation,
  documentPreview,
  previewMode,
  previewNotice,
  syncPreviewRevision,
} from "./document-preview.ts";
import { previewLimit, responseProblem } from "./document-problem.ts";
import {
  diffQuotePath,
  documentQuote,
  extractSelectedDiffLines,
  extractSelectedFileLines,
  type FileFocus,
  fileFocusMatchesFile,
  parseUnifiedDiff,
  resolveDiffFileFocus,
  resolveFileFocus,
} from "./document-quote.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import { pierreCacheKey, readPatchSections, revealPierreRange } from "./pierre-preview.ts";
import {
  htmlPreviewAttributes,
  parseTable,
  previewKind,
  tablePreview,
  workspaceImageUrl,
  workspaceServeUrl,
  workspaceUrl,
} from "./preview.ts";
import { intersects } from "./preview-focus.ts";
import { parseQuoteAnchor, quoteAnchorLabel, splitLeadingQuote } from "./quote.ts";
import { renderMarkdown } from "./render-markdown.ts";
import { readSpreadsheet } from "./spreadsheet-model.ts";
import { projectA, projectB } from "./test-projects.ts";
import { roots } from "./workspace-fixture.test-helper.ts";

test("reader location includes the workspace, distinguishing matching names without repeating the file", () => {
  const workspaces = roots("/first/docs", "/other/docs", "/team/notes");
  assert.equal(documentLocation("/team/notes", "intro.md", workspaces), "notes");
  assert.equal(documentLocation("/first/docs", "src/intro.md", workspaces), "/first/docs/src");
  assert.equal(documentLocation("/other/docs", "intro.md", workspaces), "/other/docs");
  assert.equal(documentLocation("/", "src/index.md", []), "/src");
  assert.equal(documentLocation("C:\\", "src/index.md", []), "C:\\src");
});

test("asking about a passage keeps its file identity and only the coordinates available in its view", () => {
  const file = { workspace: "ws-docs" as const, path: "notes/route.md" };
  const source = { kind: "file", ...file };
  const selection = { text: "24 人", start: 22, end: 23, context: { before: "可坐", after: "。" } };
  const { text, context } = selection;
  assert.deepEqual(documentQuote(file, "markdown", selection), {
    text,
    source: { ...source, start: 22, end: 23, context },
  });
  assert.deepEqual(documentQuote(file, "pdf", selection), {
    text,
    source: { ...source, page: 22, context },
  });
  assert.deepEqual(documentQuote(file, "word", selection), {
    text,
    source: { ...source, context },
  });
  assert.deepEqual(documentQuote(file, "table", { text }), { text, source });
});

test("parseTable handles CSV quoting/line breaks and caps rendered rows", () => {
  assert.deepEqual(parseTable('\ufeffName,Note\r\nEevee,"Hello, ""world""\r\nnext",\r\n', ","), [
    { cells: ["Name", "Note"], start: 1, end: 1 },
    { cells: ["Eevee", 'Hello, "world"\r\nnext', ""], start: 2, end: 3 },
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
      "application/zip",
      "audio/mpeg",
      "video/mp4",
      "text/html",
      "application/vnd.ms-excel",
    ].map(previewKind),
    [
      "markdown",
      "pdf",
      "table",
      "image",
      "text",
      "unknown",
      "download",
      "audio",
      "video",
      "html",
      "spreadsheet",
    ],
  );
  assert.deepEqual(htmlPreviewAttributes, {
    sandbox: "allow-scripts allow-forms allow-modals allow-downloads",
    referrerPolicy: "no-referrer",
  });
});

test("workspace URLs encode segments and image resolution stays inside the workspace", () => {
  const folder = "ws-docs";
  const file = [projectA, folder, "docs/A+B #1.md"] as const;
  const url = new URL(workspaceUrl(...file), "http://localhost");
  assert.equal(url.searchParams.get("workspace"), folder);
  assert.equal(url.pathname, `/api/projects/${projectA}/files/raw`);
  const root = `/api/projects/${projectA}/files/serve/${folder}/`;
  assert.equal(workspaceServeUrl(...file), `${root}docs/A%2BB%20%231.md`);
  assert.equal(workspaceImageUrl(...file, "../assets/a.jpg"), `${root}assets/a.jpg`);
  for (const p of [
    "../../1/secret.png",
    "//elsewhere",
    "/api",
    "data:x",
    "a%2fb.jpg",
    "..\\secret",
  ])
    assert.equal(workspaceImageUrl(...file, p), undefined, p);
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
  const [section] = readPatchSections(projectA, "ws-app", "f.txt", patch);
  assert.deepEqual(section?.file.additionLines, ["new"]);
  assert.equal(section?.file.hunks[0]?.noEOFCRAdditions, true);
  assert.deepEqual(parseUnifiedDiff(patch).at(-1), { kind: "meta", text: marker });
  const key = pierreCacheKey(projectA, "ws-app", "src/f.ts", "code", "let x = 1;");
  assert.equal(pierreCacheKey(projectA, "ws-app", "src/f.ts", "code", "let x = 1;"), key);
  assert.notEqual(pierreCacheKey(projectA, "ws-app", "src/f.ts", "code", "let x = 2;"), key);
  assert.notEqual(pierreCacheKey(projectB, "ws-docs", "src/next.ts", "old", "let x = 1;"), key);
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
    readPatchSections(projectA, "ws-app", "new.txt", patch).map(({ file }) => file.name),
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

test("quotes split leading quotes and parse file anchors", () => {
  assert.deepEqual(splitLeadingQuote("> quoted\n\nMy reply"), {
    quote: "quoted",
    body: "My reply",
  });
  assert.deepEqual(splitLeadingQuote("> quote only"), { body: "> quote only" });
  assert.equal(
    quoteAnchorLabel({
      kind: "file",
      workspace: "ws-docs",
      path: "paper/method.tex",
      start: 42,
      end: 48,
    }),
    "paper/method.tex:42-48",
  );
  assert.deepEqual(parseQuoteAnchor("`paper/method.tex:42-48`\nWe train."), {
    anchor: { kind: "file", path: "paper/method.tex", start: 42, end: 48 },
    excerpt: "We train.",
  });
  for (const q of [
    "Plain quoted reply",
    "`npm run check` failed",
    "`file.ts:9-3`\nbackwards",
    "`eevee:unknown/extra`\nnot a file",
  ])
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
  const file = { workspace: "ws-docs" as const, path: "src/a.ts", label: "root/src/a.ts" };
  const focus = (path: string, workspace: WorkspaceKey = "ws-docs"): FileFocus => ({
    path,
    workspace,
  });
  assert.equal(fileFocusMatchesFile(focus("src/a.ts"), file), true);
  assert.equal(fileFocusMatchesFile(focus("a.ts"), file), false);
  assert.equal(fileFocusMatchesFile(focus("lib/src/a.ts"), file), false);
  assert.equal(fileFocusMatchesFile(focus("src\\a.ts"), file), true);
  assert.equal(fileFocusMatchesFile(focus("src/a.ts", "ws-app"), file), false);
  assert.equal(fileFocusMatchesFile(focus("src/b.ts"), file), false);
});

test("diff focus resolves HEAD excerpts against old content and working lines against new content", () => {
  const data = {
    workspace: "ws-docs" as const,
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
      workspace: "ws-docs" as const,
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
      workspace: "ws-docs" as const,
      start: 2,
      excerpt: "head 2 changed",
      revision: "HEAD",
    }),
    { kind: "changed", side: "deletions" },
  );
  assert.deepEqual(
    resolveDiffFileFocus(data, {
      path: "root/src/a.ts",
      workspace: "ws-docs" as const,
      start: 2,
      excerpt: "head 2 changed",
    }),
    { kind: "match", side: "additions", start: 2, end: 2, verified: true },
  );
  assert.deepEqual(
    resolveDiffFileFocus(data, {
      path: "src/a.ts",
      workspace: "ws-other",
      start: 2,
      revision: "HEAD",
    }),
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
    workspace: "ws-app" as const,
    relPath: "src/a.ts",
    diff,
    binary: false,
    truncated: false,
  };
  assert.deepEqual(
    resolveDiffFileFocus(parsedOnly, {
      path: "src/a.ts",
      workspace: "ws-app" as const,
      start: 2,
      excerpt: "head 2",
      revision: "HEAD",
    }),
    { kind: "match", side: "deletions", start: 2, end: 2, verified: true },
  );
  assert.deepEqual(
    resolveDiffFileFocus(parsedOnly, {
      path: "src/a.ts",
      workspace: "ws-app" as const,
      excerpt: "head 2",
      revision: "HEAD",
    }),
    { kind: "match", side: "deletions", start: 2, end: 2, verified: true },
  );
  assert.deepEqual(
    resolveDiffFileFocus(
      { ...parsedOnly, diff: "@@ -0,0 +1 @@\n+new", relPath: "src/new.ts" },
      {
        path: "src/new.ts",
        workspace: "ws-app" as const,
        start: 1,
        excerpt: "new",
        revision: "HEAD",
      },
    ),
    { kind: "unavailable", side: "deletions" },
  );
});

test("document focus targets repeated formatted blocks after frontmatter by physical line", () => {
  const source =
    "\uFEFF---\r\ntitle: test\r\n---\r\n## 核查日期\r\n**same**\r\n\r\n## 核查日期\r\n**same**";
  const { body } = parseFrontmatter(source);
  assert.equal(
    renderMarkdown(body, "en", undefined, { source, focus: { start: 7, end: 8 } }),
    '<h2 data-lines="4-4">核查日期</h2>\n<p data-lines="5-5"><strong>same</strong></p>\n<h2 data-lines="7-7" data-preview-focus>核查日期</h2>\n<p data-lines="8-8" data-preview-focus><strong>same</strong></p>\n',
  );
  assert.match(
    renderMarkdown(body, "en", undefined, { source, focus: { start: 2, end: 2 } }),
    /<mark data-preview-focus>title: test<\/mark>/,
  );
  assert.doesNotMatch(renderMarkdown(body), /data-preview-focus/);
});

test("document focus selects the matching list item and falls back for invisible locations", () => {
  const source = "- same\n- same\n\n[ref]: https://example.org\n\n> **same**";
  const at = (line: number) =>
    renderMarkdown(source, "en", undefined, { source, focus: { start: line, end: line } });
  assert.match(
    at(2),
    /<li data-lines="1-1">same<\/li>\n<li data-lines="2-2" data-preview-focus>same<\/li>/,
  );
  assert.match(at(6), /<blockquote data-lines="6-6" data-preview-focus>/);
  assert.match(at(4), /<mark data-preview-focus>\[ref\]: https:\/\/example.org<\/mark>/);
});

test("table preview maps selected rows across quoted physical newlines and detects truncation", () => {
  const source = `a,b\r\n1,"two\r\n""lines"""\r\n${"x,y\r\n".repeat(250)}`;
  const rows = parseTable(source, ",");
  assert.deepEqual(rows[1], { cells: ["1", 'two\r\n"lines"'], start: 2, end: 3 });
  assert.deepEqual(rows[2], { cells: ["x", "y"], start: 4, end: 4 });
  assert.deepEqual(rows.at(-1), { cells: ["x", "y"], start: 253, end: 253 });
  assert.equal(rows.length, 252);
});

test("table focus highlights all overlapping rows or shows the entire requested source range", () => {
  const csv = `a,b\n${"1,2\n".repeat(198)}`;
  const range = { start: 163, end: 165 };
  assert.deepEqual(
    tablePreview(csv, ",", { focus: range })
      .rows?.filter((row) => intersects(row, range))
      .map((row) => row.start),
    [163, 164, 165],
  );
  const tsv = `a\tb\n"line\nline"\tb\n${"1\t2\n".repeat(248)}3\t4`;
  const visible = tablePreview(tsv, "\t");
  assert.equal(visible.rows?.length, 251);
  assert.equal(visible.total, 251);
  assert.deepEqual(
    visible.rows?.filter((row) => intersects(row, { start: 3, end: 3 })).map((row) => row.start),
    [2],
  );
  assert.equal(tablePreview(tsv, "\t", { focus: { start: 252, end: 252 } }).rows?.length, 251);
  const long = `a\tb\n${"1\t2\n".repeat(6000)}`;
  assert.equal(tablePreview(long, "\t", { limit: 1000 }).rows?.length, 1000);
  const selection = tablePreview(long, "\t", { focus: { start: 5999, end: 6000 } }).selection;
  assert.equal(selection?.selected, "1\t2\n1\t2");
});

test("focused documents preserve the restricted renderer for links and escape source fallbacks", () => {
  const source = "[example](https://example.com)\n\n- [same](https://example.com)\n\n## 核查日期";
  assert.equal(
    renderMarkdown(source, "en", undefined, { source, focus: { start: 3, end: 3 } }).replace(
      / data-(?:preview-focus|lines="[\d-]+")/g,
      "",
    ),
    renderMarkdown(source),
  );
  const code = `\`\`\`\n${"content\n".repeat(30)}<img src=x>\n\`\`\``;
  assert.match(
    renderMarkdown(code, "en", undefined, { source: code, focus: { start: 32, end: 32 } }),
    /<mark data-preview-focus>&lt;img src=x&gt;<\/mark>/,
  );
});

test("a deep heading after repeated paragraphs gets exactly one focus target", () => {
  const source = `${"**same**\n\n".repeat(158)}## 核查日期`;
  const html = renderMarkdown(source, "en", undefined, { source, focus: { start: 317, end: 317 } });
  assert.equal(html.match(/data-preview-focus/g)?.length, 1);
  assert.match(html, /<h2 data-lines="317-317" data-preview-focus>核查日期<\/h2>\n$/);
});

test("bare CR lines agree between quote verification and quoted table cells", () => {
  const source = 'a,b\r1,"two\rthree"\r4,5';
  assert.deepEqual(resolveFileFocus(source, { start: 4, excerpt: "4,5" }), {
    kind: "match",
    start: 4,
    end: 4,
    verified: true,
  });
  assert.deepEqual(parseTable(source, ",")[2], { cells: ["4", "5"], start: 4, end: 4 });
});

test("each explicit file visit requests its own mode, including an identical Diff after manual exit", () => {
  const diff = { workspace: "ws-app" as const, path: "curve.ts", start: 159, diff: true } as const;
  const file = { workspace: "ws-app" as const, path: "curve.ts", start: 14 };
  const first = previewMode(undefined, diff, 1, "M", false);
  assert.equal(first.mode, "diff");
  const ordinary = previewMode(first, file, 2, "M", false);
  assert.equal(ordinary.mode, "file");
  const again = previewMode(ordinary, diff, 3, "M", false);
  const exited = { ...again, mode: "file" as const };
  assert.equal(previewMode(exited, diff, 3, "M", false), exited);
  assert.equal(previewMode(exited, diff, 3, undefined, false), exited);
  assert.equal(previewMode(exited, diff, 4, "M", false).mode, "diff");
  assert.equal(previewMode(again, file, 3, "M", false).mode, "file");
  assert.equal(previewMode({ ...ordinary, mode: "diff" }, file, 3, "M", false).mode, "file");
});

test("Diff and HEAD wait for Git, respect dirty drafts, and do not silently reopen on refresh", () => {
  const head = { workspace: "ws-app" as const, path: "curve.ts", revision: "HEAD" } as const;
  const diff = { workspace: "ws-app" as const, path: "curve.ts", diff: true } as const;
  for (const focus of [head, diff]) {
    const waiting = previewMode(undefined, focus, 1, "pending", false);
    assert.equal(waiting.mode, "pending");
    const showing = previewMode(waiting, focus, 1, "M", false);
    assert.equal(showing.mode, "diff");
    const unavailable = previewMode(showing, focus, 1, undefined, false);
    assert.equal(unavailable.mode, "unavailable");
    assert.equal(previewMode(unavailable, focus, 1, "M", false).mode, "unavailable");
    const dirty = previewMode(undefined, focus, 2, "M", true);
    assert.equal(dirty.mode, "dirty");
    assert.notEqual(previewMode(dirty, focus, 2, "M", false).mode, "diff");
    assert.equal(previewMode(dirty, focus, 3, "M", false).mode, "diff");
  }
  assert.equal(previewMode(undefined, undefined, 1, "D", false).mode, "diff");
  assert.notEqual(previewMode(undefined, head, 1, "D", true).mode, "diff");
});

test("Pierre requests each visit in virtual coordinates, using the requested diff side even offscreen", () => {
  const requests: SpanScrollRequest[] = [];
  const lines: [number, string | undefined][] = [];
  const virtualizer = {
    scrollSpanIntoView(request: SpanScrollRequest) {
      requests.push(request);
    },
    cancelScroll() {},
  };
  const view = {
    top: 120,
    scale: 2,
    getLinePosition(line: number, side?: string) {
      lines.push([line, side]);
      return { top: line * 20, height: 20 };
    },
  };
  for (const side of ["additions", "deletions", "deletions"] as const) {
    revealPierreRange(virtualizer, view, { start: 159, end: 159, side });
    assert.deepEqual(requests.at(-1)?.resolveSpan(), { top: 6480, height: 40 });
  }
  assert.deepEqual(lines, [
    [159, "additions"],
    [159, "deletions"],
    [159, "deletions"],
  ]);
  assert.equal(requests.length, 3);
});

test("a truncated patch cannot substitute adjacent lines for a missing focus range", () => {
  const data = {
    workspace: "ws-app" as const,
    relPath: "curve.ts",
    diff: "@@ -159 +159 @@\n-old\n+new",
    binary: false,
    truncated: true,
  };
  assert.equal(
    resolveDiffFileFocus(data, {
      workspace: "ws-app" as const,
      path: "curve.ts",
      start: 158,
      end: 159,
      diff: true,
    }).kind,
    "unavailable",
  );
  assert.equal(
    resolveDiffFileFocus(data, {
      workspace: "ws-app" as const,
      path: "curve.ts",
      start: 159,
      end: 160,
      revision: "HEAD",
    }).kind,
    "unavailable",
  );
});

test("backgrounded Diff tabs keep Diff while transient focus states clear and new visits open file", () => {
  const diff = { workspace: "ws-app" as const, path: "curve.ts", start: 159, diff: true } as const;
  const showing = previewMode(undefined, diff, 1, "M", false);
  assert.equal(showing.mode, "diff");

  const backgrounded = previewMode(showing, undefined, 1, "M", false);
  assert.equal(backgrounded.mode, "diff");
  assert.equal(backgrounded.focus, undefined);
  assert.equal(previewMode(backgrounded, undefined, 1, "M", false), backgrounded);
  assert.equal(previewMode(backgrounded, undefined, 1, undefined, false).mode, "file");
  assert.equal(previewMode(backgrounded, undefined, 1, "D", false).mode, "diff");

  const dirty = previewMode(undefined, diff, 2, "M", true);
  assert.equal(dirty.mode, "dirty");
  assert.equal(previewMode(dirty, undefined, 2, "M", true).mode, "file");

  const unavailable = previewMode(undefined, diff, 3, undefined, false);
  assert.equal(unavailable.mode, "unavailable");
  assert.equal(previewMode(unavailable, undefined, 3, undefined, false).mode, "file");

  const pending = previewMode(undefined, diff, 4, "pending", false);
  assert.equal(pending.mode, "pending");
  assert.equal(previewMode(pending, undefined, 4, "pending", false).mode, "file");
  assert.equal(previewMode(pending, undefined, 4, "D", false).mode, "diff");

  const explorerOpen = previewMode(backgrounded, undefined, 2, "M", false);
  assert.equal(explorerOpen.mode, "file");
  assert.equal(explorerOpen.visit, 2);
});

test("syncPreviewRevision advances on draft-free visits and stays at zero on initial mount", () => {
  const initial = { visit: 1, revision: 0 };
  assert.equal(syncPreviewRevision(initial, 1, false), initial);
  const next = syncPreviewRevision(initial, 2, false);
  assert.deepEqual(next, { visit: 2, revision: 1 });
  assert.equal(syncPreviewRevision(next, 2, false), next);
  const withDraft = syncPreviewRevision(next, 3, true);
  assert.deepEqual(withDraft, { visit: 3, revision: 1 });
});

test("unsaved edits survive switching projects and stay scoped to their project", () => {
  const drafts = createDocumentDrafts();
  let notified = 0;
  const unsubscribe = drafts.subscribe(() => notified++);
  drafts.set(projectA, "a.md", { content: "old", saved: "old", mtimeMs: 1, binding: 1 });
  assert.deepEqual(drafts.dirtyProjects(), []);
  drafts.set(projectA, "a.md", { content: "new", saved: "old", mtimeMs: 1, binding: 1 });
  const dirty = drafts.dirty(projectA);
  assert.deepEqual([...dirty], ["a.md"]);
  drafts.set(projectA, "a.md", { content: "newer", saved: "old", mtimeMs: 1, binding: 1 });
  assert.equal(drafts.dirty(projectA), dirty);
  assert.equal(drafts.get(projectA, "a.md")?.content, "newer");
  assert.equal(drafts.get(projectB, "a.md"), undefined);
  assert.deepEqual(drafts.dirtyProjects(), [projectA]);
  assert.equal(notified, 3);
  unsubscribe();
  drafts.set(projectA, "a.md", undefined);
  assert.deepEqual(drafts.dirtyProjects(), []);
  assert.equal(notified, 3);
});

test("a late save from the old binding cannot mark a relocated file clean", () => {
  const drafts = createDocumentDrafts();
  const current = { content: "edited", saved: "new disk", mtimeMs: 1, binding: 2 };
  drafts.set(projectA, "ws-1:a.md", current);
  drafts.saved(projectA, "ws-1:a.md", "edited", 2, 1);
  assert.equal(drafts.get(projectA, "ws-1:a.md"), current);
  assert.equal(drafts.dirty(projectA).has("ws-1:a.md"), true);
});

test("a finished save keeps later edits and never revives a closed document", () => {
  const drafts = createDocumentDrafts();
  drafts.set(projectA, "a.md", { content: "sent plus more", saved: "old", mtimeMs: 1, binding: 1 });
  drafts.saved(projectA, "a.md", "sent", 2, 1);
  assert.deepEqual(drafts.get(projectA, "a.md"), {
    content: "sent plus more",
    saved: "sent",
    binding: 1,
    mtimeMs: 2,
  });
  assert.equal(isDirty(drafts.get(projectA, "a.md")), true);
  drafts.saved(projectA, "a.md", "sent plus more", 3, 1);
  assert.deepEqual([...drafts.dirty(projectA)], []);
  drafts.set(projectA, "a.md", undefined);
  drafts.saved(projectA, "a.md", "late", 4, 1);
  assert.equal(drafts.get(projectA, "a.md"), undefined);
});

test("leaving asks once for unsaved edits and settles when the document changes underneath", () => {
  const pending: LeaveRequest = { id: "a.md", name: "a.md", proceed: () => {} };
  const dirty = new Set(["a.md"]);
  assert.equal(requestLeave(undefined, "a.md", dirty), "confirm");
  assert.equal(requestLeave(undefined, "b.md", dirty), "proceed");
  assert.equal(requestLeave(pending, "a.md", dirty), "ignore");
  assert.equal(requestLeave(pending, "b.md", dirty), "ignore");
  assert.equal(settleLeave(pending, new Set(["a.md"]), dirty), "wait");
  assert.equal(settleLeave(pending, new Set(["a.md"]), new Set()), "proceed");
  assert.equal(settleLeave(pending, new Set(["b.md"]), dirty), "drop");
});

test("file responses explain missing, unreadable and oversized files by kind", () => {
  const response = (status: number, size = 0) =>
    new Response(null, { status, headers: { "Content-Length": String(size) } });
  const large = 2 * 1024 * 1024;
  assert.equal(responseProblem(response(404), previewLimit("text")), "missing");
  assert.equal(responseProblem(response(422), previewLimit("text")), "unreadable");
  assert.equal(responseProblem(response(200, large), previewLimit("markdown")), "too-large");
  assert.equal(responseProblem(response(200, large), previewLimit("spreadsheet")), undefined);
  assert.equal(responseProblem(response(200, 64 * large), previewLimit("pdf")), undefined);
});

const previewOf = (input: Partial<Parameters<typeof documentPreview>[0]>) =>
  documentPreview({
    mode: "file",
    requested: "text",
    failed: false,
    drafted: false,
    mediaFailed: false,
    framesPdf: true,
    ...input,
  });

test("an unknown file type becomes code once its bytes decode as text", async () => {
  assert.deepEqual(previewOf({ requested: "unknown" }), { kind: "loading", text: false });
  const text = await readFile(new Response("plain"), "unknown");
  assert.deepEqual(previewOf({ requested: "unknown", loaded: text }), {
    kind: "code",
    content: "plain",
    text: true,
  });
  const binary = await readFile(new Response(new Uint8Array([1, 0, 2])), "unknown");
  assert.deepEqual(previewOf({ requested: "unknown", loaded: binary }), {
    kind: "problem",
    problem: "unsupported",
    text: false,
  });
});

test("oversized text is paged, while other oversized files cannot be previewed", () => {
  const loaded = { problem: "too-large" } as const;
  assert.equal(previewOf({ requested: "markdown", loaded }).kind, "paged");
  for (const requested of ["word", "html"] as const)
    assert.deepEqual(previewOf({ requested, loaded }), {
      kind: "problem",
      problem: "too-large",
      text: false,
    });
});

test("a PDF that fails to render falls back to the browser viewer when there is one", () => {
  const failedPdf = { requested: "pdf", loaded: {}, mediaFailed: true } as const;
  assert.deepEqual(previewOf(failedPdf), { kind: "frame", sandboxed: false, text: false });
  assert.deepEqual(previewOf({ ...failedPdf, framesPdf: false }), {
    kind: "problem",
    problem: "pdf",
    text: false,
  });
});

test("a diff does not depend on whether the current file can be read", () => {
  const diff = { kind: "diff", text: false };
  assert.deepEqual(previewOf({ mode: "diff", failed: true }), diff);
  assert.deepEqual(previewOf({ mode: "diff", loaded: { problem: "missing" } }), diff);
});

test("a refresh keeps the loaded content until it fails", () => {
  const loaded = { content: "# Title", mtimeMs: 1 };
  assert.equal(previewOf({ requested: "markdown", loaded }).kind, "markdown");
  assert.deepEqual(previewOf({ requested: "markdown", loaded, failed: true }), {
    kind: "problem",
    problem: "unreadable",
    text: true,
  });
});

test("Word and spreadsheet previews use the bytes of the validated response", async () => {
  for (const kind of ["word", "spreadsheet"] as const) {
    const loaded = await readFile(new Response(new Uint8Array([80, 75, 0, 4])), kind);
    const preview = previewOf({ requested: kind, loaded });
    assert.ok(preview.kind === kind);
    assert.deepEqual([...new Uint8Array(preview.bytes)], [80, 75, 0, 4]);
  }
});

test("oversized and separately loaded files are never downloaded for their metadata", async () => {
  const download = (size: number) => {
    let canceled = false;
    const body = new ReadableStream({
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(body, {
      headers: { "Content-Length": String(size), "X-File-Mtime": "7" },
    });
    return { response, canceled: () => canceled };
  };
  const word = download(64 * 1024 * 1024);
  assert.equal((await readFile(word.response, "word")).problem, "too-large");
  assert.equal(word.canceled(), true);
  const image = download(10);
  assert.deepEqual(await readFile(image.response, "image"), { size: 10, mtimeMs: 7 });
  assert.equal(image.canceled(), true);
});

test("a preview notice reports edits and changes before an unreachable quote", () => {
  const focus: FileFocus = { path: "a.md", workspace: "ws-app" as const, start: 2, deliveredAt: 5 };
  const noticeOf = (input: Partial<Parameters<typeof previewNotice>[0]>) =>
    previewNotice({
      mode: "file",
      preview: { kind: "paged", text: true },
      focus,
      gitStatus: "M",
      dirty: false,
      mtimeMs: 5,
      quoteChanged: false,
      ...input,
    });
  assert.equal(noticeOf({ mode: "dirty" }), "Save or discard your edits to see the diff.");
  assert.equal(noticeOf({ mtimeMs: 6, quoteChanged: true }), "Changed since delivery");
  assert.equal(noticeOf({ quoteChanged: true }), "The quoted text has changed");
  assert.equal(noticeOf({}), "This preview can’t point to the quoted place.");
  assert.equal(noticeOf({ preview: { kind: "markdown", content: "a\nb", text: true } }), undefined);
});
