import assert from "node:assert/strict";
import { test } from "node:test";
import {
  anchoredQuote,
  appendQuote,
  markdownQuote,
  parseQuoteAnchor,
  quoteAnchorLabel,
  splitLeadingQuote,
} from "./quote.ts";

test("formats file and note anchors as the first quoted line", () => {
  assert.equal(
    markdownQuote(
      anchoredQuote({ kind: "file", path: "src/a.ts", start: 42, end: 48 }, "one\r\ntwo"),
    ),
    "> `src/a.ts:42-48`\n> one\n> two",
  );
  assert.equal(
    anchoredQuote({ kind: "file", path: "src/a.ts", start: 42, end: 42 }, "x"),
    "`src/a.ts:42`\nx",
  );
  assert.equal(
    anchoredQuote({ kind: "file", path: "docs/readme.md" }, " text "),
    "`docs/readme.md`\ntext",
  );
  assert.equal(
    appendQuote("", anchoredQuote({ kind: "note", id: "3", title: "实验参数记录" }, "lr = 3e-4")),
    "> `@note-3 · 实验参数记录`\n> lr = 3e-4\n\n",
  );
  assert.equal(quoteAnchorLabel({ kind: "note", id: "n-1" }), "@note-n-1");
  assert.equal(quoteAnchorLabel({ kind: "note", id: "note-4ecd99" }), "@note-4ecd99");
  assert.equal(anchoredQuote({ kind: "note", id: "1", title: "a`b" }, "x"), "`@note-1 · a b`\nx");
});

test("parses file anchors with line ranges, single lines and bare paths", () => {
  assert.deepEqual(parseQuoteAnchor("`paper/method.tex:42-48`\nWe train for 10 epochs."), {
    anchor: { kind: "file", path: "paper/method.tex", start: 42, end: 48 },
    excerpt: "We train for 10 epochs.",
  });
  assert.deepEqual(parseQuoteAnchor("`src\\win\\path.ts:7`\r\nline"), {
    anchor: { kind: "file", path: "src\\win\\path.ts", start: 7 },
    excerpt: "line",
  });
  assert.deepEqual(parseQuoteAnchor("`docs/my notes.md`\nbody"), {
    anchor: { kind: "file", path: "docs/my notes.md" },
    excerpt: "body",
  });
  assert.deepEqual(parseQuoteAnchor("`Makefile:3`\nall:"), {
    anchor: { kind: "file", path: "Makefile", start: 3 },
    excerpt: "all:",
  });
  const round = splitLeadingQuote(
    `${markdownQuote(anchoredQuote({ kind: "file", path: "a/b.ts", start: 1, end: 2 }, "x\ny"))}\n\nWhy?`,
  );
  assert.equal(round.body, "Why?");
  assert.deepEqual(parseQuoteAnchor(round.quote ?? ""), {
    anchor: { kind: "file", path: "a/b.ts", start: 1, end: 2 },
    excerpt: "x\ny",
  });
});

test("parses note anchors with and without titles", () => {
  assert.deepEqual(parseQuoteAnchor("`@note-3 · 实验参数记录`\nlr = 3e-4"), {
    anchor: { kind: "note", id: "3", title: "实验参数记录" },
    excerpt: "lr = 3e-4",
  });
  assert.deepEqual(parseQuoteAnchor("`@note-a1b2`"), {
    anchor: { kind: "note", id: "a1b2" },
    excerpt: "",
  });
});

test("leaves plain message quotes and inline code unanchored", () => {
  for (const quote of [
    "Plain quoted reply",
    "`npm run check` failed twice",
    "`npm run check`\nthen build",
    "`foo.bar()`\ncall",
    "`file.ts:0`\nzero",
    "`file.ts:9-3`\nbackwards",
  ]) {
    assert.deepEqual(parseQuoteAnchor(quote), { excerpt: quote }, quote);
  }
});
