import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { locateWorkspacePath, WorkspacePathError } from "../src/workspace-paths.ts";

async function setup(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), "eevee-paths-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dir = await realpath(temp);
  const app = { key: "ws-1", path: join(dir, "app"), binding: 1 } as const;
  const docs = { key: "ws-2", path: join(app.path, "docs"), binding: 1 } as const;
  await mkdir(docs.path, { recursive: true });
  return { dir, app, docs };
}

test("nested logical identities stay distinct and exact keys skip other roots", async (t) => {
  const { app, docs, dir } = await setup(t);
  const path = "文 件#%.md";
  await writeFile(join(docs.path, path), "B");
  const request = { workspace: docs.key, path };
  for (const roots of [
    [app, docs],
    [docs, app],
  ]) {
    const hit = await locateWorkspacePath(roots, request);
    assert.deepEqual(hit.target, request);
    assert.equal(hit.nativePath, join(docs.path, path));
    await assert.rejects(
      locateWorkspacePath(roots, { path: `docs/${path}` }),
      (e: unknown) =>
        e instanceof WorkspacePathError &&
        e.code === "ambiguous_workspace" &&
        e.candidates.length === 2 &&
        e.message.includes("?workspace=ws-2"),
    );
  }
  const broken = { ...app, path: join(dir, "gone") };
  assert.equal((await locateWorkspacePath([broken, docs], request)).binding, 1);
  await assert.rejects(locateWorkspacePath([docs, broken], { path }), {
    code: "workspace_unreadable",
  });
  const moved = { ...docs, path: join(dir, "moved"), binding: 5 };
  await mkdir(moved.path);
  await writeFile(join(moved.path, path), "C");
  const hit = await locateWorkspacePath([moved], { path: `docs/${path}` }, { snapshot: [docs] });
  assert.equal(hit.nativePath, join(moved.path, path));
  assert.equal(hit.binding, 5);
  await assert.rejects(locateWorkspacePath([{ ...docs, key: "ws-3" }], request), {
    code: "workspace_not_found",
  });
});

test("root listing, file creation and deleted diff have distinct intents", async (t) => {
  const { docs } = await setup(t);
  const roots = [docs];
  const workspace = docs.key;
  const target = { workspace, path: "new/tree/file.ts" };
  const directory = await locateWorkspacePath(
    roots,
    { workspace, path: "" },
    { intent: "directory" },
  );
  assert.equal(directory.nativePath, docs.path);
  assert.ok(directory.stats?.isDirectory());
  await assert.rejects(locateWorkspacePath(roots, target), { code: "file_not_found" });
  await assert.rejects(locateWorkspacePath(roots, { path: target.path }, { intent: "create" }), {
    code: "workspace_not_found",
  });
  const created = await locateWorkspacePath(roots, target, { intent: "create" });
  assert.equal(created.stats, undefined);
  assert.equal(created.nativePath, join(docs.path, target.path));
  const deleted = await locateWorkspacePath(roots, target, {
    isDeleted: async (root, path) => root === docs.path && path === target.path,
  });
  assert.equal(deleted.stats, undefined);
  for (const path of ["../escape", "bad\0name", "/absolute", "C:/foo", "foo/C:bar", "a/../b"]) {
    await assert.rejects(locateWorkspacePath(roots, { workspace, path }, { intent: "create" }), {
      code: "path_outside_workspace",
    });
  }
  await writeFile(join(docs.path, "a"), "file");
  await assert.rejects(
    locateWorkspacePath(roots, { workspace, path: "a" }, { intent: "directory" }),
    { code: "not_a_directory" },
  );
  await assert.rejects(
    locateWorkspacePath(roots, { workspace, path: "a/next" }, { intent: "create" }),
    { code: "not_a_directory" },
  );
});

test("creation follows internal directory aliases but rejects escaped and dangling ancestors", async (t) => {
  const { app, docs, dir } = await setup(t);
  const link = join(app.path, "alias");
  const target = { workspace: app.key, path: "alias/sub/new.md" };
  const create = () => locateWorkspacePath([app], target, { intent: "create" });
  const alias = async (path: string) =>
    symlink(path, link, process.platform === "win32" ? "junction" : "dir");
  await alias(docs.path);
  assert.equal((await create()).nativePath, join(docs.path, "sub/new.md"));
  await rm(link);
  await alias(dir);
  await assert.rejects(create(), { code: "path_outside_workspace" });
  await assert.rejects(locateWorkspacePath([app], target, { isDeleted: async () => true }), {
    code: "path_outside_workspace",
  });
  await rm(link);
  await alias(join(dir, "missing"));
  await assert.rejects(create(), { code: "path_outside_workspace" });
});
