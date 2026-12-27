import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import type { Api, Model } from "@earendil-works/pi-ai";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { workspaceKey } from "@eevee/protocol";
import { buildUserMessageContent } from "../src/workspace-attachments.ts";
import { withTempDir } from "./helpers.ts";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let value = n;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of body) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, body, checksum]);
}

function solidPng(width: number, height: number): Buffer {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * stride + 1 + x * 4;
      raw[offset] = 200;
      raw[offset + 1] = 30;
      raw[offset + 2] = 60;
      raw[offset + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function bmp24(width: number, height: number): Buffer {
  const stride = (width * 3 + 3) & ~3;
  const bitmap = Buffer.alloc(54 + stride * height);
  bitmap.write("BM", 0, "latin1");
  bitmap.writeUInt32LE(bitmap.length, 2);
  bitmap.writeUInt32LE(54, 10);
  bitmap.writeUInt32LE(40, 14);
  bitmap.writeInt32LE(width, 18);
  bitmap.writeInt32LE(height, 22);
  bitmap.writeUInt16LE(1, 26);
  bitmap.writeUInt16LE(24, 28);
  bitmap.writeUInt32LE(stride * height, 34);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = 54 + y * stride + x * 3;
      bitmap[offset] = 20;
      bitmap[offset + 1] = 80;
      bitmap[offset + 2] = 240;
    }
  }
  return bitmap;
}

test("createNodePiImages verifies small PNGs and converts workspace BMP attachments to PNG", async () => {
  const processor = await createNodePiImages({ worker: false });
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "photo.bmp"), bmp24(3, 2));

    const png = solidPng(4, 3);
    const pngParts = await buildUserMessageContent({
      text: "small",
      workspaces: [dir],
      imageProcessor: processor,
      attachments: [
        { kind: "inline", name: "tiny.png", mimeType: "image/png", data: png.toString("base64") },
      ],
    });
    assert.deepEqual(pngParts, [
      { type: "image", data: png.toString("base64"), mimeType: "image/png" },
      { type: "text", text: "small" },
    ]);

    const bmpParts = await buildUserMessageContent({
      text: "bmp",
      workspaces: [dir],
      imageProcessor: processor,
      attachments: [{ kind: "workspace", workspace: workspaceKey(dir), path: "photo.bmp" }],
    });
    assert.ok(Array.isArray(bmpParts));
    assert.equal(bmpParts[0]?.type, "image");
    if (bmpParts[0]?.type === "image") {
      assert.equal(bmpParts[0].mimeType, "image/png");
      assert.notEqual(bmpParts[0].data, bmp24(3, 2).toString("base64"));
    }
    assert.ok(
      bmpParts.some(
        (part) =>
          part.type === "text" && part.text.includes("Converted from image/bmp to image/png."),
      ),
    );
  });
});

test("createNodePiImages resizes to model inputLimits and default lazy processor stays idle without images", async () => {
  const processor = await createNodePiImages({ worker: false });
  const model = {
    inputLimits: { images: { resize: { maxWidth: 16, maxHeight: 16 } } },
  } as unknown as Model<Api>;
  const parts = await buildUserMessageContent({
    text: "",
    workspaces: [],
    model,
    imageProcessor: processor,
    attachments: [
      {
        kind: "inline",
        name: "wide.png",
        mimeType: "image/png",
        data: solidPng(64, 32).toString("base64"),
      },
    ],
  });
  assert.ok(Array.isArray(parts));
  assert.equal(parts[0]?.type, "image");
  const note = parts.find((part) => part.type === "text");
  assert.ok(note?.type === "text" && /Resized from 64x32 to 16x8\./.test(note.text));

  let prepared = 0;
  const unused: ImageProcessor = {
    prepare: async () => {
      prepared += 1;
      return undefined;
    },
  };
  const textOnly = await buildUserMessageContent({
    text: "just text",
    workspaces: [],
    imageProcessor: unused,
    attachments: [
      {
        kind: "inline",
        name: "a.txt",
        mimeType: "text/plain",
        data: Buffer.from("hi").toString("base64"),
      },
    ],
  });
  assert.ok(Array.isArray(textOnly));
  assert.equal(prepared, 0);
});
