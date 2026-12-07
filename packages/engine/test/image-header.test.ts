import assert from "node:assert/strict";
import { test } from "node:test";
import { imageHeaderIssue } from "../src/image-header.ts";

const headers = [
  ["image/png", "89504e470d0a1a0a0000000d494844520000002000000010080600000000000000"],
  ["image/jpeg", "ffd8ffe000044a46ffc2000b080010002001011100"],
  ["image/gif", "47494638376120001000000000"],
  ["image/gif", "47494638396120001000000000"],
  ["image/webp", "524946461600000057454250565038580a000000000000001f00000f0000"],
  ["image/webp", "5249464612000000574542505650384c050000002f1fc00300"],
  ["image/webp", "524946461600000057454250565038200a0000000000009d012a20001000"],
] as const;

test("reads PNG, JPEG, GIF and all WebP header layouts; rejects truncation", () => {
  for (const [mime, hex] of headers) {
    const header = Buffer.from(hex, "hex");
    assert.equal(imageHeaderIssue(mime, header.toString("base64")), undefined, hex);
    assert.match(
      imageHeaderIssue(mime, header.subarray(0, -1).toString("base64")) ?? "",
      /invalid/,
    );
  }
});

test("checks dimensions in each format and accepts the maximum side", () => {
  const oversized = [
    ["image/png", "89504e470d0a1a0a0000000d4948445200001f4100000010080600000000000000"],
    ["image/jpeg", "ffd8ffc0000b0800101f4101011100"],
    ["image/gif", "474946383961411f1000000000"],
    ["image/webp", "524946461600000057454250565038580a00000000000000401f000f0000"],
  ] as const;
  for (const [mime, hex] of oversized) {
    assert.match(
      imageHeaderIssue(mime, Buffer.from(hex, "hex").toString("base64")) ?? "",
      /8001 × 16/,
    );
  }
  const gif = Buffer.from(oversized[2][1], "hex");
  gif.writeUInt16LE(8000, 6);
  assert.equal(imageHeaderIssue("image/gif", gif.toString("base64")), undefined);
  gif.writeUInt16LE(0, 6);
  assert.match(imageHeaderIssue("image/gif", gif.toString("base64")) ?? "", /invalid/);
});

test("does not read a JPEG frame beyond the 64 KiB header budget", () => {
  const preamble = Buffer.alloc(65_536);
  Buffer.from("ffd8ffe0fffc", "hex").copy(preamble);
  const jpeg = Buffer.concat([preamble, Buffer.from("ffc0000b080010002001011100", "hex")]);
  assert.match(imageHeaderIssue("image/jpeg", jpeg.toString("base64")) ?? "", /invalid/);
});
