import assert from "node:assert/strict";
import test from "node:test";
import { MAX_PREVIEW_BYTES, mimeForFilename } from "@eevee/protocol";
import { byteLimit, isRichPreview, richFormat } from "./formats.ts";

test("rich previews follow Engine types and recover known binary extensions", () => {
  for (const [name, kind] of Object.entries({
    "引用 1.JPG": "image",
    "diagram.svg": "image",
    "sound.ogg": "audio",
    "screen.WebM": "video",
    "spec.PDF": "pdf",
    "notes.docx": "word",
    "budget.XLS": "excel",
    "report.xlsx": "excel",
    "list.csv": "csv",
    "table.tsv": "tsv",
  })) {
    assert.equal(richFormat(name, mimeForFilename(name)), kind, name);
    assert.equal(richFormat(`a.b/${name}`, "application/octet-stream"), kind, name);
    assert.equal(isRichPreview(name, ""), true);
  }
  assert.equal(richFormat("table", "Text/CSV; charset=utf-8"), "csv");
  assert.equal(richFormat("data", "image/webp"), "image");
  assert.equal(richFormat("report.csv", "text/plain"), "csv");
});

test("text, HTML, Markdown, code and unreadable legacy formats stay with FileReader", () => {
  for (const path of [
    "read.md",
    "read.mdx",
    "main.ts",
    "page.html",
    "file.doc",
    "a.txt",
    "b.pptx",
    "a.zip",
    "report.pdf/README",
  ]) {
    assert.equal(isRichPreview(path, mimeForFilename(path)), false, path);
  }
  assert.equal(isRichPreview("report.png", "text/html"), false);
  assert.equal(isRichPreview("report.pdf", "text/markdown"), false);
  assert.equal(byteLimit("csv"), MAX_PREVIEW_BYTES);
  assert.equal(byteLimit("word"), 16 * 1024 ** 2);
  assert.equal(byteLimit("video"), Infinity);
});
