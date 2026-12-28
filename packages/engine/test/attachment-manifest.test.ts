import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AssetAttachment, MessageAttachment } from "@eevee/protocol";
import { buildUserMessageContent } from "../src/workspace-attachments.ts";
import { roots, withTempDir } from "./helpers.ts";

test("mentions come from raw input, not expanded templates, and retain every reference", async () => {
  await withTempDir(async (root) => {
    const names = Array.from({ length: 7 }, (_, i) => `${i}.txt`);
    for (const name of names) await writeFile(join(root, name), name);
    const { files } = await buildUserMessageContent({
      text: "expanded @0.txt",
      mentionText: names
        .slice(1)
        .map((name) => `@${name}`)
        .join(" "),
      workspaces: roots(root),
    });
    assert.deepEqual(
      files.map((file) => file.kind === "workspace" && file.path),
      names.slice(1),
    );
  });
});

test("a workspace prefix does not win over another matching relative path", async () => {
  await withTempDir(async (root) => {
    const a = join(root, "a"),
      b = join(root, "b");
    await mkdir(join(a, "b"), { recursive: true });
    await mkdir(b);
    await writeFile(join(a, "b", "note.txt"), "nested");
    await writeFile(join(b, "note.txt"), "own");
    const original = roots(a, b);
    for (const workspaces of [original, original.toReversed()]) {
      const text = "@b/note.txt";
      assert.deepEqual(await buildUserMessageContent({ text, workspaces }), {
        content: text,
        files: [],
      });
    }
  });
});

test("local references report changed and missing files and never become workspace mentions", async () => {
  await withTempDir(async (root) => {
    const path = join(root, "ref.txt");
    await writeFile(path, "new text");
    const info = await stat(path);
    const local = {
      kind: "local",
      path,
      name: "ref.txt",
      size: info.size,
      modifiedAt: info.mtimeMs - 100,
    } as const;
    const missing = { ...local, path: join(root, "gone.txt"), name: "gone.txt" };
    const { files, content } = await buildUserMessageContent({
      text: path,
      workspaces: roots(root),
      attachments: [local],
    });
    assert.deepEqual(files, [{ ...local, modifiedAt: info.mtimeMs }]);
    assert.match(JSON.stringify(content), /Changed since selection.*new text/);
    await assert.rejects(
      buildUserMessageContent({ text: "", workspaces: roots(root), attachments: [local, missing] }),
      { code: "file_not_found", status: 404 },
    );
    await assert.rejects(
      buildUserMessageContent({
        text: "",
        workspaces: roots(root),
        attachments: [{ ...local, path: "ref.txt" }],
      }),
      /absolute/,
    );
  });
});

test("assets keep distinct tool references beyond preview limits and reject a failed resolution", async () => {
  await withTempDir(async (dir) => {
    const bytes = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489",
      "hex",
    );
    const attachments: AssetAttachment[] = Array.from({ length: 6 }, () => ({
      kind: "asset",
      assetId: randomUUID(),
      name: "same.png",
      mimeType: "image/png",
      size: bytes.length,
    }));
    for (const file of attachments) await writeFile(join(dir, file.assetId), bytes);
    const zip: AssetAttachment = {
      kind: "asset",
      assetId: randomUUID(),
      name: "data.zip",
      mimeType: "application/zip",
      size: 128,
    };
    await writeFile(join(dir, zip.assetId), Buffer.alloc(zip.size));
    attachments.unshift(zip);
    const options = {
      text: "review",
      workspaces: [],
      attachments,
      resolveAsset: async (asset: AssetAttachment) => join(dir, asset.assetId),
      imageProcessor: {
        prepare: async () => ({ data: bytes.toString("base64"), mimeType: "image/png" }),
      },
    };
    const { files, content } = await buildUserMessageContent(options);
    assert.deepEqual(files, attachments);
    assert.ok(Array.isArray(content));
    assert.equal(content.filter((part) => part.type === "image").length, 6);
    const manifest = JSON.stringify(content);
    for (const file of files)
      assert.ok(file.kind === "asset" && manifest.includes(`eevee:asset/${file.assetId}`));
    assert.match(manifest, /binary file/);
    const compact = await buildUserMessageContent({
      ...options,
      model: { contextWindow: 8192, input: ["text", "image"] } as Model<Api>,
    });
    assert.deepEqual(compact.files, attachments);
    assert.ok(Array.isArray(compact.content));
    assert.equal(compact.content.filter((part) => part.type === "image").length, 2);
    assert.match(JSON.stringify(compact.content), /preview budget exhausted/);
    for (const images of [{ maxPerMessage: 1 }, { maxPerRequest: 1 }]) {
      const limited = await buildUserMessageContent({
        ...options,
        model: { input: ["text", "image"], inputLimits: { images } } as Model<Api>,
      });
      assert.ok(Array.isArray(limited.content));
      assert.equal(limited.content.filter((part) => part.type === "image").length, 1);
      assert.deepEqual(limited.files, attachments);
    }
    const windowed = await buildUserMessageContent({
      ...options,
      requestId: "long-manifest",
      model: { contextWindow: 1024, input: ["text"] } as Model<Api>,
    });
    assert.deepEqual(windowed.files, attachments);
    assert.match(
      JSON.stringify(windowed.content),
      /Showing [1-6] of 7 files; read eevee:input\/long-manifest/,
    );
    const textModel = { input: ["text"] } as Model<Api>;
    const result = await buildUserMessageContent({ ...options, model: textModel });
    assert.match(JSON.stringify(result.content), /text-only model/);
    assert.ok(
      Array.isArray(result.content) && result.content.every((part) => part.type === "text"),
    );
    await assert.rejects(
      buildUserMessageContent({
        ...options,
        resolveAsset: async () => {
          throw new Error("wrong project");
        },
      }),
      /wrong project/,
    );
  });
});

test("extreme dimensions and oversized input bytes are excluded before calling the processor", async () => {
  await withTempDir(async (root) => {
    const bytes = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489",
      "hex",
    );
    bytes.writeUInt32BE(10000, 16);
    bytes.writeUInt32BE(10000, 20);
    const attachments: MessageAttachment[] = [];
    for (const [name, data] of [
      ["huge.png", bytes],
      ["large.png", Buffer.alloc(9 * 1024 * 1024)],
    ] as const) {
      const path = join(root, name);
      await writeFile(path, data);
      attachments.push({
        kind: "local",
        name,
        path,
        size: data.length,
        modifiedAt: (await stat(path)).mtimeMs,
      });
    }
    let calls = 0;
    const { content } = await buildUserMessageContent({
      workspaces: [],
      text: "",
      attachments,
      imageProcessor: {
        prepare: async () => {
          calls++;
          return undefined;
        },
      },
    });
    assert.equal(calls, 0);
    assert.match(JSON.stringify(content), /pixel limit.*image too large/);
  });
});
