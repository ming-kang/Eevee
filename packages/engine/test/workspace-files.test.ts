import assert from "node:assert/strict";
import fs, {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { IncomingMessage, request } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import paths, { join } from "node:path";
import { Readable } from "node:stream";
import { mock, test } from "node:test";
import { deflateSync } from "node:zlib";
import {
  type Api,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import { fitImages } from "@earendil-works/pi-durable/images/fit";
import { type ImageProcessor, imageLimits } from "@earendil-works/pi-durable/tools";
import {
  API_PREFIX,
  MAX_ATTACHMENT_BYTES,
  parseFilePart,
  type ResolveProjectFileResponse,
  type WorkspaceFile,
  type WorkspaceTreeSnapshot,
  workspaceKey,
} from "@eevee/protocol";
import { createEeveeClient, EeveeApiError } from "@eevee/protocol/client";
import { Engine } from "../src/engine.ts";
import { EngineError } from "../src/engine-error.ts";
import { startEngineHttpServer } from "../src/http.ts";
import { buildUserMessageContent } from "../src/workspace-attachments.ts";
import { resolveInsideWorkspace, WorkspaceFileIndex } from "../src/workspace-files.ts";
import { writeWorkspaceFile } from "../src/workspace-preview.ts";
import { waitFor, withTempDir, withTestEngine } from "./helpers.ts";

test("an older scan cannot replace a forced refresh and concurrent refreshes share a scan", async () => {
  await withTempDir(async (workspace) => {
    const nested = join(workspace, "nested");
    await mkdir(nested);
    await writeFile(join(nested, "old.txt"), "");
    const index = new WorkspaceFileIndex();
    const listingCaptured = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = fs.opendir;
    const originalStat = fs.stat;
    let firstRefresh: Promise<unknown> | undefined;
    const slowStat = mock.method(fs, "stat", async (path: Parameters<typeof originalStat>[0]) => {
      if (path === workspace && firstRefresh) await firstRefresh;
      return originalStat(path);
    });
    let nestedReads = 0;
    const patch = mock.method(fs, "opendir", async (path: Parameters<typeof original>[0]) => {
      const dir = await original(path);
      if (path === nested && ++nestedReads === 1) {
        const read = dir.read.bind(dir);
        mock.method(dir, "read", async () => {
          const entry = await read();
          if (entry === null) {
            listingCaptured.resolve();
            await release.promise;
          }
          return entry;
        });
      }
      return dir;
    });
    syncBuiltinESMExports();
    try {
      const initial = index.listTree([workspace]);
      await listingCaptured.promise;
      await writeFile(join(nested, "new.txt"), "");
      const first = index.listTree([workspace], { refresh: true });
      firstRefresh = first;
      const refreshes = await Promise.all([first, index.listTree([workspace], { refresh: true })]);
      firstRefresh = undefined;
      assert.deepEqual(refreshes[0], refreshes[1]);
      assert.deepEqual(refreshes[0].workspaces[0]?.paths, ["nested/new.txt", "nested/old.txt"]);
      release.resolve();
      assert.deepEqual((await initial).workspaces[0]?.paths, ["nested/old.txt"]);
      assert.deepEqual((await index.listTree([workspace])).workspaces[0]?.paths, [
        "nested/new.txt",
        "nested/old.txt",
      ]);
      assert.equal(nestedReads, 2);
    } finally {
      release.resolve();
      patch.mock.restore();
      slowStat.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test("a wide scan retains no more than the entry budget, including across workers", async () => {
  await withTempDir(async (workspace) => {
    for (const name of ["one", "two"]) {
      const dir = join(workspace, name);
      await mkdir(dir);
      await Promise.all(
        Array.from({ length: 60 }, (_, i) => writeFile(join(dir, `file-${i}.txt`), "")),
      );
    }
    const index = new WorkspaceFileIndex({ maxScan: 100, maxTreePaths: 40 });
    const tree = (await index.listTree([workspace])).workspaces[0];
    assert.ok((tree?.total ?? 0) > 40);
    assert.ok((tree?.total ?? 0) <= 100);
    assert.equal(tree?.paths.length, 40);
    assert.equal(tree?.truncated, true);
  });
});

test("tree snapshots mark paths omitted by the depth limit", async () => {
  await withTempDir(async (workspace) => {
    const deep = join(workspace, ...Array.from({ length: 13 }, () => "dir"));
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, "hidden.txt"), "");
    const { workspaces } = await new WorkspaceFileIndex().listTree([workspace]);
    assert.equal(workspaces[0]?.truncated, true);
    assert.deepEqual(workspaces[0]?.paths, []);
  });
});

test("the workspace index builds absolute file paths only for selected search hits", async () => {
  await withTempDir(async (workspace) => {
    await writeFile(join(workspace, "one.txt"), "one");
    await writeFile(join(workspace, "two.txt"), "two");
    const index = new WorkspaceFileIndex();
    const original = paths.join;
    const joined: string[] = [];
    const patch = mock.method(paths, "join", (...parts: string[]) => {
      if (parts[0] === workspace && parts[1]?.endsWith(".txt")) joined.push(parts[1]);
      return original(...parts);
    });
    syncBuiltinESMExports();
    try {
      await index.listTree([workspace]);
      assert.deepEqual(joined, []);
      const [hit] = await index.search([workspace], "two", 1);
      assert.equal(hit?.size, 3);
      await index.search([workspace], "two", 1);
      assert.deepEqual(joined, ["two.txt"]);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test("indexed symlinks keep their resolved targets and displayed file types", async (t) => {
  await withTempDir(async (workspace) => {
    const links = join(workspace, "links");
    const source = join(workspace, "source");
    await mkdir(links);
    await mkdir(source);
    const file = join(source, "note.txt");
    await writeFile(file, "hello");
    const alias = join(links, "alias.ts");
    const folder = join(links, "folder");
    try {
      await symlink(file, alias);
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        return t.skip("Creating file symlinks requires permission");
      }
      throw error;
    }
    await symlink(source, folder, process.platform === "win32" ? "junction" : "dir");
    const index = new WorkspaceFileIndex();
    await index.listTree([workspace]);
    await unlink(alias);
    await unlink(folder);
    const hits = await index.search([workspace], "links/");
    assert.deepEqual(
      hits.map(({ path, size, mimeType }) => [path, size, mimeType]),
      [
        ["links/alias.ts", 5, "text/typescript"],
        ["links/folder/note.txt", 5, "text/plain"],
      ],
    );
  });
});

test("symlink resolution is bounded across directory workers", {
  skip: process.platform === "win32",
}, async () => {
  await withTempDir(async (workspace) => {
    const target = join(workspace, "target.txt");
    await writeFile(target, "");
    for (const name of ["a", "b"]) {
      const dir = join(workspace, name);
      await mkdir(dir);
      await Promise.all(
        Array.from({ length: 20 }, (_, i) => symlink(target, join(dir, `link-${i}`))),
      );
    }
    const original = fs.realpath;
    let active = 0;
    let peak = 0;
    const patch = mock.method(fs, "realpath", async (path: Parameters<typeof original>[0]) => {
      if (path === workspace) return original(path);
      active += 1;
      peak = Math.max(peak, active);
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return await original(path);
      } finally {
        active -= 1;
      }
    });
    syncBuiltinESMExports();
    try {
      const { workspaces } = await new WorkspaceFileIndex().listTree([workspace]);
      assert.equal(workspaces[0]?.total, 41);
      assert.ok(peak <= 2, `resolved ${peak} links at once with two directory workers`);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test("writeWorkspaceFile replaces the file atomically and only one matching write wins", async () => {
  await withTempDir(async (workspace) => {
    const path = join(workspace, "draft.txt");
    await writeFile(path, "before");
    await utimes(path, 100, 100);
    if (process.platform !== "win32") await chmod(path, 0o640);
    const before = await stat(path);
    const query = new URLSearchParams({
      workspace: workspaceKey(workspace),
      relPath: "draft.txt",
      expectedMtime: String(before.mtimeMs),
    });
    const candidates = ["left", "right"];
    const results = await Promise.allSettled(
      candidates.map((text) => writeWorkspaceFile(() => [workspace], query, Buffer.from(text))),
    );
    const [saved] = results.filter((result) => result.status === "fulfilled");
    const [conflict] = results.filter((result) => result.status === "rejected");
    assert.ok(saved);
    assert.ok(conflict?.reason instanceof EngineError && conflict.reason.status === 409);
    assert.equal(await readFile(path, "utf8"), candidates[results.indexOf(saved)]);
    const after = await stat(path);
    assert.deepEqual(saved.value, { size: after.size, mtimeMs: after.mtimeMs });
    if (process.platform !== "win32") {
      assert.notEqual(before.ino, after.ino);
      assert.equal(after.mode & 0o777, 0o640);
    }
    assert.deepEqual(await readdir(workspace), ["draft.txt"]);
  });
});

test("WorkspaceFileIndex.search respects ignore rules, skips vendor dirs, and ranks matches", async () => {
  await withTempDir(async (dir) => {
    const ws1 = join(dir, "app");
    const ws2 = join(dir, "lib");
    await mkdir(join(ws1, "src"), { recursive: true });
    await mkdir(join(ws1, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(ws1, "ignored-dir"), { recursive: true });
    await mkdir(join(ws2, "src"), { recursive: true });

    await writeFile(join(ws1, ".gitignore"), "ignored-dir/\n*.secret\n", "utf8");
    await writeFile(join(ws1, "src", "router.ts"), "export const r = 1;\n", "utf8");
    await writeFile(join(ws1, "src", "my-router-helper.ts"), "export const h = 2;\n", "utf8");
    await writeFile(join(ws1, "src", "notes.secret"), "top-secret", "utf8");
    await writeFile(join(ws1, "node_modules", "pkg", "router.js"), "ignored", "utf8");
    await writeFile(join(ws1, "ignored-dir", "router.ts"), "ignored", "utf8");
    await writeFile(join(ws2, "src", "utils.ts"), "export const u = 3;\n", "utf8");

    const index = new WorkspaceFileIndex();
    const single = await index.search([ws1], "router", 10);
    assert.deepEqual(
      single.map((f) => f.path),
      ["src/router.ts", "src/my-router-helper.ts"],
    );
    assert.equal(single[0]?.label, "src/router.ts");

    const multi = await index.search([ws1, ws2], "", 10);
    const labels = multi.map((f) => f.label);
    assert.ok(labels.includes("app/src/router.ts"));
    assert.ok(labels.includes("lib/src/utils.ts"));
    assert.ok(!labels.some((label) => label.includes("secret") || label.includes("ignored-dir")));

    const fuzzy = await index.search([ws1], "mrh", 10);
    assert.equal(fuzzy[0]?.path, "src/my-router-helper.ts");

    const top = await index.search([ws1], "router", 1);
    assert.deepEqual(top, single.slice(0, 1));

    const multiToken = await index.search([ws1, ws2], "lib ut", 10);
    assert.equal(multiToken[0]?.label, "lib/src/utils.ts");
  });
});

test("resolveInsideWorkspace rejects traversal and escaping symlinks", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "repo");
    const outside = join(dir, "outside.txt");
    await mkdir(ws, { recursive: true });
    await writeFile(join(ws, "ok.txt"), "ok", "utf8");
    await writeFile(outside, "secret", "utf8");

    const resolved = await resolveInsideWorkspace(ws, "ok.txt");
    assert.ok(resolved.endsWith("ok.txt"));

    await assert.rejects(
      () => resolveInsideWorkspace(ws, "../outside.txt"),
      (err: unknown) => err instanceof EngineError && err.code === "path_outside_workspace",
    );
    await assert.rejects(
      () => resolveInsideWorkspace(ws, outside),
      (err: unknown) => err instanceof EngineError && err.code === "path_outside_workspace",
    );

    const linkPath = join(ws, "escape.txt");
    try {
      await symlink(outside, linkPath);
    } catch {
      return;
    }
    await assert.rejects(
      () => resolveInsideWorkspace(ws, "escape.txt"),
      (err: unknown) => err instanceof EngineError && err.code === "path_outside_workspace",
    );
  });
});

async function mentionedPaths(ws: string, text: string) {
  const parts = await buildUserMessageContent({ text, workspaces: [ws] });
  assert.ok(Array.isArray(parts));
  return parts.slice(0, -1).map((part) => part.type === "text" && parseFilePart(part.text)?.path);
}

test("file mentions preserve leading dots and never turn outside paths into workspace files", async () => {
  await withTempDir(async (ws) => {
    for (const name of [".rules", "rules", "outside"]) await writeFile(join(ws, name), name);
    assert.deepEqual(await mentionedPaths(ws, "Check @.rules and @./.rules, not @../outside"), [
      ".rules",
    ]);
  });
});

test("Ticket and Worker references never attach same-named files implicitly", async () => {
  await withTempDir(async (ws) => {
    for (const name of ["t-2", "w-1", "t-2.md"]) await writeFile(join(ws, name), "contents");
    assert.deepEqual(await mentionedPaths(ws, "@t-2, @w-1 and @t-2.md"), ["t-2.md"]);
    assert.deepEqual(await mentionedPaths(ws, "@file:t-2 @./w-1"), ["t-2", "w-1"]);
  });
});

test("file mentions parse paths, quote spaces, ignore emails and stop after four unique files", async () => {
  await withTempDir(async (ws) => {
    await mkdir(join(ws, "src"));
    for (const name of ["src/index.ts", "src/my doc.md", "example.com", "a", "b", "c"])
      await writeFile(join(ws, name), name);
    const text = 'Check @src/index.ts, @"src/my doc.md" or mail dev@example.com, @a @a @b @c';
    assert.deepEqual(await mentionedPaths(ws, text), ["src/index.ts", "src/my doc.md", "a", "b"]);
  });
});

const pngHeader = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489",
  "hex",
);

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

function noisyPng(size: number): Buffer {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  let state = 0x12345678;
  for (let offset = 0; offset < raw.length; offset++) {
    if (offset % stride === 0) {
      raw[offset] = 0;
      continue;
    }
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    raw[offset] = state >>> 24;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const identityImages: ImageProcessor = {
  prepare: async (bytes, mimeType) => ({
    data: Buffer.from(bytes).toString("base64"),
    mimeType,
  }),
};

test("buildUserMessageContent reports every image omitted by the image processor", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "vector.svg"), "<svg/>");
    await writeFile(join(dir, "scan.tiff"), "scan");
    const oversized = Buffer.from(pngHeader);
    oversized.writeUInt32BE(8001, 16);
    const rejecting: ImageProcessor = { prepare: async () => undefined };
    const parts = await buildUserMessageContent({
      text: "Review @scan.tiff",
      workspaces: [dir],
      imageProcessor: rejecting,
      attachments: [
        {
          kind: "inline",
          name: "large.png",
          mimeType: "image/png",
          data: oversized.toString("base64"),
        },
        {
          kind: "inline",
          name: "bad.jpg",
          mimeType: "image/jpeg",
          data: pngHeader.toString("base64"),
        },
        { kind: "workspace", workspace: workspaceKey(dir), path: "vector.svg" },
        { kind: "inline", name: "photo.bmp", mimeType: "image/bmp", data: "Qk0=" },
      ],
    });
    assert.ok(Array.isArray(parts));
    assert.equal(parts.length, 2);
    assert.deepEqual(parts[0], { type: "text", text: "Review @scan.tiff" });
    const note = parts[1];
    assert.ok(note?.type === "text");
    const lines = note.text.split("\n");
    assert.deepEqual(lines, [
      "An image (image/png) cannot be prepared for the model and was left out.",
      "An image (image/jpeg) cannot be prepared for the model and was left out.",
      "An image (image/svg+xml) cannot be prepared for the model and was left out.",
      "An image (image/bmp) cannot be prepared for the model and was left out.",
    ]);

    const mentioned = await buildUserMessageContent({
      text: "@scan.tiff",
      workspaces: [dir],
      imageProcessor: rejecting,
    });
    assert.ok(Array.isArray(mentioned));
    assert.equal(mentioned.length, 2);
    assert.deepEqual(mentioned[0], { type: "text", text: "@scan.tiff" });
    assert.ok(
      mentioned[1]?.type === "text" &&
        mentioned[1].text ===
          "An image (image/tiff) cannot be prepared for the model and was left out.",
    );
  });
});

test("buildUserMessageContent handles inline images, text files, workspace files, and @ mentions", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "repo");
    await mkdir(join(ws, "src"), { recursive: true });
    await writeFile(join(ws, "src", "a.ts"), "export const a = 1;\n", "utf8");

    const plain = await buildUserMessageContent({ text: "hello", workspaces: [ws] });
    assert.equal(plain, "hello");

    const pngBase64 = pngHeader.toString("base64");
    const noteBase64 = Buffer.from("note content", "utf8").toString("base64");

    const parts = await buildUserMessageContent({
      text: "Look at @src/a.ts",
      workspaces: [ws],
      imageProcessor: identityImages,
      attachments: [
        { kind: "inline", name: "shot.png", mimeType: "image/png", data: pngBase64 },
        { kind: "inline", name: "note.txt", mimeType: "text/plain", data: noteBase64 },
        { kind: "workspace", workspace: workspaceKey(ws), path: "src/a.ts" },
      ],
    });

    assert.ok(Array.isArray(parts));
    assert.equal(parts.length, 4);
    assert.deepEqual(parts[0], { type: "image", data: pngBase64, mimeType: "image/png" });

    const [, note, source] = parts;
    assert.ok(note?.type === "text" && source?.type === "text");
    assert.equal(parseFilePart(note.text)?.name, "note.txt");
    assert.ok(note.text.endsWith("\nnote content\n</file>"));
    assert.equal(parseFilePart(source.text)?.path, "src/a.ts");
    assert.ok(source.text.endsWith("\nexport const a = 1;\n\n</file>"));

    assert.deepEqual(parts[3], { type: "text", text: "Look at @src/a.ts" });

    const oversized = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 1).toString("base64");
    await assert.rejects(
      () =>
        buildUserMessageContent({
          text: "",
          workspaces: [ws],
          attachments: [
            { kind: "inline", name: "huge.png", mimeType: "image/png", data: oversized },
          ],
        }),
      (err: unknown) => err instanceof EngineError && err.code === "attachment_too_large",
    );

    await assert.rejects(
      () =>
        buildUserMessageContent({
          text: "",
          workspaces: [ws],
          attachments: [{ kind: "workspace", workspace: workspaceKey(ws), path: "src" }],
        }),
      (err: unknown) => err instanceof EngineError && err.code === "not_a_file",
    );
    const bigPath = join(ws, "big.txt");
    await writeFile(bigPath, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x61));
    await assert.rejects(
      () =>
        buildUserMessageContent({
          text: "",
          workspaces: [ws],
          attachments: [{ kind: "workspace", workspace: workspaceKey(ws), path: "big.txt" }],
        }),
      (err: unknown) => err instanceof EngineError && err.code === "attachment_too_large",
    );
  });
});

test("HTTP API lists project files and accepts multimodal payloads larger than 2 MiB", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "data");
    const ws = join(dir, "repo");
    const docs = join(dir, "docs");
    await mkdir(join(ws, "src"), { recursive: true });
    await mkdir(docs);
    await writeFile(join(ws, "src", "app.ts"), "export const ok = true;\n", "utf8");
    await writeFile(join(docs, "guide.md"), "# Guide");

    const seenUserMessages: Message[] = [];
    const faux = fauxProvider({ models: [{ id: "faux-1", input: ["text", "image"] }] });
    faux.setResponses([
      (ctx) => {
        const last = ctx.messages.findLast((m) => m.role === "user");
        if (last) seenUserMessages.push(last);
        return fauxAssistantMessage("received");
      },
    ]);
    const models = createModels();
    models.setProvider(faux.provider);

    const engine = await Engine.open({
      dataDir,
      models,
      defaultModelSlots: { router: { provider: faux.provider.id, modelId: "faux-1" } },
    });
    const server = await startEngineHttpServer(engine, {
      port: 0,
      webDistDir: false,
    });
    try {
      const client = createEeveeClient({ baseUrl: server.url });
      const { project } = await client.createProject({ title: "Demo", workspaces: [ws, docs] });

      const listed = await client.listProjectFiles(project.id, { q: "app", limit: 10 });
      assert.equal(listed.files.length, 1);
      assert.equal(listed.files[0]?.path, "src/app.ts");
      const scoped = await client.listProjectFiles(project.id, { workspace: workspaceKey(docs) });
      assert.deepEqual(
        scoped.files.map((file) => [file.workspace, file.path]),
        [[workspaceKey(docs), "guide.md"]],
      );

      const largeImage = noisyPng(900);
      assert.ok(largeImage.length > 2 * 1024 * 1024);
      assert.ok(largeImage.length < MAX_ATTACHMENT_BYTES);
      const largeImageBase64 = largeImage.toString("base64");
      const sent = await client.sendRouterMessage(project.id, {
        text: "Review @src/app.ts",
        attachments: [
          { kind: "inline", name: "screen.png", mimeType: "image/png", data: largeImageBase64 },
        ],
      });
      assert.deepEqual(sent, { ok: true });

      await waitFor(() => seenUserMessages.length > 0, "faux provider to receive the user message");
      assert.equal(seenUserMessages.length, 1);
      const userMsg = seenUserMessages[0];
      assert.equal(userMsg?.role, "user");
      assert.ok(Array.isArray(userMsg.content));
      assert.equal(userMsg.content[0]?.type, "image");
      if (userMsg.content[0]?.type === "image") {
        assert.equal(userMsg.content[0].data, largeImageBase64);
      }
      assert.equal(userMsg.content[1]?.type, "text");
      assert.equal(parseFilePart(userMsg.content[1]?.text ?? "")?.path, "src/app.ts");
      assert.deepEqual(userMsg.content[2], { type: "text", text: "Review @src/app.ts" });
    } finally {
      await server.close();
      await engine.close();
    }
  });
});

test("WorkspaceFileIndex.search, resolveInsideWorkspace, and GET /projects/:id/files return workspace_unreadable for missing or unreadable roots", async () => {
  await withTempDir(async (dir) => {
    const index = new WorkspaceFileIndex();
    const missingRoot = join(dir, "does-not-exist");
    const fileAsRoot = join(dir, "not-a-dir.txt");
    await writeFile(fileAsRoot, "plain file", "utf8");

    await assert.rejects(
      () => index.search([missingRoot]),
      (err: unknown) =>
        err instanceof EngineError && err.status === 422 && err.code === "workspace_unreadable",
    );
    await assert.rejects(
      () => index.search([fileAsRoot]),
      (err: unknown) =>
        err instanceof EngineError && err.status === 422 && err.code === "workspace_unreadable",
    );
    await assert.rejects(
      () => resolveInsideWorkspace(missingRoot, "README.md"),
      (err: unknown) =>
        err instanceof EngineError && err.status === 422 && err.code === "workspace_unreadable",
    );

    const existingRoot = join(dir, "existing");
    await mkdir(existingRoot, { recursive: true });
    await assert.rejects(
      () => resolveInsideWorkspace(existingRoot, "no-such-file.txt"),
      (err: unknown) =>
        err instanceof EngineError && err.status === 404 && err.code === "file_not_found",
    );

    const dataDir = join(dir, "data");
    const ws = join(dir, "repo");
    await mkdir(ws, { recursive: true });
    await writeFile(join(ws, "hello.ts"), "export const x = 1;\n", "utf8");

    const engine = await Engine.open({ dataDir });
    const server = await startEngineHttpServer(engine, {
      port: 0,
      webDistDir: false,
    });
    try {
      const client = createEeveeClient({ baseUrl: server.url });
      const { project } = await client.createProject({ title: "Vanishing", workspaces: [ws] });
      assert.equal((await client.listProjectFiles(project.id)).files.length, 1);

      await rm(ws, { recursive: true, force: true });
      await assert.rejects(
        () => client.listProjectFiles(project.id),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 422 &&
          err.error.code === "workspace_unreadable",
      );

      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const lockedRoot = join(dir, "locked");
        await mkdir(lockedRoot, { recursive: true });
        await chmod(lockedRoot, 0o000);
        try {
          await assert.rejects(
            () => index.search([lockedRoot]),
            (err: unknown) =>
              err instanceof EngineError &&
              err.status === 422 &&
              err.code === "workspace_unreadable",
          );
        } finally {
          await chmod(lockedRoot, 0o755);
        }
      }
    } finally {
      await server.close();
      await engine.close();
    }
  });
});

test("WorkspaceFileIndex is scoped per Engine instance and cleared on close", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "repo");
    await mkdir(join(ws, "src"), { recursive: true });
    await writeFile(join(ws, "src", "one.ts"), "export const one = 1;\n", "utf8");

    const engineA = await Engine.open({ dataDir: join(dir, "home-a"), userHomeDir: null });
    const engineB = await Engine.open({ dataDir: join(dir, "home-b"), userHomeDir: null });
    try {
      assert.notEqual(engineA.workspaceIndex, engineB.workspaceIndex);
      const projA = await engineA.projects.create({ title: "A", workspaces: [ws] });
      const projB = await engineB.projects.create({ title: "B", workspaces: [ws] });

      assert.equal(engineA.workspaceIndex.size, 0);
      assert.equal(engineB.workspaceIndex.size, 0);

      const filesA = await engineA.projects.listFiles(projA.id, {});
      assert.equal(filesA.files.length, 1);
      assert.equal(engineA.workspaceIndex.size, 1);
      assert.equal(engineB.workspaceIndex.size, 0);

      await engineA.close();
      assert.equal(engineA.workspaceIndex.size, 0);

      const filesB = await engineB.projects.listFiles(projB.id, {});
      assert.equal(filesB.files.length, 1);
      assert.equal(engineB.workspaceIndex.size, 1);
    } finally {
      await engineA.close();
      await engineB.close();
      assert.equal(engineB.workspaceIndex.size, 0);
    }
  });
});

test("WorkspaceFileIndex.listTree returns path-first snapshots with dotfiles, empty dirs, ignore rules, and refresh", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "repo");
    const docs = join(dir, "docs");
    const outside = join(dir, "outside");
    await mkdir(join(ws, ".git"), { recursive: true });
    await mkdir(join(ws, ".github", "workflows"), { recursive: true });
    await mkdir(join(ws, "empty-dir"), { recursive: true });
    await mkdir(join(ws, "src", "nested"), { recursive: true });
    await mkdir(join(ws, "dist"), { recursive: true });
    await mkdir(docs, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(ws, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    await writeFile(join(ws, ".gitignore"), "dist/\n*.log\n", "utf8");
    await writeFile(join(ws, ".github", "workflows", "ci.yml"), "name: ci\n", "utf8");
    await writeFile(join(ws, "README.md"), "# Repo\n", "utf8");
    await writeFile(join(ws, "debug.log"), "trace\n", "utf8");
    await writeFile(join(ws, "src", "nested", "deep.ts"), "export const x = 1;\n", "utf8");
    await writeFile(join(docs, "guide.md"), "# Guide\n", "utf8");
    await writeFile(join(outside, "secret.txt"), "nope", "utf8");

    const index = new WorkspaceFileIndex();
    const tree = await index.listTree([ws, docs]);
    assert.equal(tree.workspaces.length, 2);
    const repoSnap = tree.workspaces[0];
    assert.ok(repoSnap);
    assert.equal(repoSnap.workspace, workspaceKey(ws));
    assert.equal(repoSnap.rootName, "repo");
    assert.equal(repoSnap.truncated, false);
    assert.deepEqual(repoSnap.paths, [
      ".github/workflows/ci.yml",
      ".gitignore",
      "empty-dir/",
      "README.md",
      "src/nested/deep.ts",
    ]);
    assert.equal(repoSnap.total, repoSnap.paths.length);
    assert.deepEqual(repoSnap.hidden, ["dist"]);

    const scoped = await index.listTree([ws, docs], { workspace: workspaceKey(docs) });
    assert.equal(scoped.workspaces.length, 1);
    assert.deepEqual(scoped.workspaces[0]?.paths, ["guide.md"]);

    await assert.rejects(
      () => index.listTree([ws, docs], { workspace: workspaceKey("/elsewhere") }),
      (err: unknown) => err instanceof EngineError && err.code === "workspace_not_found",
    );

    await writeFile(join(ws, "src", "added.ts"), "export const y = 2;\n", "utf8");
    const refreshed = await index.listTree([ws, docs], {
      workspace: workspaceKey(ws),
      refresh: true,
    });
    assert.ok(refreshed.workspaces[0]?.paths.includes("src/added.ts"));
  });
});

test("fitImages adapts non-inline BMP images to model limits and reports notes", async () => {
  const png = Buffer.from("converted png bytes");
  let seenLimits: unknown;
  let seenMime: string | undefined;
  const processor: ImageProcessor = {
    prepare: async (_bytes, mimeType, limits) => {
      seenMime = mimeType;
      seenLimits = limits;
      return {
        data: png.toString("base64"),
        mimeType: "image/png",
        convertedFrom: "image/bmp",
        resized: { from: { width: 1200, height: 600 }, to: { width: 640, height: 320 } },
      };
    },
  };
  const model = {
    inputLimits: { images: { resize: { maxWidth: 640, maxHeight: 480, maxBytes: 900_000 } } },
  } as unknown as Model<Api>;
  const parts = await buildUserMessageContent({
    text: "Inspect",
    workspaces: [],
    model,
    imageProcessor: processor,
    attachments: [{ kind: "inline", name: "shot.bmp", mimeType: "image/bmp", data: "Qk1CTVA=" }],
  });
  assert.equal(seenMime, "image/bmp");
  assert.deepEqual(seenLimits, { maxWidth: 640, maxHeight: 480, maxBytes: 900_000 });
  assert.deepEqual(parts, [
    { type: "image", data: png.toString("base64"), mimeType: "image/png" },
    { type: "text", text: "Inspect" },
    {
      type: "text",
      text: "Converted from image/bmp to image/png.\nResized from 1200x600 to 640x320. Multiply coordinates by 1.88 to map them to the original.",
    },
  ]);
});

test("fitImages keeps compliant images unchanged and omits processor failures with reasons", async () => {
  const unchanged = await buildUserMessageContent({
    text: "",
    workspaces: [],
    imageProcessor: identityImages,
    attachments: [{ kind: "inline", name: "a.png", mimeType: "image/png", data: "aGVsbG8=" }],
  });
  assert.deepEqual(unchanged, [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);

  const failing: ImageProcessor = {
    prepare: async () => {
      throw new Error("decoder rejected pixel stream");
    },
  };
  const omitted = await buildUserMessageContent({
    text: "fallback",
    workspaces: [],
    imageProcessor: failing,
    attachments: [{ kind: "inline", name: "a.png", mimeType: "image/png", data: "aGVsbG8=" }],
  });
  assert.deepEqual(omitted, [
    { type: "text", text: "fallback" },
    {
      type: "text",
      text: "An image (image/png) cannot be prepared for the model and was left out: decoder rejected pixel stream.",
    },
  ]);
});

test("fitImages omits malformed base64 without invoking the processor", async () => {
  let calls = 0;
  const processor: ImageProcessor = {
    prepare: async () => {
      calls += 1;
      return undefined;
    },
  };
  const fitted = await fitImages(
    [{ type: "image", data: "%%%not-base64%%%", mimeType: "image/png" }],
    imageLimits(undefined),
    processor,
  );
  assert.equal(calls, 0);
  assert.equal(fitted.kind, "fitted");
  if (fitted.kind === "fitted") {
    assert.deepEqual(fitted.content, []);
    assert.equal(fitted.notes.length, 1);
    assert.match(fitted.notes[0] ?? "", /image\/png.*cannot be prepared.*left out:/);
  }
});

test("Router file resolution uses the reply's workspace even before the first visit", async () => {
  await withTestEngine(
    async ({ client, dir }) => {
      const roots = [join(dir, "research"), join(dir, "docs")];
      const [research, docs] = roots.map(workspaceKey);
      for (const root of roots) {
        await mkdir(root);
        await writeFile(join(root, "paper.md"), root);
      }
      const { project } = await client.createProject({ title: "Paper", workspaces: roots });
      await client.sendRouterMessage(project.id, { text: "Show me the draft" });
      await waitFor(
        async () => (await client.getProjectState(project.id)).router.activity === "idle",
        "Router idle",
      );
      const { entries } = await client.listAgentEntries(project.id, { kind: "router" });
      const reply = entries.findLast((entry) =>
        entry.model?.some((message) => message.role === "assistant"),
      );
      assert.ok(reply);
      const ref = { path: "paper.md", routerEntryId: reply.id };
      await client.updateProject(project.id, { workspaces: roots.toReversed() });
      assert.equal((await fileOf(client.resolveProjectFile(project.id, ref))).workspace, research);
      assert.equal(
        (await fileOf(client.resolveProjectFile(project.id, { ...ref, workspace: "0" }))).workspace,
        research,
      );
      assert.equal(
        (await fileOf(client.resolveProjectFile(project.id, { path: ref.path }))).workspace,
        docs,
      );
      const missing = (error: unknown) =>
        error instanceof EeveeApiError && error.error.code === "file_not_found";
      await assert.rejects(
        client.resolveProjectFile(project.id, { ...ref, workspace: "1" }),
        missing,
      );
      await client.updateProject(project.id, { workspaces: roots.slice(1) });
      await assert.rejects(client.resolveProjectFile(project.id, ref), missing);
    },
    {
      responseFactory: () =>
        fauxAssistantMessage(
          "[Draft](eevee:file/paper.md) and [source](eevee:file/paper.md?workspace=0#L1)",
        ),
    },
  );
});

async function fileOf(found: Promise<ResolveProjectFileResponse>) {
  const target = await found;
  assert.ok("file" in target);
  return target.file;
}

test("a file's address means the same folder however the workspaces are ordered", async () => {
  await withTestEngine(
    async ({ client, dir, url }) => {
      const [app, docs] = [join(dir, "app"), join(dir, "docs")] as const;
      for (const [root, text] of [
        [app, "app"],
        [docs, "docs"],
      ] as const) {
        await mkdir(root);
        for (const name of ["page.png", "page.html", "note.md"])
          await writeFile(join(root, name), text);
      }
      const { id } = (await client.createProject({ title: "Two", workspaces: [app, docs] }))
        .project;
      const files = `${url}${API_PREFIX}/projects/${id}/files`;
      const text = async (address: string) => {
        const response = await fetch(`${files}/${address}`);
        return response.ok ? response.text() : response.status;
      };
      const raw = (workspace: string) => text(`raw?workspace=${workspace}&relPath=page.png`);
      const serve = (workspace: string) => text(`serve/${workspace}/page.html`);
      const key = workspaceKey(app);
      const write = (content: string) =>
        client.writeWorkspaceFile(id, { workspace: key, path: "note.md" }, content);

      const named = { [key]: "app/note.md", [workspaceKey(docs)]: "docs/note.md" };
      const rootOf = { [key]: "app", [workspaceKey(docs)]: "docs" };
      const labels = (found: readonly WorkspaceFile[]) =>
        Object.fromEntries(found.map((file) => [file.workspace, file.label]));
      const rootNames = (found: readonly WorkspaceTreeSnapshot[]) =>
        Object.fromEntries(found.map((item) => [item.workspace, item.rootName]));

      for (const workspaces of [
        [app, docs],
        [docs, app],
        [app, docs],
      ]) {
        await client.updateProject(id, { workspaces });
        assert.deepEqual([await raw(key), await serve(key)], ["app", "app"]);
        const { workspace } = await fileOf(
          client.resolveProjectFile(id, { workspace: app, path: "page.png" }),
        );
        assert.equal(workspace, key);
        const listed = await client.listProjectFiles(id, { q: "note.md" });
        assert.deepEqual(labels(listed.files), named);
        assert.deepEqual(
          (await client.listProjectFiles(id, { q: "note.md", workspace: key })).files.map(
            (file) => file.workspace,
          ),
          [key],
        );
        const tree = await client.listProjectFileTree(id);
        assert.deepEqual(rootNames(tree.workspaces), rootOf);
        const { workspaces: scoped } = await client.listProjectFileTree(id, { workspace: key });
        assert.deepEqual(rootNames(scoped), { [key]: "app" });
        const git = await client.getProjectGitStatus(id);
        assert.deepEqual(
          git.workspaces.map((item) => item.workspace),
          workspaces.map(workspaceKey),
        );
        const diff = await client.getWorkspaceGitDiff(id, { workspace: key, relPath: "note.md" });
        assert.equal(diff.workspace, key);
        await write(String(workspaces.indexOf(app)));
        assert.equal(await readFile(join(docs, "note.md"), "utf8"), "docs");
      }
      assert.deepEqual([await raw("0"), await serve("0")], [404, 404]);

      await client.updateProject(id, { workspaces: [docs] });
      assert.deepEqual([await raw(key), await serve(key)], [404, 404]);
      await assert.rejects(
        write("lost"),
        (error: unknown) =>
          error instanceof EeveeApiError && error.error.code === "workspace_not_found",
      );
      assert.equal(await raw(workspaceKey(docs)), "docs");
    },
    { faux: false },
  );
});

test("file references resolve exactly, never to a similarly named file elsewhere", async () => {
  await withTempDir(async (dir) => {
    const first = join(dir, "first");
    const second = join(dir, "second");
    await mkdir(join(first, "out"), { recursive: true });
    await mkdir(join(second, "out"), { recursive: true });
    await writeFile(join(first, "out", "paper.md"), "first");
    await writeFile(join(second, "paper.md"), "second");
    await writeFile(join(second, "out", "paper.md"), "second output");
    const missing = (error: unknown) =>
      error instanceof EeveeApiError && error.error.code === "file_not_found";
    const engine = await Engine.open({ dataDir: join(dir, "data") });
    const server = await startEngineHttpServer(engine, { port: 0, webDistDir: false });
    try {
      const client = createEeveeClient({ baseUrl: server.url });
      const { project } = await client.createProject({ title: "Paper", workspaces: [first] });
      const output = await fileOf(
        client.resolveProjectFile(project.id, {
          workspace: first,
          path: "out/paper.md",
        }),
      );
      assert.deepEqual(
        [output.workspace, output.path, output.label],
        [workspaceKey(first), "out/paper.md", "out/paper.md"],
      );
      await assert.rejects(client.resolveProjectFile(project.id, { path: "paper.md" }), missing);
      await client.updateProject(project.id, { workspaces: [second] });
      await assert.rejects(
        client.resolveProjectFile(project.id, { workspace: first, path: "out/paper.md" }),
        missing,
      );
      await assert.rejects(
        client.resolveProjectFile(project.id, { path: join(first, "out", "paper.md") }),
        missing,
      );
      await client.updateProject(project.id, { workspaces: [second, first] });
      const absolute = await fileOf(
        client.resolveProjectFile(project.id, {
          path: join(first, "out", "paper.md"),
        }),
      );
      assert.deepEqual(
        [absolute.workspace, absolute.path, absolute.label],
        [workspaceKey(first), "out/paper.md", "first/out/paper.md"],
      );
      const labelled = await fileOf(
        client.resolveProjectFile(project.id, { path: "first/out/paper.md" }),
      );
      assert.equal(labelled.workspace, workspaceKey(first));
      const primary = await fileOf(client.resolveProjectFile(project.id, { path: "paper.md" }));
      assert.deepEqual([primary.workspace, primary.path], [workspaceKey(second), "paper.md"]);
      assert.deepEqual(await client.resolveProjectFile(project.id, { path: "first/out" }), {
        directory: { workspace: workspaceKey(first), path: "out" },
      });
    } finally {
      await server.close();
      await engine.close();
    }
  });
});

test("aborted /files/raw streams do not log http.unhandled_error while post-header I/O errors still do", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => lines.push(args.map(String).join(" ")));
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws);
    const largePath = join(ws, "large.bin");
    const brokenPath = join(ws, "broken.bin");
    await writeFile(largePath, Buffer.alloc(8 * 1024 * 1024, 65));
    await writeFile(brokenPath, "hello");

    const originalOpen = fs.open;
    const openPatch = mock.method(fs, "open", async (...args: Parameters<typeof originalOpen>) => {
      const handle = await originalOpen(...args);
      if (args[0] === brokenPath) {
        mock.method(handle, "createReadStream", () => {
          let sent = false;
          return new Readable({
            read() {
              if (!sent) {
                sent = true;
                this.push(Buffer.from("he"));
              } else {
                this.destroy(Object.assign(new Error("disk failed"), { code: "EIO" }));
              }
            },
          });
        });
      }
      return handle;
    });
    syncBuiltinESMExports();

    const engine = await Engine.open({ dataDir: join(dir, "data") });
    const server = await startEngineHttpServer(engine, { port: 0, webDistDir: false });
    try {
      const client = createEeveeClient({ baseUrl: server.url });
      const { project } = await client.createProject({ title: "Stream", workspaces: [ws] });
      const rawUrl = (relPath: string) =>
        `${server.url}${API_PREFIX}/projects/${encodeURIComponent(project.id)}/files/raw?workspace=${workspaceKey(ws)}&relPath=${encodeURIComponent(relPath)}`;

      const aborted = await fetch(rawUrl("large.bin"));
      assert.equal(aborted.status, 200);
      await aborted.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, 100));

      const unhandledAfterAbort = lines
        .map((line) => JSON.parse(line) as { event: string; route?: string })
        .filter((entry) => entry.event === "http.unhandled_error");
      assert.deepEqual(unhandledAfterAbort, []);

      await fetch(rawUrl("broken.bin"))
        .then((res) => res.arrayBuffer())
        .catch(() => {});
      await waitFor(
        async () =>
          lines
            .map((line) => JSON.parse(line) as { event: string; route?: string })
            .some(
              (entry) =>
                entry.event === "http.unhandled_error" &&
                entry.route === "/projects/:projectId/files/raw",
            ),
        "post-header I/O error logged",
      );
    } finally {
      openPatch.mock.restore();
      syncBuiltinESMExports();
      await server.close();
      await engine.close();
    }
  });
});

test("an attachment sends the file from the folder it was picked in, or nothing", async () => {
  await withTempDir(async (dir) => {
    const [app, docs] = [join(dir, "app"), join(dir, "docs")] as const;
    for (const root of [app, docs]) {
      await mkdir(root);
      await writeFile(join(root, "note.md"), root === app ? "from app" : "from docs");
    }
    const send = (workspaces: string[]) =>
      buildUserMessageContent({
        text: "Read",
        workspaces,
        attachments: [{ kind: "workspace", workspace: workspaceKey(docs), path: "note.md" }],
      });
    for (const workspaces of [
      [app, docs],
      [docs, app],
    ]) {
      const sent = JSON.stringify(await send(workspaces));
      assert.match(sent, /from docs/);
      assert.doesNotMatch(sent, /from app/);
    }
    await assert.rejects(
      send([app]),
      (error: unknown) => error instanceof EngineError && error.code === "workspace_not_found",
    );
  });
});

test("a save still arriving when its workspace is removed changes nothing", async (t) => {
  const bodyReads = new Map<string, () => void>();
  const original = IncomingMessage.prototype[Symbol.asyncIterator];
  const patch = mock.method(
    IncomingMessage.prototype,
    Symbol.asyncIterator,
    async function* (this: IncomingMessage) {
      let first = true;
      for await (const chunk of original.call(this)) {
        if (first) {
          first = false;
          const url = this.url ?? "";
          bodyReads.get(url)?.();
          bodyReads.delete(url);
        }
        yield chunk;
      }
    },
  );
  t.after(() => patch.mock.restore());
  await withTestEngine(
    async ({ client, dir, url }) => {
      const [app, docs] = [join(dir, "app"), join(dir, "docs")] as const;
      for (const root of [app, docs]) {
        await mkdir(root);
        await writeFile(join(root, "note.md"), "before");
      }
      const { id } = (await client.createProject({ title: "Two", workspaces: [app, docs] }))
        .project;
      const slow = async (
        method: string,
        path: string,
        [first, rest]: readonly [string, string],
        meanwhile: () => Promise<unknown>,
      ) => {
        const target = `${API_PREFIX}/projects/${id}/files/${path}`;
        const started = Promise.withResolvers<void>();
        bodyReads.set(target, started.resolve);
        const { promise, resolve, reject } = Promise.withResolvers<{
          status: number | undefined;
          code: string;
        }>();
        const sent = request(`${url}${target}`, {
          method,
          headers: { "Content-Type": "application/json" },
        });
        sent.on("response", async (response) => {
          try {
            const { code } = JSON.parse(Buffer.concat(await response.toArray()).toString("utf8"));
            resolve({ status: response.statusCode, code: code ?? "saved" });
          } catch (error) {
            reject(error);
          }
        });
        sent.on("error", reject);
        sent.write(first);
        try {
          await started.promise;
          await meanwhile();
          sent.end(rest);
          return await promise;
        } catch (error) {
          sent.destroy();
          throw error;
        } finally {
          bodyReads.delete(target);
        }
      };
      const key = workspaceKey(docs);
      const target = `raw?workspace=${key}&relPath=note.md`;
      const remove = () => client.updateProject(id, { workspaces: [app] });
      const kept = async () => {
        assert.equal(await readFile(join(docs, "note.md"), "utf8"), "before");
        assert.deepEqual(await readdir(docs), ["note.md"]);
      };

      assert.deepEqual(await slow("PUT", target, ["af", "ter"], remove), {
        status: 404,
        code: "workspace_not_found",
      });
      await kept();
      await client.updateProject(id, { workspaces: [app, docs] });
      const open = JSON.stringify({ workspace: key, relPath: "gone.md", action: "open" });
      const halves = [open.slice(0, 9), open.slice(9)] as const;
      assert.deepEqual(await slow("POST", "open", halves, remove), {
        status: 404,
        code: "workspace_not_found",
      });

      await client.updateProject(id, { workspaces: [app, docs] });
      assert.deepEqual(await slow("PUT", target, ["af", "ter"], () => client.deleteProject(id)), {
        status: 404,
        code: "project_not_found",
      });
      await kept();
    },
    { faux: false },
  );
});

test("a save ready to replace its file gives up once the workspace is gone", async (t) => {
  await withTempDir(async (workspace) => {
    const path = join(workspace, "note.md");
    await writeFile(path, "before");
    let workspaces = [workspace];
    let waiting: string[] = [];
    const original = fs.lstat;
    const patch = mock.method(fs, "lstat", async (file: Parameters<typeof original>[0]) => {
      const names = await readdir(workspace);
      if (file === path && names.length > 1) {
        waiting = names;
        workspaces = [];
      }
      return original(file);
    });
    syncBuiltinESMExports();
    t.after(() => {
      patch.mock.restore();
      syncBuiltinESMExports();
    });
    const query = new URLSearchParams({ workspace: workspaceKey(workspace), relPath: "note.md" });
    await assert.rejects(
      writeWorkspaceFile(() => workspaces, query, Buffer.from("after")),
      (error: unknown) => error instanceof EngineError && error.code === "workspace_not_found",
    );
    assert.equal(waiting.length, 2);
    assert.equal(await readFile(path, "utf8"), "before");
    assert.deepEqual(await readdir(workspace), ["note.md"]);
  });
});
