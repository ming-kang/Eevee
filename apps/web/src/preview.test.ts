import assert from "node:assert/strict";
import test from "node:test";
import {
  htmlPreviewAttributes,
  parseTable,
  previewKind,
  workspaceImageUrl,
  workspaceServeUrl,
  workspaceUrl,
} from "./preview.ts";

test("parses CSV records with escaped quotes, line breaks, and empty cells", () => {
  const source = '\ufeffName,Note,Extra\r\nEevee,"Hello, ""world""\r\nnext line",\r\n';
  assert.deepEqual(parseTable(source, ","), [
    ["Name", "Note", "Extra"],
    ["Eevee", 'Hello, "world"\r\nnext line', ""],
  ]);
});

test("parses TSV and can cap the number of rows rendered", () => {
  assert.deepEqual(parseTable('A\tB\n"\t"\t2\nC\tD', "\t", 2), [
    ["A", "B"],
    ["\t", "2"],
  ]);
});

test("maps workspace MIME types to inline previews without treating unknown binaries as text", () => {
  assert.deepEqual(
    [
      "text/markdown",
      "application/pdf",
      "text/csv",
      "text/tab-separated-values",
      "image/png",
      "text/typescript",
      "application/json",
      "application/octet-stream",
    ].map(previewKind),
    ["markdown", "pdf", "table", "table", "image", "text", "text", "download"],
  );
});

test("raw file URLs encode paths without losing workspace identity", () => {
  const url = new URL(
    workspaceUrl("project #1", { workspace: 2, path: "docs/A+B #1.md" }),
    "http://localhost",
  );
  assert.equal(url.pathname, "/api/projects/project%20%231/files/raw");
  assert.equal(url.searchParams.get("workspace"), "2");
  assert.equal(url.searchParams.get("relPath"), "docs/A+B #1.md");
});

test("HTML uses an opaque sandbox and never forwards the referrer", () => {
  assert.equal(previewKind("text/html"), "html");
  assert.deepEqual(htmlPreviewAttributes, {
    sandbox: "allow-scripts allow-forms allow-modals allow-downloads",
    referrerPolicy: "no-referrer",
  });
});

test("path-based URLs encode each segment and keep relative images in their workspace", () => {
  const file = { workspace: 2, path: "docs/A+B #1.md" };
  const project = "project #1";
  const root = "/api/projects/project%20%231/files/serve/2/";
  assert.equal(workspaceServeUrl(project, file), `${root}docs/A%2BB%20%231.md`);
  assert.equal(workspaceImageUrl(project, file, "./fig one.png"), `${root}docs/fig%20one.png`);
  assert.equal(workspaceImageUrl(project, file, "images/loss.svg"), `${root}docs/images/loss.svg`);
  assert.equal(workspaceImageUrl(project, file, "../assets/a.jpg"), `${root}assets/a.jpg`);
  for (const path of [
    "../../1/secret.png",
    "//elsewhere",
    "/api",
    "data:x",
    "a%2fb.jpg",
    "..\\secret",
  ]) {
    assert.equal(workspaceImageUrl(project, file, path), undefined);
  }
});

test("recognizes both modern and legacy Excel workbooks", () => {
  assert.equal(
    previewKind("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    "spreadsheet",
  );
  assert.equal(previewKind("application/vnd.ms-excel"), "spreadsheet");
});
