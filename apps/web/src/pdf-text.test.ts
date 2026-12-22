import assert from "node:assert/strict";
import test from "node:test";
import { findInLines } from "./document-find-core.ts";
import { linkedPage, nextZoom, PDF_UNIT, pageScale, pagesInView, pageText } from "./pdf-text.ts";
import { type Annotation, annotationBlock, quoteAnchorLabel, splitAnnotations } from "./quote.ts";

test("a phrase broken across lines of a page is still found, with or without spaces", () => {
  const text = pageText([
    { str: "The client keeps the", hasEOL: true },
    { str: "", hasEOL: true },
    { str: "same address." },
    { str: " 服务器有回应就继续使用原来的", hasEOL: true },
    { str: "地址。" },
  ]);
  assert.equal(text, "The client keeps the same address. 服务器有回应就继续使用原来的地址。");
  const pages = [
    { line: 1, text: "keeps nothing" },
    { line: 2, text },
  ];
  assert.deepEqual(findInLines(pages, "keeps the same"), [{ line: 2, occurrence: 0 }]);
  assert.deepEqual(findInLines(pages, "原来的地址"), [{ line: 2, occurrence: 0 }]);
});

test("pages fit the panel without growing past a comfortable size, and zoom moves in steps", () => {
  const portrait = { width: 600, height: 800 };
  const landscape = { width: 1200, height: 800 };
  assert.equal(pageScale(undefined, portrait, 400) * portrait.width, 400);
  assert.equal(pageScale(undefined, landscape, 400) * landscape.width, 400);
  assert.equal(pageScale(undefined, portrait, 4000), 1.25 * PDF_UNIT);
  assert.equal(pageScale(2, portrait, 400), 2 * PDF_UNIT);
  assert.equal(nextZoom(0.95, 1), 1);
  assert.equal(nextZoom(1, 1), 1.25);
  assert.equal(nextZoom(1, -1), 0.75);
  assert.equal(nextZoom(6, 1), 6);
});

test("only the pages on screen count as in view", () => {
  const heights = [100, 100, 300, 100];
  assert.deepEqual(pagesInView(heights, 0, 90), { first: 1, last: 1 });
  assert.deepEqual(pagesInView(heights, 100, 100), { first: 1, last: 2 });
  assert.deepEqual(pagesInView(heights, 300, 100), { first: 3, last: 3 });
  assert.deepEqual(pagesInView(heights, 9000, 100), { first: 4, last: 4 });
});

test("a quote from a PDF keeps its page, and a page link opens it", () => {
  const quote: Annotation = {
    source: { kind: "file", workspace: "C:\\paper", path: "out/paper.pdf", page: 3 },
    excerpt: "keeps the\nsame address",
  };
  assert.deepEqual(splitAnnotations(annotationBlock([quote])).annotations, [quote]);
  assert.equal(quote.source && quoteAnchorLabel(quote.source), "out/paper.pdf · p. 3");
  const invalid = annotationBlock([quote]).replace('"page":3', '"page":0');
  assert.deepEqual(splitAnnotations(invalid).annotations, []);
  assert.equal(linkedPage("page=12"), 12);
  assert.equal(linkedPage("page=0"), undefined);
  assert.equal(linkedPage("Setup"), undefined);
});
