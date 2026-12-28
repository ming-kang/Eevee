import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeText,
  formatBytes,
  looksBinary,
  PAGE_BYTES,
  textPageRange,
  textPages,
  trimTextPage,
} from "./document-text.ts";

const encoder = new TextEncoder();

test("text that isn’t UTF-8 opens in a likely encoding and says which", () => {
  assert.deepEqual(decodeText(encoder.encode("实验")), { text: "实验" });
  assert.deepEqual(decodeText(Uint8Array.from([0xca, 0xb5, 0xd1, 0xe9, 0x0a])), {
    text: "实验\n",
    encoding: "gb18030",
  });
  assert.deepEqual(decodeText(Uint8Array.from([0xe9, 0x6c, 0x61, 0x6e])), {
    text: "élan",
    encoding: "windows-1252",
  });
  assert.deepEqual(decodeText(Uint8Array.from([0xff, 0xfe, 0x41, 0x00])), {
    text: "A",
    encoding: "utf-16le",
  });
  assert.equal(decodeText(Uint8Array.from([0xca, 0xb5]), "windows-1252")?.text, "Êµ");
  assert.equal(decodeText(Uint8Array.from([0x89, 0x50, 0x00, 0x01])), undefined);
  assert.equal(looksBinary(Uint8Array.from([0x50, 0x00])), true);
  assert.equal(looksBinary(encoder.encode("text")), false);
});

function readPages(bytes: Uint8Array) {
  return Array.from({ length: textPages(bytes.length) }, (_, page) => {
    const { from, to } = textPageRange(page, bytes.length);
    return trimTextPage(bytes.subarray(from, to + 1), page, bytes.length);
  });
}

test("a large file reads in parts that keep every line whole and in order", () => {
  const line = (index: number) => `${index} 第一行 ${"x".repeat(index % 90)}\n`;
  const source = Array.from({ length: 12_000 }, (_, index) => line(index)).join("");
  const pages = readPages(encoder.encode(source));
  assert.ok(pages.length > 2);
  const texts = pages.map((page) => new TextDecoder("utf-8", { fatal: true }).decode(page));
  assert.ok(texts.join("") === source);
  for (const text of texts) assert.match(text, /^\d+ 第一行/);
});

test("one endless line still splits between whole characters", () => {
  const source = "数".repeat(PAGE_BYTES);
  const pages = readPages(encoder.encode(source));
  assert.equal(pages.length, 3);
  const texts = pages.map((page) => new TextDecoder("utf-8", { fatal: true }).decode(page));
  assert.ok(texts.join("") === source);
});

test("a long line among short ones is neither lost nor repeated", () => {
  const source = `start\n${"数".repeat(PAGE_BYTES / 2)}\nend\n${"tail\n".repeat(1000)}`;
  const texts = readPages(encoder.encode(source)).map((page) => new TextDecoder().decode(page));
  assert.ok(texts.join("") === source);
});

test("file sizes use decimal units consistent with the 500 MB import limit", () => {
  assert.deepEqual(
    [0, 900, 1536, 3_000_000, 250_000_000, 500_000_000, 1_200_000_000].map(formatBytes),
    ["0 B", "900 B", "1.5 KB", "3 MB", "250 MB", "500 MB", "1.2 GB"],
  );
});
