import assert from "node:assert/strict";
import fs, {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import { mock, test } from "node:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type Message,
} from "@earendil-works/pi-ai";
import {
  API_PREFIX,
  MAX_ATTACHMENT_BYTES,
  parseFilePart,
  type ResolveProjectFileResponse,
} from "@eevee/protocol";
import { createEeveeClient, EeveeApiError } from "@eevee/protocol/client";
import { Engine } from "../src/engine.ts";
import { EngineError } from "../src/engine-error.ts";
import { startEngineHttpServer } from "../src/http.ts";
import { imageHeaderIssue } from "../src/image-header.ts";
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
      workspace: "0",
      relPath: "draft.txt",
      expectedMtime: String(before.mtimeMs),
    });
    const candidates = ["left", "right"];
    const results = await Promise.allSettled(
      candidates.map((text) => writeWorkspaceFile([workspace], query, Buffer.from(text))),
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

test("buildUserMessageContent omits oversized, malformed, and unsupported images", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "vector.svg"), "<svg/>");
    await writeFile(join(dir, "scan.tiff"), "scan");
    const oversized = Buffer.from(pngHeader);
    oversized.writeUInt32BE(8001, 16);
    const parts = await buildUserMessageContent({
      text: "Review @scan.tiff",
      workspaces: [dir],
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
        { kind: "workspace", workspace: 0, path: "vector.svg" },
        { kind: "inline", name: "photo.bmp", mimeType: "image/bmp", data: "Qk0=" },
      ],
    });
    assert.deepEqual(parts, [
      {
        type: "text",
        text: "[Image omitted: large.png — 8001 × 1 pixels exceeds the 8000px per-side limit.]",
      },
      { type: "text", text: "[Image omitted: bad.jpg — invalid or unreadable image/jpeg header.]" },
      {
        type: "text",
        text: "[Image omitted: vector.svg — unsupported image format (image/svg+xml).]",
      },
      { type: "text", text: "[Image omitted: photo.bmp — unsupported image format (image/bmp).]" },
      { type: "text", text: "Review @scan.tiff" },
    ]);
    assert.deepEqual(await buildUserMessageContent({ text: "@scan.tiff", workspaces: [dir] }), [
      { type: "text", text: "[Image omitted: scan.tiff — unsupported image format (image/tiff).]" },
      { type: "text", text: "@scan.tiff" },
    ]);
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
      attachments: [
        { kind: "inline", name: "shot.png", mimeType: "image/png", data: pngBase64 },
        { kind: "inline", name: "note.txt", mimeType: "text/plain", data: noteBase64 },
        { kind: "workspace", workspace: 0, path: "src/a.ts" },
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
      const scoped = await client.listProjectFiles(project.id, { workspace: 1 });
      assert.deepEqual(
        scoped.files.map((file) => [file.workspace, file.path]),
        [[1, "guide.md"]],
      );

      const largeImage = Buffer.alloc(2_200_000, 0x41);
      pngHeader.copy(largeImage);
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
    assert.equal(repoSnap.workspace, 0);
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

    const scoped = await index.listTree([ws, docs], { workspace: 1 });
    assert.equal(scoped.workspaces.length, 1);
    assert.deepEqual(scoped.workspaces[0]?.paths, ["guide.md"]);

    await assert.rejects(
      () => index.listTree([ws, docs], { workspace: 2 }),
      (err: unknown) => err instanceof EngineError && err.code === "workspace_not_found",
    );

    await writeFile(join(ws, "src", "added.ts"), "export const y = 2;\n", "utf8");
    const refreshed = await index.listTree([ws, docs], { workspace: 0, refresh: true });
    assert.ok(refreshed.workspaces[0]?.paths.includes("src/added.ts"));
  });
});

const imageHeaders = [
  ["image/png", "89504e470d0a1a0a0000000d494844520000002000000010080600000000000000"],
  ["image/jpeg", "ffd8ffe000044a46ffc2000b080010002001011100"],
  ["image/gif", "47494638376120001000000000"],
  ["image/gif", "47494638396120001000000000"],
  ["image/webp", "524946461600000057454250565038580a000000000000001f00000f0000"],
  ["image/webp", "5249464612000000574542505650384c050000002f1fc00300"],
  ["image/webp", "524946461600000057454250565038200a0000000000009d012a20001000"],
] as const;

test("reads PNG, JPEG, GIF and all WebP header layouts; rejects truncation", () => {
  for (const [mime, hex] of imageHeaders) {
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

test("Router file resolution uses the reply's workspace even before the first visit", async () => {
  await withTestEngine(
    async ({ client, dir }) => {
      const roots = [join(dir, "research"), join(dir, "docs")];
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
      const { entries } = await client.listRouterEntries(project.id);
      const reply = entries.findLast((entry) =>
        entry.model?.some((message) => message.role === "assistant"),
      );
      assert.ok(reply);
      const ref = { path: "paper.md", routerEntryId: reply.id };
      await client.updateProject(project.id, { workspaces: roots.toReversed() });
      assert.equal((await fileOf(client.resolveProjectFile(project.id, ref))).workspace, 1);
      assert.equal(
        (await fileOf(client.resolveProjectFile(project.id, { ...ref, workspace: "0" }))).workspace,
        1,
      );
      assert.equal(
        (await fileOf(client.resolveProjectFile(project.id, { path: ref.path }))).workspace,
        0,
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
        [0, "out/paper.md", "out/paper.md"],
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
        [1, "out/paper.md", "first/out/paper.md"],
      );
      const labelled = await fileOf(
        client.resolveProjectFile(project.id, { path: "first/out/paper.md" }),
      );
      assert.equal(labelled.workspace, 1);
      const primary = await fileOf(client.resolveProjectFile(project.id, { path: "paper.md" }));
      assert.deepEqual([primary.workspace, primary.path], [0, "paper.md"]);
      assert.deepEqual(await client.resolveProjectFile(project.id, { path: "first/out" }), {
        directory: { workspace: 1, path: "out" },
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
        `${server.url}${API_PREFIX}/projects/${encodeURIComponent(project.id)}/files/raw?workspace=0&relPath=${encodeURIComponent(relPath)}`;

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
