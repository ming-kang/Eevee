import assert from "node:assert/strict";
import fs, { mkdir, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { API_PREFIX, type Workspace } from "@eevee/protocol";
import { createDirectoryBrowser } from "../src/workspace-directory.ts";
import { apiError, roots, TEST_PROJECT_ID, withTempDir, withTestEngine } from "./helpers.ts";

function directory(root: Workspace, path: string) {
  return { workspace: root.key, binding: root.binding, path };
}

test("project directory pages are scoped to a skipped branch and never enter file search", async () => {
  await withTestEngine(
    async ({ client, dir }) => {
      const a = join(dir, "a", "repo");
      const b = join(dir, "b", "repo");
      const branch = "src/忽略 #+&";
      const folder = join(a, branch);
      await mkdir(join(folder, "nested"), { recursive: true });
      await mkdir(join(folder, ".git"));
      await mkdir(join(b, branch), { recursive: true });
      await writeFile(join(a, ".gitignore"), "src/*/\n");
      await writeFile(join(a, "src", ".gitignore"), "!kept/\n");
      await mkdir(join(a, "src", "kept"));
      await writeFile(join(b, "src", ".gitignore"), "忽略 #+&/\n");
      await writeFile(join(b, branch, "second.md"), "");
      await writeFile(join(folder, "nested", "only-here.md"), "");
      await writeFile(join(folder, "nested", ".git"), "gitdir: .");
      const files = Array.from({ length: 203 }, (_, i) => `file-${i}.txt`);
      await Promise.all(files.map((name) => writeFile(join(folder, name), "")));
      const { project } = await client.createProject({ title: "browse", workspaces: [a, b] });
      const { id } = project;
      const [first, second] = project.workspaces;
      assert.ok(first && second);
      const tree = await client.listProjectFileTree(id);
      assert.deepEqual(
        tree.workspaces.map((w) => [w.workspace, w.hidden]),
        [
          [first.key, [branch]],
          [second.key, [branch]],
          ["work", []],
        ],
      );
      const request = directory(first, branch);
      const page = await client.listProjectDirectory(id, request);
      assert.equal(page.truncated, false);
      assert.equal(page.paths.length, 200);
      const cursor = page.nextCursor;
      assert.ok(cursor);
      const next = await client.listProjectDirectory(id, { ...request, cursor });
      assert.deepEqual(
        [...page.paths, ...next.paths],
        [`${branch}/nested/`, ...files.map((name) => `${branch}/${name}`)],
      );
      assert.equal(next.nextCursor, undefined);
      assert.deepEqual(
        (await client.listProjectDirectory(id, directory(first, `${branch}/nested`))).paths,
        [`${branch}/nested/only-here.md`],
      );
      assert.deepEqual((await client.listProjectDirectory(id, directory(second, branch))).paths, [
        `${branch}/second.md`,
      ]);
      await assert.rejects(
        client.listProjectDirectory(id, { ...directory(second, branch), cursor }),
        apiError(409, "revision_conflict"),
      );
      await assert.rejects(
        client.listProjectDirectory(id, directory(first, "src/kept")),
        apiError(400, "directory_unavailable"),
      );
      assert.deepEqual(await client.listProjectFileTree(id), tree);
      assert.deepEqual((await client.listProjectFiles(id, { q: "only-here" })).files, []);
      await writeFile(join(folder, "new.md"), "");
      await assert.rejects(
        client.listProjectDirectory(id, { ...request, cursor }),
        apiError(409, "revision_conflict"),
      );
      await writeFile(join(a, ".gitignore"), "");
      await assert.rejects(
        client.listProjectDirectory(id, request),
        apiError(400, "directory_unavailable"),
      );
      await client.updateProject(id, {
        workspaces: { revision: project.workspaceRevision, roots: [{ key: first.key, path: b }] },
      });
      await assert.rejects(
        client.listProjectDirectory(id, request),
        apiError(409, "revision_conflict"),
      );
      await assert.rejects(
        client.listProjectDirectory(id, directory(second, branch)),
        apiError(404, "workspace_not_found"),
      );
    },
    { faux: false },
  );
});

test("directory enumeration rejects ambiguous paths, Git metadata and every directory link", async () => {
  await withTestEngine(
    async ({ client, dir }) => {
      const root = join(dir, "repo");
      const dist = join(root, "dist");
      await mkdir(join(dist, "safe"), { recursive: true });
      await mkdir(join(dist, ".Git"));
      await writeFile(join(dist, "file"), "");
      const links = {
        inside: join(dist, "safe"),
        outside: dir,
        loop: dist,
        metadata: join(dist, ".Git"),
      };
      for (const [name, target] of Object.entries(links))
        await symlink(target, join(dist, name), "junction");
      await symlink(dist, join(root, "alias"), "junction");
      if (process.platform !== "win32")
        await symlink(join(dist, "file"), join(dist, "linked-file"));
      const { project } = await client.createProject({ title: "paths", workspaces: [root] });
      const [workspace] = project.workspaces;
      assert.ok(workspace);
      const read = (path: string) =>
        client.listProjectDirectory(project.id, directory(workspace, path));
      assert.deepEqual(await read("dist"), {
        paths: ["dist/safe/", "dist/file"],
        truncated: false,
      });
      assert.deepEqual(await read("dist/safe"), { paths: [], truncated: false });
      for (const path of [
        "",
        "/dist",
        "C:dist",
        "C:/dist",
        "\\\\host\\share",
        "dist/C:dir",
        "dist/./safe",
        "dist/../dist",
        "dist//safe",
        "dist/",
        "dist\\safe",
        "dist/\0",
        "dist/.Git",
        ".git/dist",
        "dist/file",
        "alias/safe",
        "dist/loop/safe",
        ...Object.keys(links).map((name) => `dist/${name}`),
      ]) {
        await assert.rejects(read(path), apiError(400), path);
      }
      await assert.rejects(read("dist/gone"), apiError(404, "file_not_found"));
    },
    { faux: false },
  );
});

test("directory HTTP queries require an unambiguous key and binding and forward cancellation", async () => {
  await withTestEngine(
    async ({ client, dir, url }) => {
      const root = join(dir, "repo");
      await mkdir(join(root, "out"), { recursive: true });
      const { project } = await client.createProject({ title: "queries", workspaces: [root] });
      const [workspace] = project.workspaces;
      assert.ok(workspace);
      const endpoint = `${url}${API_PREFIX}/projects/${project.id}/files/directory`;
      const key = `workspace=${workspace.key}`;
      const binding = `binding=${workspace.binding}`;
      for (const query of [
        key,
        binding,
        `${key}&${binding}&${binding}`,
        `${key}&${binding}&path=out`,
        `${key}&${binding}&recursive=true`,
      ]) {
        const response = await fetch(`${endpoint}?path=out&${query}`);
        assert.equal(response.status, 400);
        await response.body?.cancel();
      }
      await assert.rejects(
        client.listProjectDirectory(project.id, {
          ...directory(workspace, "out"),
          signal: AbortSignal.abort(),
        }),
        { name: "AbortError" },
      );
    },
    { faux: false },
  );
});

test("a hard scan limit stops enumeration independently of the next-page cursor", async (t) => {
  await withTempDir(async (root) => {
    await mkdir(join(root, "dist"));
    const workspaces = roots(root);
    const [workspace] = workspaces;
    assert.ok(workspace);
    const read = createDirectoryBrowser(() => ({ workspaces }));
    let scanned = 0;
    let closed = false;
    const wide = t.mock.method(fs, "opendir", async function* () {
      try {
        for (let i = 0; i < 20_000; i++) {
          scanned++;
          yield { name: `file-${i}`, isDirectory: () => false, isFile: () => i !== 0 };
        }
      } finally {
        closed = true;
      }
    });
    syncBuiltinESMExports();
    try {
      const page = await read(
        TEST_PROJECT_ID,
        directory(workspace, "dist"),
        new AbortController().signal,
      );
      assert.equal(scanned, 10_001);
      assert.equal(closed, true);
      assert.equal(page.truncated, true);
      assert.ok(page.nextCursor);
      assert.equal(page.paths[0], "dist/file-1");
    } finally {
      wide.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test("directory reads recheck bindings on completion, support cancellation and propagate access failures", async (t) => {
  await withTempDir(async (root) => {
    await mkdir(join(root, "build"));
    const workspaces = roots(root);
    const [workspace] = workspaces;
    assert.ok(workspace);
    const query = directory(workspace, "build");
    const read = createDirectoryBrowser(() => ({ workspaces }));
    const signal = new AbortController().signal;
    const pending = read(TEST_PROJECT_ID, query, signal);
    workspaces[0] = { ...workspace, binding: 2 };
    await assert.rejects(pending, { code: "revision_conflict" });
    workspaces[0] = workspace;
    const controller = new AbortController();
    const aborted = read(TEST_PROJECT_ID, query, controller.signal);
    controller.abort();
    await assert.rejects(aborted, { name: "AbortError" });
    const denied = t.mock.method(fs, "opendir", async () => {
      throw Object.assign(new Error("Denied"), { code: "EACCES" });
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(read(TEST_PROJECT_ID, query, signal), { code: "workspace_unreadable" });
    } finally {
      denied.mock.restore();
      syncBuiltinESMExports();
    }
  });
});
