import assert from "node:assert/strict";
import test from "node:test";
import { fileNameParts } from "./file-name.ts";

test("Long numbered names split cleanly at the trailing number and extension", () => {
  assert.deepEqual(fileNameParts("recording-transcript-043.txt"), {
    head: "recording-transcript",
    tail: "-043.txt",
  });
  assert.deepEqual(fileNameParts("visible-044.ts"), {
    head: "visible",
    tail: "-044.ts",
  });
  assert.deepEqual(fileNameParts("visible-044.txt"), {
    head: "visible",
    tail: "-044.txt",
  });
  assert.deepEqual(fileNameParts("老车站访谈录音稿-044.txt"), {
    head: "老车站访谈录音稿",
    tail: "-044.txt",
  });
  assert.deepEqual(fileNameParts("长录音043.txt"), {
    head: "长录音",
    tail: "043.txt",
  });
  assert.deepEqual(fileNameParts("-2026-043.txt"), {
    head: "-2026",
    tail: "-043.txt",
  });
});

test("Dotfile environment segments and trailing numbers keep clean suffix boundaries", () => {
  const dotfile = fileNameParts(".env.production.local");
  assert.deepEqual(dotfile, { head: ".env.production", tail: ".local" });
  const year = fileNameParts("现场补录与口述交叉核对记录-2026-043.txt");
  assert.equal(year.head + year.tail, "现场补录与口述交叉核对记录-2026-043.txt");
  assert.equal(year.tail, "-043.txt");
  const envNumbered = fileNameParts(".env.production-2.local");
  assert.equal(envNumbered.head + envNumbered.tail, ".env.production-2.local");
  assert.ok(envNumbered.tail.endsWith("2.local") || envNumbered.tail === "-2.local");
});

test("Unnumbered long names preserve a compact bounded tail without consuming whole short names", () => {
  const cjk = fileNameParts("现场补录与口述交叉核对记录.txt");
  assert.equal(cjk.head + cjk.tail, "现场补录与口述交叉核对记录.txt");
  assert.ok(cjk.tail.endsWith(".txt"));
  assert.ok([...cjk.tail].length <= 8, `tail too long: ${cjk.tail}`);
  assert.ok(cjk.head.length >= 2, `head too short: ${cjk.head}`);
  const version = fileNameParts("release-candidate-beta.md");
  assert.equal(version.head + version.tail, "release-candidate-beta.md");
  assert.ok(version.tail.endsWith(".md"));
  const noExt = fileNameParts("Makefile-cross-compile-production");
  assert.equal(noExt.head + noExt.tail, "Makefile-cross-compile-production");
  assert.ok(noExt.tail.length <= 10 && noExt.head.length > 0);
  for (const short of ["README.md", ".gitignore", "a.txt", "说明.md", "-043.txt"]) {
    const parts = fileNameParts(short);
    assert.equal(parts.head + parts.tail, short);
    assert.ok(parts.head.length > 0);
  }
});

test("Every split preserves exact code points including emoji and mixed scripts", () => {
  const samples = [
    "带🎙️表情的长录音文件名-108.wav",
    "会议纪要🎙️🎙️🎙️🎙️🎙️🎙️🎙️🎙️终版.txt",
    "中英混合 recording 访谈-042-终稿.md",
    `${"录音".repeat(20)}0042.md`,
    "image-00042.jpeg",
    "archive.tar.gz",
    ".gitignore",
    "",
  ];
  for (const name of samples) {
    const { head, tail } = fileNameParts(name);
    assert.equal(head + tail, name, name);
    for (const part of [head, tail])
      assert.ok(
        !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(part),
        `lone surrogate in ${part}`,
      );
    if (tail) assert.ok(head.length >= 1, `empty head for ${name}`);
  }
  const emoji = fileNameParts("会议纪要🎙️🎙️🎙️🎙️🎙️🎙️🎙️🎙️终版.txt").tail;
  assert.ok(emoji.endsWith(".txt"));
  assert.ok(!emoji.includes("�"), `broken surrogate in tail: ${emoji}`);
});
