import assert from "node:assert/strict";
import { test } from "node:test";
import { firstPreviewLine, isTextLikeFile, readTextPrefix } from "./text-preview-core.ts";

test("recognizes text types and common source files without previewing binaries", () => {
  for (const mime of [
    "Text/Plain; charset=utf-8",
    "text/csv",
    "text/markdown",
    "application/json",
    "application/javascript",
    "application/xml",
    "application/yaml",
    "application/ld+json",
  ])
    assert.ok(isTextLikeFile(mime, "untitled"), mime);
  for (const ext of "ts TSX js mjs py rs go java c cpp h css html json md txt yaml yml toml sh sql csv".split(
    " ",
  )) {
    assert.ok(isTextLikeFile(undefined, `test.${ext}`), ext);
    assert.ok(isTextLikeFile("application/octet-stream", `file.${ext}`), ext);
  }
  for (const name of [
    "image.png",
    "asset.pdf",
    "index.ts.zip",
    "unsafe.exe",
    "unknown",
    "notes.bin",
  ]) {
    assert.equal(isTextLikeFile(undefined, name), false);
    assert.equal(isTextLikeFile("application/octet-stream", name), false);
  }
  for (const mime of [
    "image/png",
    "image/svg+xml",
    "application/pdf",
    "application/zip",
    "audio/mp3",
  ]) {
    assert.equal(isTextLikeFile(mime, "misleading.txt"), false);
  }
});

test("previews skip blank lines, collapse whitespace and truncate without splitting Unicode", () => {
  assert.equal(firstPreviewLine("\n \r\n\t  Example\t  text   \rsecond"), "Example text");
  assert.equal(firstPreviewLine("\r\n\n\t\r"), "");
  assert.equal(firstPreviewLine("  A🪶B\nC", 2), "A🪶");
  assert.equal(firstPreviewLine("y".repeat(2048)), "y".repeat(120));
});

test("an endless response ignoring Range is cancelled at the byte budget, even mid-chunk", async () => {
  for (const limit of [8192, 512 * 1024]) {
    let bytes = 0;
    let cancellations = 0;
    const chunk = new Uint8Array(6097).fill(65);
    const result = await readTextPrefix(
      {
        async read() {
          assert.ok(bytes < limit, "must not wait for another read after reaching the limit");
          bytes += chunk.byteLength;
          return { done: false, value: chunk };
        },
        async cancel() {
          cancellations++;
        },
      },
      limit,
    );
    assert.ok(bytes >= limit && bytes < limit + chunk.byteLength);
    assert.equal(cancellations, 1);
    assert.equal(result.text, "A".repeat(limit));
    assert.ok(result.truncated);
  }
});

test("UTF-8 survives split chunks, discarding only an incomplete character at the cap", async () => {
  const bytes = new TextEncoder().encode("字🧭a");
  async function preview(limit: number, size?: number) {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    return readTextPrefix(stream.getReader(), limit, size);
  }
  assert.deepEqual(await preview(10), { text: "字🧭a", truncated: false });
  assert.deepEqual(await preview(8, 8), { text: "字🧭a", truncated: false });
  assert.deepEqual(await preview(8, 99), { text: "字🧭a", truncated: true });
  assert.deepEqual(await preview(8), { text: "字🧭a", truncated: true });
  assert.deepEqual(await preview(6, 8), { text: "字", truncated: true });
});
