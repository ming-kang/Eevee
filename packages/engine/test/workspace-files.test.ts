import assert from "node:assert/strict";
import { hash } from "node:crypto";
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
  fauxToolCall,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import { fitImages } from "@earendil-works/pi-durable/images/fit";
import { type ImageProcessor, imageLimits } from "@earendil-works/pi-durable/tools";
import {
  API_PREFIX,
  formatEeveeRef,
  isProjectImage,
  type ProjectDetail,
  ProjectId,
  parseEeveeRef,
  type ResolveProjectFileResponse,
  type Workspace,
  type WorkspaceFile,
  type WorkspaceTreeSnapshot,
} from "@eevee/protocol";
import { createEeveeClient, EeveeApiError } from "@eevee/protocol/client";
import { Engine } from "../src/engine.ts";
import { EngineError } from "../src/engine-error.ts";
import { startEngineHttpServer } from "../src/http.ts";
import { buildUserMessageContent } from "../src/workspace-attachments.ts";
import {
  resolveInsideWorkspace,
  resolveWorkspaceRef,
  WorkspaceFileIndex,
} from "../src/workspace-files.ts";
import { getWorkspaceGitDiff } from "../src/workspace-git.ts";
import { writeWorkspaceFile } from "../src/workspace-preview.ts";
import {
  apiError,
  createRouterWork,
  roots as fixtureRoots,
  TEST_PROJECT_ID,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

function workspaceUpdate(
  project: ProjectDetail,
  roots: { key?: Workspace["key"]; path: string }[],
) {
  return {
    workspaces: {
      revision: project.workspaceRevision,
      roots: roots.map(({ key, path }) => (key ? { key, path } : { path })),
    },
  };
}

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
      const initial = index.listTree(TEST_PROJECT_ID, fixtureRoots(workspace));
      await listingCaptured.promise;
      await writeFile(join(nested, "new.txt"), "");
      const first = index.listTree(TEST_PROJECT_ID, fixtureRoots(workspace), { refresh: true });
      firstRefresh = first;
      const refreshes = await Promise.all([
        first,
        index.listTree(TEST_PROJECT_ID, fixtureRoots(workspace), { refresh: true }),
      ]);
      firstRefresh = undefined;
      assert.deepEqual(refreshes[0], refreshes[1]);
      assert.deepEqual(refreshes[0].workspaces[0]?.paths, ["nested/new.txt", "nested/old.txt"]);
      release.resolve();
      assert.deepEqual((await initial).workspaces[0]?.paths, ["nested/old.txt"]);
      assert.deepEqual(
        (await index.listTree(TEST_PROJECT_ID, fixtureRoots(workspace))).workspaces[0]?.paths,
        ["nested/new.txt", "nested/old.txt"],
      );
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
    const tree = (await index.listTree(TEST_PROJECT_ID, fixtureRoots(workspace))).workspaces[0];
    assert.ok((tree?.total ?? 0) > 40);
    assert.ok((tree?.total ?? 0) <= 100);
    assert.equal(tree?.paths.length, 40);
    assert.equal(tree?.truncated, true);
  });
});

test("tree snapshots retain skipped directories beyond the old menu limit", async () => {
  await withTempDir(async (workspace) => {
    const names = Array.from({ length: 55 }, (_, i) => `skip-${100 + i}`);
    await writeFile(join(workspace, ".gitignore"), "skip-*/\n");
    await Promise.all(names.map((name) => mkdir(join(workspace, name))));
    const { workspaces } = await new WorkspaceFileIndex().listTree(
      TEST_PROJECT_ID,
      fixtureRoots(workspace),
    );
    assert.deepEqual(workspaces[0]?.hidden, names);
    assert.equal(workspaces[0]?.truncated, false);
  });
});

test("the skipped-directory budget is reported separately from indexed path truncation", async (t) => {
  await withTempDir(async (workspace) => {
    await writeFile(join(workspace, ".gitignore"), "skip-*/\n");
    const open = fs.opendir;
    const wide = t.mock.method(fs, "opendir", async () => {
      const dir = await open(workspace);
      const read = dir.read.bind(dir);
      let index = 0;
      t.mock.method(dir, "read", async () =>
        index < 4100 ? { name: `skip-${index++}`, isDirectory: (): boolean => true } : read(),
      );
      return dir;
    });
    syncBuiltinESMExports();
    try {
      const { workspaces } = await new WorkspaceFileIndex().listTree(
        TEST_PROJECT_ID,
        fixtureRoots(workspace),
      );
      assert.equal(workspaces[0]?.hidden.length, 4096);
      assert.equal(workspaces[0]?.hiddenTruncated, true);
      assert.equal(workspaces[0]?.truncated, false);
      assert.deepEqual(workspaces[0]?.paths, [".gitignore"]);
    } finally {
      wide.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test("tree snapshots mark paths omitted by the depth limit", async () => {
  await withTempDir(async (workspace) => {
    const deep = join(workspace, ...Array.from({ length: 13 }, () => "dir"));
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, "hidden.txt"), "");
    const { workspaces } = await new WorkspaceFileIndex().listTree(
      TEST_PROJECT_ID,
      fixtureRoots(workspace),
    );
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
      await index.listTree(TEST_PROJECT_ID, fixtureRoots(workspace));
      assert.deepEqual(joined, []);
      const [hit] = await index.search(TEST_PROJECT_ID, fixtureRoots(workspace), "two", 1);
      assert.equal(hit?.size, 3);
      await index.search(TEST_PROJECT_ID, fixtureRoots(workspace), "two", 1);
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
    await index.listTree(TEST_PROJECT_ID, fixtureRoots(workspace));
    await unlink(alias);
    await unlink(folder);
    const hits = await index.search(TEST_PROJECT_ID, fixtureRoots(workspace), "links/");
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
      const { workspaces } = await new WorkspaceFileIndex().listTree(
        TEST_PROJECT_ID,
        fixtureRoots(workspace),
      );
      assert.equal(workspaces[0]?.total, 41);
      assert.ok(peak <= 2, `resolved ${peak} links at once with two directory workers`);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test("an index never serves another project's cached tree at the same path", async () => {
  await withTempDir(async (path) => {
    const index = new WorkspaceFileIndex();
    const first = fixtureRoots(path);
    const second = fixtureRoots(path);
    const nested = join(path, "nested");
    await mkdir(nested);
    await writeFile(join(nested, "old.txt"), "");
    await index.listTree(TEST_PROJECT_ID, first);
    await unlink(join(nested, "old.txt"));
    await writeFile(join(nested, "new.txt"), "");
    const [tree] = (await index.listTree(ProjectId.parse("p-0000000002"), second)).workspaces;
    assert.equal(tree?.workspace, "ws-1");
    assert.deepEqual(tree?.paths, ["nested/new.txt"]);
    assert.deepEqual(
      (await index.search(ProjectId.parse("p-0000000002"), second)).map((file) => [
        file.workspace,
        file.path,
      ]),
      [["ws-1", "nested/new.txt"]],
    );
  });
});

test("invalidating a nested mount refreshes both logical trees but not a sibling", async () => {
  await withTempDir(async (dir) => {
    const app = join(dir, "app");
    const docs = join(app, "docs");
    const sibling = join(dir, "application");
    await mkdir(join(docs, "src"), { recursive: true });
    await mkdir(sibling);
    const roots = fixtureRoots(app, docs, sibling);
    const index = new WorkspaceFileIndex();
    await index.listTree(TEST_PROJECT_ID, roots);
    await writeFile(join(docs, "src", "new.md"), "new");
    index.invalidatePath(docs);
    assert.equal(index.size, 1);
    assert.deepEqual(
      (await index.search(TEST_PROJECT_ID, roots))
        .map((file) => [file.workspace, file.path])
        .sort(),
      [
        ["ws-1", "docs/src/new.md"],
        ["ws-2", "src/new.md"],
      ],
    );
    await writeFile(join(docs, "src", "new.md"), "longer");
    index.invalidatePath(app);
    assert.deepEqual(
      (await index.search(TEST_PROJECT_ID, roots)).map((file) => file.size),
      [6, 6],
    );
  });
});

test("Pi writes through native aliases and workspace links refresh both warm trees", async () => {
  let nextPath: string | undefined;
  await withTestEngine(
    async ({ client, dir }) => {
      const app = join(dir, "app");
      const docs = join(app, "docs");
      const src = join(docs, "src");
      const alias = join(dir, "other");
      await mkdir(src, { recursive: true });
      await symlink(src, alias, process.platform === "win32" ? "junction" : "dir");
      const { project } = await client.createProject({
        title: "Nested writes",
        workspaces: [app, docs],
      });
      const root = project.workspaces[1];
      assert.ok(root);
      const tree = () => client.listProjectFileTree(project.id);
      await tree();
      for (const [name, path] of [
        ["native.md", join(alias, "native.md")],
        ["uri.md", `eevee:${root.key}/src/uri.md`],
      ] as const) {
        nextPath = path;
        await client.sendRouterMessage(project.id, { text: `Create ${name}` });
        await waitFor(
          async () =>
            !nextPath && (await client.getProjectState(project.id)).router.activity === "idle",
          "Router write",
        );
        assert.equal(await readFile(join(src, name), "utf8"), "created");
        const { workspaces } = await tree();
        assert.ok(workspaces[0]?.paths.includes(`docs/src/${name}`));
        assert.ok(workspaces[1]?.paths.includes(`src/${name}`));
      }
    },
    {
      userHomeDir: null,
      responseFactory: () => {
        if (!nextPath) return fauxAssistantMessage("Done");
        const path = nextPath;
        nextPath = undefined;
        return fauxAssistantMessage([fauxToolCall("write", { path, content: "created" })], {
          stopReason: "toolUse",
        });
      },
    },
  );
});

test("file search, tree and Git diff never choose between repeated workspace selectors", async () => {
  await withTestEngine(
    async ({ client, dir, url }) => {
      const { project } = await client.createProject({ title: "Selectors", workspaces: [dir] });
      const root = project.workspaces[0];
      assert.ok(root);
      const files = `${url}${API_PREFIX}/projects/${project.id}/files`;
      for (const suffix of ["", "/tree", "/git-diff"]) {
        const query = new URLSearchParams();
        query.set("workspace", root.key);
        if (suffix === "/git-diff") query.set("relPath", "x.md");
        query.append("workspace", "ws-2");
        assert.equal((await fetch(`${files}${suffix}?${query}`)).status, 400, suffix);
        query.set("workspace", "");
        assert.equal((await fetch(`${files}${suffix}?${query}`)).status, 400, suffix);
      }
    },
    { faux: false },
  );
});

test("a save refreshes the size through both nested roots and rejects repeated selectors", async () => {
  await withTestEngine(
    async ({ client, dir, url }) => {
      const app = join(dir, "app");
      const docs = join(app, "docs");
      await mkdir(join(docs, "src"), { recursive: true });
      const path = "src/test.txt";
      const file = join(docs, path);
      await writeFile(file, "abc");
      const { project } = await client.createProject({ title: "Nested", workspaces: [app, docs] });
      const root = project.workspaces[1];
      assert.ok(root);
      const sizes = async () =>
        (await client.listProjectFiles(project.id)).files.map((item) => item.size);
      assert.deepEqual(await sizes(), [3, 3]);
      const args = {
        workspace: root.key,
        relPath: path,
        binding: String(root.binding),
        expectedMtime: String((await stat(file)).mtimeMs),
        expectedSha256: hash("sha256", "abc"),
      };
      for (const selector of ["workspace", "relPath"] as const) {
        const query = new URLSearchParams(args);
        query.append(selector, args[selector]);
        for (const method of ["GET", "PUT"]) {
          const response = await fetch(
            `${url}${API_PREFIX}/projects/${project.id}/files/raw?${query}`,
            { method, ...(method === "PUT" ? { body: "wrong" } : {}) },
          );
          assert.equal(response.status, 400);
        }
      }
      await client.writeWorkspaceFile(project.id, { workspace: root.key, path }, "longer", {
        binding: root.binding,
        expectedMtime: Number(args.expectedMtime),
        expectedSha256: args.expectedSha256,
      });
      assert.deepEqual(await sizes(), [6, 6]);
    },
    { faux: false },
  );
});

test("an unbound key never resolves to a directory with that name", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "ws-999");
    await mkdir(path);
    await writeFile(join(path, "note.md"), "other");
    await assert.rejects(
      resolveWorkspaceRef(fixtureRoots(path), { workspace: "ws-999", path: "note.md" }),
      { code: "workspace_not_found" },
    );
  });
});

test("saving rejects different bytes with identical size and mtime, even after comparison", async () => {
  await withTempDir(async (workspace) => {
    const path = join(workspace, "draft.txt");
    const query = new URLSearchParams({
      workspace: "ws-1",
      binding: "1",
      relPath: "draft.txt",
      expectedMtime: "100000",
    });
    const save = () =>
      writeWorkspaceFile(() => fixtureRoots(workspace), query, Buffer.from("mine"));
    for (const [seen, external] of [
      ["aaaa", "bbbb"],
      ["bbbb", "cccc"],
    ] as const) {
      query.set("expectedSha256", hash("sha256", seen));
      await writeFile(path, external);
      await utimes(path, 100, 100);
      await assert.rejects(save(), { code: "file_conflict" });
      assert.equal(await readFile(path, "utf8"), external);
    }
    query.delete("expectedSha256");
    await assert.rejects(save(), { code: "invalid_request" });
    query.set("expectedSha256", hash("sha256", "cccc"));
    query.delete("expectedMtime");
    await assert.rejects(save(), { code: "invalid_request" });
    query.set("expectedMtime", "100000");
    await save();
    assert.equal(await readFile(path, "utf8"), "mine");
  });
});

test("a forced save cannot overwrite a relocated workspace", async () => {
  await withTempDir(async (workspace) => {
    const path = join(workspace, "note.md");
    await writeFile(path, "before");
    const query = new URLSearchParams({ workspace: "ws-1", relPath: "note.md", binding: "1" });
    const changed = fixtureRoots(workspace).map((root) => ({ ...root, binding: 2 }));
    query.set("expectedMtime", String((await stat(path)).mtimeMs));
    query.set("expectedSha256", hash("sha256", "before"));
    await assert.rejects(
      writeWorkspaceFile(() => changed, query, Buffer.from("after")),
      { code: "revision_conflict" },
    );
    for (const values of [[], ["2", "1"], ["0"], ["1.5"], ["2e0"]]) {
      query.delete("binding");
      for (const value of values) query.append("binding", value);
      await assert.rejects(
        writeWorkspaceFile(() => changed, query, Buffer.from("after")),
        { code: "invalid_request" },
      );
    }
    assert.equal(await readFile(path, "utf8"), "before");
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
      workspace: "ws-1",
      binding: "1",
      relPath: "draft.txt",
      expectedMtime: String(before.mtimeMs),
      expectedSha256: hash("sha256", "before"),
    });
    const candidates = ["left", "right"];
    const results = await Promise.allSettled(
      candidates.map((text) =>
        writeWorkspaceFile(() => fixtureRoots(workspace), query, Buffer.from(text)),
      ),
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
    const single = await index.search(TEST_PROJECT_ID, fixtureRoots(ws1), "router", 10);
    assert.deepEqual(
      single.map((f) => f.path),
      ["src/router.ts", "src/my-router-helper.ts"],
    );
    assert.equal(single[0]?.label, "src/router.ts");

    const multi = await index.search(TEST_PROJECT_ID, fixtureRoots(ws1, ws2), "", 10);
    const labels = multi.map((f) => f.label);
    assert.ok(labels.includes("app/src/router.ts"));
    assert.ok(labels.includes("lib/src/utils.ts"));
    assert.ok(!labels.some((label) => label.includes("secret") || label.includes("ignored-dir")));

    const fuzzy = await index.search(TEST_PROJECT_ID, fixtureRoots(ws1), "mrh", 10);
    assert.equal(fuzzy[0]?.path, "src/my-router-helper.ts");

    const top = await index.search(TEST_PROJECT_ID, fixtureRoots(ws1), "router", 1);
    assert.deepEqual(top, single.slice(0, 1));

    const multiToken = await index.search(TEST_PROJECT_ID, fixtureRoots(ws1, ws2), "lib ut", 10);
    assert.equal(multiToken[0]?.label, "lib/src/utils.ts");
  });
});

test("Git missing paths still reject dangling or escaped directory links", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, "root");
    await mkdir(root);
    const roots = fixtureRoots(root);
    const diff = () => getWorkspaceGitDiff(roots, "ws-1", "alias/gone.md");
    assert.equal((await diff()).relPath, "alias/gone.md");
    const link = join(root, "alias");
    for (const target of [dir, join(dir, "gone")]) {
      await symlink(target, link, process.platform === "win32" ? "junction" : "dir");
      await assert.rejects(diff(), { code: "path_outside_workspace" });
      await rm(link);
    }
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
  const { files } = await buildUserMessageContent({ text, workspaces: fixtureRoots(ws) });
  return files.map((file) => file.kind === "workspace" && file.path);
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

test("file mentions parse paths, quote spaces, ignore emails and include every unique file", async () => {
  await withTempDir(async (ws) => {
    await mkdir(join(ws, "src"));
    for (const name of ["src/index.ts", "src/my doc.md", "example.com", "a", "b", "c"])
      await writeFile(join(ws, name), name);
    const text = 'Check @src/index.ts, @"src/my doc.md" or mail dev@example.com, @a @a @b @c';
    assert.deepEqual(await mentionedPaths(ws, text), [
      "src/index.ts",
      "src/my doc.md",
      "a",
      "b",
      "c",
    ]);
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
    await writeFile(join(dir, "bad.png"), pngHeader);
    await writeFile(join(dir, "scan.tiff"), "scan");
    const { content, files } = await buildUserMessageContent({
      text: "Review @scan.tiff",
      workspaces: fixtureRoots(dir),
      imageProcessor: { prepare: async () => undefined },
      attachments: [{ kind: "workspace", workspace: "ws-1", path: "bad.png" }],
    });
    assert.equal(files.length, 2);
    assert.match(JSON.stringify(content), /image\/png.*cannot be prepared/);
    assert.match(JSON.stringify(content), /scan.tiff.*preview/i);
  });
});

test("buildUserMessageContent keeps typed text separate from bounded workspace previews", async () => {
  await withTempDir(async (ws) => {
    await mkdir(join(ws, "src"));
    await writeFile(join(ws, "src", "a.ts"), "export const a = 1;\n");
    const text = '<file name="example">literal</file>';
    assert.deepEqual(await buildUserMessageContent({ text, workspaces: fixtureRoots(ws) }), {
      content: text,
      files: [],
    });
    const workspace = "ws-1";
    await writeFile(join(ws, "big.txt"), Buffer.alloc(5 * 1024 * 1024, 0x61));
    const { content, files } = await buildUserMessageContent({
      text: "Look at @src/a.ts",
      workspaces: fixtureRoots(ws),
      attachments: [
        { kind: "workspace", workspace, path: "src/a.ts" },
        { kind: "workspace", workspace, path: "big.txt" },
      ],
    });
    assert.equal(files.length, 2);
    assert.equal(files[1]?.size, 5 * 1024 * 1024);
    const model = JSON.stringify(content);
    assert.match(model, /export const a = 1/);
    assert.match(model, /truncated/);
    assert.ok(model.length < 100_000);
    await assert.rejects(
      buildUserMessageContent({
        text: "",
        workspaces: fixtureRoots(ws),
        attachments: [{ kind: "workspace", workspace, path: "src" }],
      }),
      (err: unknown) => err instanceof EngineError && err.code === "not_a_file",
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
      const docsRoot = project.workspaces[1];
      assert.ok(docsRoot);
      const scoped = await client.listProjectFiles(project.id, { workspace: docsRoot.key });
      assert.deepEqual(
        scoped.files.map((file) => [file.workspace, file.path]),
        [[docsRoot.key, "guide.md"]],
      );

      const largeImage = noisyPng(900);
      assert.ok(largeImage.length > 2 * 1024 * 1024);
      const largeImageBase64 = largeImage.toString("base64");
      const asset = await client.uploadAsset(
        project.id,
        {
          requestId: "screenshot",
          name: "screen.png",
          size: largeImage.length,
          mimeType: "image/png",
        },
        new Blob([Uint8Array.from(largeImage)]),
      );
      const sent = await client.sendRouterMessage(project.id, {
        text: "Review @src/app.ts",
        attachments: [asset],
      });
      assert.ok(sent.ok && sent.requestId && sent.submissionId);

      await waitFor(() => seenUserMessages.length > 0, "faux provider to receive the user message");
      assert.equal(seenUserMessages.length, 1);
      const userMsg = seenUserMessages[0];
      assert.equal(userMsg?.role, "user");
      assert.ok(Array.isArray(userMsg.content));
      const preview = userMsg.content.find((part) => part.type === "image");
      assert.equal(preview?.data, largeImageBase64);
      const modelText = userMsg.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      assert.ok(modelText.includes(`eevee:${asset.assetId}`));
      assert.match(modelText, /export const ok = true/);
      assert.ok(modelText.endsWith("Review @src/app.ts"));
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
      () => index.search(TEST_PROJECT_ID, fixtureRoots(missingRoot)),
      (err: unknown) =>
        err instanceof EngineError && err.status === 422 && err.code === "workspace_unreadable",
    );
    await assert.rejects(
      () => index.search(TEST_PROJECT_ID, fixtureRoots(fileAsRoot)),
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
            () => index.search(TEST_PROJECT_ID, fixtureRoots(lockedRoot)),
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
      assert.equal(engineA.workspaceIndex.size, 2);
      assert.equal(engineB.workspaceIndex.size, 0);

      await engineA.close();
      assert.equal(engineA.workspaceIndex.size, 0);

      const filesB = await engineB.projects.listFiles(projB.id, {});
      assert.equal(filesB.files.length, 1);
      assert.equal(engineB.workspaceIndex.size, 2);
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
    const tree = await index.listTree(TEST_PROJECT_ID, fixtureRoots(ws, docs));
    assert.equal(tree.workspaces.length, 2);
    const repoSnap = tree.workspaces[0];
    assert.ok(repoSnap);
    assert.equal(repoSnap.workspace, "ws-1");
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

    const scoped = await index.listTree(TEST_PROJECT_ID, fixtureRoots(ws, docs), {
      workspace: "ws-2",
    });
    assert.equal(scoped.workspaces.length, 1);
    assert.deepEqual(scoped.workspaces[0]?.paths, ["guide.md"]);

    await assert.rejects(
      () => index.listTree(TEST_PROJECT_ID, fixtureRoots(ws, docs), { workspace: "ws-999" }),
      (err: unknown) => err instanceof EngineError && err.code === "workspace_not_found",
    );

    await writeFile(join(ws, "src", "added.ts"), "export const y = 2;\n", "utf8");
    const refreshed = await index.listTree(TEST_PROJECT_ID, fixtureRoots(ws, docs), {
      workspace: "ws-1",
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
  const parts = await fitImages(
    [
      { type: "image", mimeType: "image/bmp", data: "Qk1CTVA=" },
      { type: "text", text: "Inspect" },
    ],
    imageLimits(model),
    processor,
  );
  assert.equal(seenMime, "image/bmp");
  assert.deepEqual(seenLimits, { maxWidth: 640, maxHeight: 480, maxBytes: 900_000 });
  assert.deepEqual(parts, {
    kind: "fitted",
    content: [
      { type: "image", data: png.toString("base64"), mimeType: "image/png" },
      { type: "text", text: "Inspect" },
    ],
    notes: [
      "Converted from image/bmp to image/png.",
      "Resized from 1200x600 to 640x320. Multiply coordinates by 1.88 to map them to the original.",
    ],
  });
});

test("fitImages keeps compliant images unchanged and omits processor failures with reasons", async () => {
  const parts = [{ type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" }];
  const limits = imageLimits(undefined);
  assert.deepEqual(await fitImages(parts, limits, identityImages), { kind: "unchanged" });
  const omitted = await fitImages(parts, limits, {
    prepare: async () => {
      throw new Error("decoder rejected pixel stream");
    },
  });
  assert.deepEqual(omitted, {
    kind: "fitted",
    content: [],
    notes: [
      "An image (image/png) cannot be prepared for the model and was left out: decoder rejected pixel stream.",
    ],
  });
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

test("explicit file references use only their key while @ mentions still search roots", async () => {
  await withTempDir(async (dir) => {
    const a = join(dir, "a");
    const b = join(dir, "b");
    await mkdir(join(a, "b"), { recursive: true });
    await mkdir(b);
    await writeFile(join(a, "b", "notes.txt"), "nested");
    await writeFile(join(a, "notes.txt"), "top a");
    await writeFile(join(b, "notes.txt"), "own");
    await writeFile(join(b, "only-b.txt"), "only b");
    const roots = fixtureRoots(a, b);
    for (const current of [roots, roots.toReversed()]) {
      const { files } = await buildUserMessageContent({
        workspaces: current,
        text: "@notes.txt @b/notes.txt",
      });
      assert.deepEqual(files, []);
      const exact = await fileOf(
        resolveWorkspaceRef(current, { workspace: "ws-1", path: "b/notes.txt" }),
      );
      assert.deepEqual([exact.workspace, exact.path], ["ws-1", "b/notes.txt"]);
      const keyed = await fileOf(
        resolveWorkspaceRef(current, { workspace: "ws-2", path: "notes.txt" }),
      );
      assert.equal(keyed.workspace, "ws-2");
      await assert.rejects(
        resolveWorkspaceRef(current, { workspace: "ws-2", path: "b/notes.txt" }),
        { code: "file_not_found" },
      );
      await assert.rejects(
        resolveWorkspaceRef(current, { workspace: "ws-99", path: "notes.txt" }),
        { code: "workspace_not_found" },
      );
    }
    const { files } = await buildUserMessageContent({
      workspaces: roots,
      text: "@only-b.txt",
    });
    assert.equal(files.length, 1);
    assert.deepEqual(
      files.map((file) => file.kind === "workspace" && [file.workspace, file.path]),
      [["ws-2", "only-b.txt"]],
    );
    await assert.rejects(
      resolveWorkspaceRef(roots, { workspace: "ws-1", path: "../b/notes.txt" }),
      { code: "path_outside_workspace" },
    );
    await assert.rejects(
      resolveWorkspaceRef(roots, { workspace: "ws-1", path: join(b, "notes.txt") }),
      { code: "path_outside_workspace" },
    );
    const deleted = async (root: string, path: string) => root === a && path === "gone.txt";
    const diff = await fileOf(
      resolveWorkspaceRef(roots, { workspace: "ws-1", path: "gone.txt" }, deleted),
    );
    assert.deepEqual([diff.workspace, diff.size], ["ws-1", 0]);
  });
});

test("explicit file and image links carry root keys with views and legacy file URLs are invalid", () => {
  assert.equal(
    formatEeveeRef({ kind: "file", workspace: "work", path: "dir/a b.png" }),
    "eevee:work/dir/a%20b.png",
  );
  const viewed = formatEeveeRef({
    kind: "file",
    workspace: "ws-2",
    path: "path",
    diff: true,
    start: 18,
    end: 24,
  });
  assert.equal(viewed, "eevee:ws-2/path?diff#L18-L24");
  assert.deepEqual(parseEeveeRef(viewed), {
    kind: "file",
    workspace: "ws-2",
    path: "path",
    diff: true,
    start: 18,
    end: 24,
  });
  assert.deepEqual(parseEeveeRef("eevee:work/report.png#L2"), {
    kind: "file",
    workspace: "work",
    path: "report.png",
    start: 2,
  });
  for (const legacy of [
    "eevee:file/report.png",
    "eevee:file/report.png?workspace=ws-2",
    "eevee:work/report.png?workspace=work",
    "eevee:ws-2/report.png?workspace=ws-1",
  ]) {
    assert.equal(parseEeveeRef(legacy), undefined, legacy);
    assert.equal(isProjectImage(legacy), false, legacy);
  }
  assert.equal(isProjectImage("eevee:work/report.png"), true);
  assert.equal(isProjectImage("eevee:ws-2/report.png?diff#L18-L24"), true);
});

test("origin links resolve in author's work and explicit keys never guess or redirect", async () => {
  await withTestEngine(
    async ({ client, engine, dir, url }) => {
      const researchPath = join(dir, "research");
      const docsPath = join(dir, "docs");
      await mkdir(researchPath);
      await mkdir(docsPath);
      await writeFile(join(researchPath, "paper.md"), "research paper");
      await writeFile(join(docsPath, "paper.md"), "docs paper");
      await writeFile(join(researchPath, "only-research.md"), "unique only");
      await writeFile(join(dir, "outside.md"), "outside");
      let { project } = await client.createProject({
        title: "Paper",
        workspaces: [researchPath, docsPath],
      });
      const { id, workDir } = project;
      await writeFile(join(workDir, "paper.md"), "work paper");
      await writeFile(join(workDir, "unprinted.md"), "work unprinted");
      const researchKey = project.workspaces[0]?.key;
      const docsKey = project.workspaces[1]?.key;
      assert.ok(researchKey && docsKey);
      const docsRoot = project.workspaces[1];
      assert.ok(docsRoot);

      const rawText = async (workspace: string, path: string) => {
        const response = await fetch(
          `${url}${API_PREFIX}/projects/${id}/files/raw?workspace=${encodeURIComponent(workspace)}&relPath=${encodeURIComponent(path)}`,
        );
        assert.equal(response.status, 200);
        return response.text();
      };
      assert.equal(await rawText("work", "paper.md"), "work paper");
      assert.equal(await rawText(researchKey, "paper.md"), "research paper");
      assert.equal(await rawText(docsKey, "paper.md"), "docs paper");

      await client.sendRouterMessage(id, { text: "Show me the draft" });
      await waitFor(
        async () => (await client.getProjectState(id)).router.activity === "idle",
        "Router idle",
      );
      const { entries } = await client.listAgentEntries(id, { kind: "router" });
      const reply = entries.findLast((entry) =>
        entry.model?.some((message) => message.role === "assistant"),
      );
      const userEntry = entries.find((entry) =>
        entry.model?.some((message) => message.role === "user"),
      );
      assert.ok(reply && userEntry);

      using work = await createRouterWork(engine, id);
      const ticket = await work.create({ content: "# Ticket\n" });
      const replyOrigin = { entryId: reply.id };
      const origins = [
        replyOrigin,
        { entryId: userEntry.id },
        { ticketId: ticket.id, revision: ticket.revision },
      ];
      for (const origin of origins) {
        const paper = await fileOf(client.resolveProjectFile(id, { path: "paper.md", origin }));
        assert.equal(paper.workspace, "work");
        assert.equal(await rawText(paper.workspace, paper.path), "work paper");
        const unprinted = await fileOf(
          client.resolveProjectFile(id, { path: "unprinted.md", origin }),
        );
        assert.deepEqual([unprinted.workspace, unprinted.path], ["work", "unprinted.md"]);
      }

      for (const path of ["paper.md", "only-research.md", join(researchPath, "paper.md")]) {
        await assert.rejects(
          client.resolveProjectFile(id, { path }),
          apiError(400, "invalid_request"),
        );
      }
      await assert.rejects(
        client.resolveProjectFile(id, { workspace: "work", path: "../outside.md" }),
        apiError(400, "path_outside_workspace"),
      );
      await assert.rejects(
        client.resolveProjectFile(id, { workspace: researchKey, path: join(dir, "outside.md") }),
        apiError(400, "path_outside_workspace"),
      );
      await assert.rejects(
        client.resolveProjectFile(id, { path: "paper.md", origin: { entryId: 999_999 } }),
        apiError(404, "file_not_found"),
      );

      await assert.rejects(
        client.resolveProjectFile(id, { workspace: "ws-999999", path: "paper.md" }),
        apiError(404, "workspace_not_found"),
      );

      ({ project } = await client.updateProject(id, workspaceUpdate(project, [docsRoot])));
      await assert.rejects(
        client.resolveProjectFile(id, {
          workspace: researchKey,
          path: "paper.md",
          origin: { entryId: reply.id },
        }),
        apiError(404, "workspace_not_found"),
      );
      ({ project } = await client.updateProject(
        id,
        workspaceUpdate(project, [docsRoot, { path: researchPath }]),
      ));
      const replacement = project.workspaces[1];
      assert.ok(replacement && replacement.key !== researchKey);
      await assert.rejects(
        client.resolveProjectFile(id, { workspace: researchKey, path: "paper.md" }),
        apiError(404, "workspace_not_found"),
      );
      const explicitNew = await fileOf(
        client.resolveProjectFile(id, { workspace: replacement.key, path: "paper.md" }),
      );
      assert.equal(explicitNew.workspace, replacement.key);
      assert.equal(await rawText(explicitNew.workspace, explicitNew.path), "research paper");
      assert.equal(
        (await fileOf(client.resolveProjectFile(id, { path: "paper.md", origin: replyOrigin })))
          .workspace,
        "work",
      );
    },
    {
      responseFactory: () => fauxAssistantMessage("[Draft](paper.md)"),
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
      let { project } = await client.createProject({ title: "Two", workspaces: [app, docs] });
      const { id } = project;
      const [appRoot, docsRoot] = project.workspaces;
      assert.ok(appRoot && docsRoot);
      const update = async (roots: Parameters<typeof workspaceUpdate>[1]) => {
        ({ project } = await client.updateProject(id, workspaceUpdate(project, roots)));
      };
      const files = `${url}${API_PREFIX}/projects/${id}/files`;
      const text = async (address: string) => {
        const response = await fetch(`${files}/${address}`);
        return response.ok ? response.text() : response.status;
      };
      const raw = (workspace: string) => text(`raw?workspace=${workspace}&relPath=page.png`);
      const serve = (workspace: string) => text(`serve/${workspace}/page.html`);
      const { key, binding } = appRoot;
      const note = join(app, "note.md");
      const write = async (content: string) =>
        client.writeWorkspaceFile(id, { workspace: key, path: "note.md" }, content, {
          binding,
          expectedMtime: (await stat(note)).mtimeMs,
          expectedSha256: hash("sha256", await readFile(note)),
        });

      const named = { [key]: "app/note.md", [docsRoot.key]: "docs/note.md" };
      const rootOf = { [key]: "app", [docsRoot.key]: "docs", work: "work" };
      const labels = (found: readonly WorkspaceFile[]) =>
        Object.fromEntries(found.map((file) => [file.workspace, file.label]));
      const rootNames = (found: readonly WorkspaceTreeSnapshot[]) =>
        Object.fromEntries(found.map((item) => [item.workspace, item.rootName]));

      for (const workspaces of [
        [appRoot, docsRoot],
        [docsRoot, appRoot],
        [appRoot, docsRoot],
      ]) {
        await update(workspaces);
        assert.deepEqual([await raw(key), await serve(key)], ["app", "app"]);
        const { workspace } = await fileOf(
          client.resolveProjectFile(id, { workspace: key, path: "page.png" }),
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
          workspaces.map((root) => root.key),
        );
        const diff = await client.getWorkspaceGitDiff(id, { workspace: key, relPath: "note.md" });
        assert.equal(diff.workspace, key);
        await write(String(workspaces.indexOf(appRoot)));
        assert.equal(await readFile(join(docs, "note.md"), "utf8"), "docs");
      }
      assert.deepEqual([await raw("0"), await serve("0")], [404, 404]);

      await update([docsRoot]);
      assert.deepEqual([await raw(key), await serve(key)], [404, 404]);
      await assert.rejects(
        write("lost"),
        (error: unknown) =>
          error instanceof EeveeApiError && error.error.code === "workspace_not_found",
      );
      assert.equal(await raw(docsRoot.key), "docs");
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
    await writeFile(join(first, "paper.md"), "first root paper");
    const engine = await Engine.open({ dataDir: join(dir, "data") });
    const server = await startEngineHttpServer(engine, { port: 0, webDistDir: false });
    try {
      const client = createEeveeClient({ baseUrl: server.url });
      const { project } = await client.createProject({ title: "Paper", workspaces: [first] });
      const oldKey = project.workspaces[0]?.key;
      assert.ok(oldKey);
      await mkdir(join(project.workDir, "out"), { recursive: true });
      await writeFile(join(project.workDir, "paper.md"), "work paper");
      await writeFile(join(project.workDir, "out", "paper.md"), "work out paper");
      const raw = async (workspace: string, path: string) => {
        const response = await fetch(
          `${server.url}${API_PREFIX}/projects/${project.id}/files/raw?workspace=${encodeURIComponent(workspace)}&relPath=${encodeURIComponent(path)}`,
        );
        assert.equal(response.status, 200);
        return response.text();
      };
      const output = await fileOf(
        client.resolveProjectFile(project.id, { workspace: oldKey, path: "out/paper.md" }),
      );
      assert.deepEqual(
        [output.workspace, output.path, output.label],
        [oldKey, "out/paper.md", "first/out/paper.md"],
      );
      for (const path of ["paper.md", "out/paper.md", "first/out/paper.md"]) {
        await assert.rejects(
          client.resolveProjectFile(project.id, { path }),
          apiError(400, "invalid_request"),
        );
      }
      await assert.rejects(
        client.resolveProjectFile(project.id, {
          workspace: oldKey,
          path: join(first, "out", "paper.md"),
        }),
        apiError(400, "path_outside_workspace"),
      );

      const { project: replaced } = await client.updateProject(
        project.id,
        workspaceUpdate(project, [{ path: second }]),
      );
      const secondKey = replaced.workspaces[0]?.key;
      assert.ok(secondKey && secondKey !== oldKey);
      await assert.rejects(
        client.resolveProjectFile(project.id, { workspace: oldKey, path: "out/paper.md" }),
        apiError(404, "workspace_not_found"),
      );
      const primary = await fileOf(
        client.resolveProjectFile(project.id, { workspace: secondKey, path: "paper.md" }),
      );
      assert.deepEqual([primary.workspace, primary.path], [secondKey, "paper.md"]);
      assert.equal(await raw(primary.workspace, primary.path), "second");

      const { project: restored } = await client.updateProject(
        project.id,
        workspaceUpdate(replaced, [...replaced.workspaces, { path: first }]),
      );
      const firstKey = restored.workspaces[1]?.key;
      assert.ok(firstKey && firstKey !== oldKey);
      await assert.rejects(
        client.resolveProjectFile(project.id, { workspace: oldKey, path: output.path }),
        apiError(404, "workspace_not_found"),
      );
      assert.deepEqual(
        await client.resolveProjectFile(project.id, { path: "", workspace: firstKey }),
        { directory: { workspace: firstKey, path: "" } },
      );
      assert.deepEqual(
        await client.resolveProjectFile(project.id, { path: "out", workspace: firstKey }),
        { directory: { workspace: firstKey, path: "out" } },
      );
      assert.equal(await raw("work", "paper.md"), "work paper");
      assert.equal(await raw(firstKey, "paper.md"), "first root paper");
      assert.deepEqual(
        await client.resolveProjectFile(project.id, { workspace: "work", path: "" }),
        { directory: { workspace: "work", path: "" } },
      );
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
        `${server.url}${API_PREFIX}/projects/${encodeURIComponent(project.id)}/files/raw?workspace=${project.workspaces[0]?.key}&relPath=${encodeURIComponent(relPath)}`;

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
    const roots = fixtureRoots(app, docs);
    const send = (workspaces: Workspace[]) =>
      buildUserMessageContent({
        text: "Read",
        workspaces,
        attachments: [{ kind: "workspace", workspace: "ws-2", path: "note.md" }],
      });
    for (const workspaces of [roots, roots.toReversed()]) {
      const sent = JSON.stringify(await send(workspaces));
      assert.match(sent, /from docs/);
      assert.doesNotMatch(sent, /from app/);
    }
    await assert.rejects(
      send(roots.slice(0, 1)),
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
      let { project } = await client.createProject({ title: "Two", workspaces: [app, docs] });
      const { id } = project;
      const [appRoot, docsRoot] = project.workspaces;
      assert.ok(appRoot && docsRoot);
      const update = async (roots: Parameters<typeof workspaceUpdate>[1]) => {
        ({ project } = await client.updateProject(id, workspaceUpdate(project, roots)));
      };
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
      const mtime = (await stat(join(docs, "note.md"))).mtimeMs;
      const target = () => {
        const root = project.workspaces[1];
        assert.ok(root);
        return `raw?workspace=${root.key}&relPath=note.md&binding=${root.binding}&expectedMtime=${mtime}&expectedSha256=${hash("sha256", "before")}`;
      };
      const remove = () => update([appRoot]);
      const kept = async () => {
        assert.equal(await readFile(join(docs, "note.md"), "utf8"), "before");
        assert.deepEqual(await readdir(docs), ["note.md"]);
      };

      assert.deepEqual(await slow("PUT", target(), ["af", "ter"], remove), {
        status: 404,
        code: "workspace_not_found",
      });
      await kept();
      await update([appRoot, { path: docs }]);
      const open = JSON.stringify({
        workspace: project.workspaces[1]?.key,
        relPath: "gone.md",
        action: "open",
      });
      const halves = [open.slice(0, 9), open.slice(9)] as const;
      assert.deepEqual(await slow("POST", "open", halves, remove), {
        status: 404,
        code: "workspace_not_found",
      });

      await update([appRoot, { path: docs }]);
      assert.deepEqual(await slow("PUT", target(), ["af", "ter"], () => client.deleteProject(id)), {
        status: 404,
        code: "project_not_found",
      });
      await kept();
    },
    { faux: false },
  );
});

test("a forced save rechecks the workspace after preparing the replacement", async (t) => {
  await withTempDir(async (workspace) => {
    const path = join(workspace, "note.md");
    await writeFile(path, "before");
    const initial = fixtureRoots(workspace);
    let workspaces = initial;
    let replacement: Workspace[] = [];
    let waiting: string[] = [];
    const original = fs.lstat;
    const patch = mock.method(fs, "lstat", async (file: Parameters<typeof original>[0]) => {
      const names = await readdir(workspace);
      if (file === path && names.length > 1) {
        waiting = names;
        workspaces = replacement;
      }
      return original(file);
    });
    syncBuiltinESMExports();
    t.after(() => {
      patch.mock.restore();
      syncBuiltinESMExports();
    });
    const query = new URLSearchParams({ workspace: "ws-1", relPath: "note.md", binding: "1" });
    query.set("expectedMtime", String((await stat(path)).mtimeMs));
    query.set("expectedSha256", hash("sha256", "before"));
    for (replacement of [
      [],
      fixtureRoots(join(workspace, "moved")),
      initial.map((root) => ({ ...root, binding: 2 })),
    ]) {
      workspaces = initial;
      waiting = [];
      await assert.rejects(
        writeWorkspaceFile(() => workspaces, query, Buffer.from("after")),
        { code: replacement.length ? "revision_conflict" : "workspace_not_found" },
      );
      assert.equal(waiting.length, 2);
      assert.equal(await readFile(path, "utf8"), "before");
      assert.deepEqual(await readdir(workspace), ["note.md"]);
    }
  });
});
