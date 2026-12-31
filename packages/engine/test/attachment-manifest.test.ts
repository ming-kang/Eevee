import assert from "node:assert/strict";
import fs, { mkdir, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type AssetAttachment,
  AssetId,
  type MessageAttachment,
  parseEeveeRef,
  type ToolsSettings,
} from "@eevee/protocol";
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

test("selected nested files and repeated typed mentions expose the same stable read reference", async () => {
  await withTempDir(async (root) => {
    const app = join(root, "app");
    const docs = join(app, "docs");
    await mkdir(docs, { recursive: true });
    const path = "中文 + #1.md";
    await writeFile(join(docs, path), "selected text");
    const workspaces = roots(app, docs).toReversed();
    const selected = { kind: "workspace", workspace: "ws-2", path } as const;
    for (const input of [
      { text: "", attachments: [selected] },
      { text: Array(8).fill(`@"${path}"`).join(" ") },
    ]) {
      const { content, files } = await buildUserMessageContent({ workspaces, ...input });
      assert.equal(files.length, 1);
      assert.deepEqual(
        files.map((file) => file.kind === "workspace" && file.workspace),
        ["ws-2"],
      );
      const model = JSON.stringify(content);
      const href = "eevee:ws-2/%E4%B8%AD%E6%96%87%20%2B%20%231.md";
      assert.ok(model.includes(href));
      assert.deepEqual(parseEeveeRef(href), { kind: "file", workspace: "ws-2", path });
      assert.equal(parseEeveeRef("eevee:file/notes.md?workspace=ws-2"), undefined);
      assert.ok(!model.includes(JSON.stringify(root).slice(1, -1)));
      assert.match(model, /selected text/);
    }
    await assert.rejects(
      buildUserMessageContent({ text: "", workspaces: roots(docs), attachments: [selected] }),
      { code: "workspace_not_found" },
    );
  });
});

test("explicit mentions bind the exact root and path, including quoted text and punctuation", async () => {
  await withTempDir(async (root) => {
    const docs = join(root, "docs");
    await mkdir(docs);
    await mkdir(join(root, "ws-2"));
    for (const dir of [root, docs, join(root, "ws-2")]) await writeFile(join(dir, "记录.md"), dir);
    await writeFile(join(docs, "a @记录.md，1.md"), "second");
    const workspaces = roots(root, docs).toReversed();
    const text =
      '对照@ws-2/记录.md，和 @"ws-2/a %40记录.md，1.md"。 @ws-2/记录.md. `示例 @ws-1/记录.md`';
    const { files } = await buildUserMessageContent({ text, workspaces });
    assert.deepEqual(
      files.map((f) => f.kind === "workspace" && [f.workspace, f.path]),
      [
        ["ws-2", "记录.md"],
        ["ws-2", "a @记录.md，1.md"],
      ],
    );
    const mixed = await buildUserMessageContent({
      workspaces,
      text: "@ws-1/记录.md @ws-2/记录.md",
      attachments: [{ kind: "workspace", workspace: "ws-2", path: "记录.md" }],
    });
    assert.deepEqual(
      mixed.files.map((file) => file.kind === "workspace" && file.workspace),
      ["ws-2", "ws-1"],
    );
    await assert.rejects(
      buildUserMessageContent({ text: "@ws-2/记录.md", workspaces: roots(root) }),
      { code: "workspace_not_found" },
    );
  });
});

test("repeating a typed file mention does not repeat the workspace lookup", async (t) => {
  await withTempDir(async (root) => {
    const workspaces = roots(root, join(root, "docs"));
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs", "only.md"), "one");
    const lookup = t.mock.method(fs, "realpath");
    syncBuiltinESMExports();
    try {
      const send = (count: number) =>
        buildUserMessageContent({ text: Array(count).fill("@only.md").join(" "), workspaces });
      const once = await send(1);
      const calls = lookup.mock.callCount();
      assert.ok(calls > 0);
      lookup.mock.resetCalls();
      assert.deepEqual((await send(8)).files, once.files);
      assert.equal(lookup.mock.callCount(), calls);
    } finally {
      lookup.mock.restore();
      syncBuiltinESMExports();
    }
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
    assert.doesNotMatch(JSON.stringify(content), /Use open/);
    assert.match(JSON.stringify(content), /read.*local/);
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
    const attachments: AssetAttachment[] = Array.from({ length: 6 }, (_, i) => ({
      kind: "asset",
      assetId: AssetId.from(i + 1),
      name: `${"same-".repeat(24)}image.png`,
      mimeType: "image/png",
      size: bytes.length,
    }));
    for (const file of attachments) await writeFile(join(dir, file.assetId), bytes);
    const zip: AssetAttachment = {
      kind: "asset",
      assetId: AssetId.from(7),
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
      assert.ok(file.kind === "asset" && manifest.includes(`eevee:${file.assetId}`));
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
    const windowedText = JSON.stringify(windowed.content);
    assert.match(
      windowedText,
      /Showing [1-6] of 7 files; open eevee:input\/long-manifest for the full list/,
    );
    assert.match(windowedText, /Use open on the listed references/);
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

test("manifest and omission copy follow effective open and history availability, never native read", async () => {
  await withTempDir(async (root) => {
    const attachments: MessageAttachment[] = [];
    for (let i = 0; i < 8; i++) {
      const name = `item-number-${i}.txt`;
      await writeFile(join(root, name), `body ${i}`);
      attachments.push({ kind: "workspace", workspace: "ws-1", path: name });
    }
    const render = async (tools?: ToolsSettings, requestId: string | undefined = "tool-hints") => {
      const { content } = await buildUserMessageContent({
        text: "x".repeat(8000),
        requestId,
        tools,
        workspaces: roots(root),
        attachments,
        model: { contextWindow: 700, input: ["text"] } as Model<Api>,
      });
      assert.ok(Array.isArray(content));
      return content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
    };

    const defaults = await render();
    assert.match(defaults, /Use open on the listed references/);
    assert.match(defaults, /open eevee:input\/tool-hints/);
    assert.doesNotMatch(defaults, /\bread\b/);

    const historyOnly = await render({ router: { open: false, read: true } });
    assert.match(historyOnly, /use history/);
    assert.doesNotMatch(historyOnly, /\bopen\b|\bread\b/);

    const noTools = await render({ router: { open: false, history: false, read: false } });
    assert.match(noTools, /omitted/);
    assert.doesNotMatch(noTools, /\bopen\b|\bhistory\b|\bread\b/);

    const noRequest = await render({ router: { open: true, history: false } }, "");
    assert.match(noRequest, /Use open on the listed references/);
    assert.doesNotMatch(noRequest, /\bhistory\b|eevee:input/);
    assert.match(noRequest, /full list omitted/);
    assert.doesNotMatch(noRequest, /listed references for the full list/);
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
