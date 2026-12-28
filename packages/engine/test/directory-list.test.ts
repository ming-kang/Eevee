import assert from "node:assert/strict";
import { mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { isApiError } from "@eevee/protocol/client";
import { listDirectories } from "../src/directory-list.ts";
import { resolvePlaces, xdgFolders } from "../src/directory-places.ts";
import { apiError, withTempDir, withTestEngine } from "./helpers.ts";

test("creating a folder tells an unusable name from a taken one and a missing parent", async () => {
  await withTempDir(async (dir) => {
    const parent = join(dir, "work");
    await mkdir(parent);
    await writeFile(join(parent, "notes"), "a file");
    await withTestEngine(
      async ({ client }) => {
        for (const name of ["a/b", "CON", "draft.", ".."]) {
          await assert.rejects(client.createDirectory({ parent, name }), (error) => {
            assert.ok(isApiError(error, "directory_name_invalid"));
            assert.deepEqual(error.error.params, { name });
            return true;
          });
        }
        await assert.rejects(
          client.createDirectory({ parent, name: "notes" }),
          apiError(409, "directory_exists"),
        );
        const missing = join(dir, "gone");
        await assert.rejects(
          client.createDirectory({ parent: missing, name: "notes" }),
          (error) => {
            assert.ok(isApiError(error, "directory_unavailable"));
            assert.deepEqual(error.error.params, { path: missing });
            assert.match(error.error.detail ?? "", /ENOENT/);
            return true;
          },
        );
        const created = await client.createDirectory({ parent, name: "drafts" });
        assert.equal(created.name, "drafts");
      },
      { dir, faux: false },
    );
  });
});

test("places honor system drive, redirected documents, and XDG paths, skipping inaccessible or duplicate entries", async () => {
  const windows = await resolvePlaces(
    "D:\\people\\sample",
    { documents: "E:\\Docs" },
    "W:",
    async (path) => !path.endsWith("Desktop"),
  );
  assert.deepEqual(
    windows.map((item) => item.path),
    ["W:\\", "D:\\people\\sample", "D:\\people\\sample\\Downloads", "E:\\Docs"],
  );
  const home = "/home/sample";
  const config =
    'XDG_DOCUMENTS_DIR="/data/docs"\nXDG_DOWNLOAD_DIR="$HOME/My Downloads"\nXDG_DESKTOP_DIR="$HOME/"';
  assert.deepEqual(
    (await resolvePlaces(home, xdgFolders(home, config), undefined, async () => true)).map(
      (item) => item.path,
    ),
    ["/", home, "/home/sample/My Downloads", "/data/docs"],
  );
});

test("inaccessible roots are skipped and Windows redirects deduplicate regardless of casing", async () => {
  const places = await resolvePlaces(
    "D:\\User",
    { downloads: "d:\\user", documents: "E:\\Docs", desktop: "e:\\DOCS" },
    "W:",
    async (path) => path !== "W:\\",
  );
  assert.deepEqual(
    places.map((entry) => entry.path),
    ["D:\\User", "E:\\Docs"],
  );
});

test("XDG escapes apply to the config, not the expanded home directory", () => {
  const home = String.raw`/home/a\$b`;
  assert.deepEqual(xdgFolders(home, String.raw`XDG_DOCUMENTS_DIR="$HOME/My \$Docs"`), {
    documents: `${home}/My $Docs`,
  });
});

test("references reject a file replaced by a symlink but allow browsing linked directories", async (t) => {
  await withTempDir(async (homeDir) => {
    const folder = join(homeDir, "folder");
    const original = join(folder, "file");
    const path = join(homeDir, "picked");
    const alias = join(homeDir, "alias");
    await mkdir(folder);
    await writeFile(original, "target");
    await writeFile(path, "selected");
    const query = { homeDir, mode: "files" } as const;
    const inspect = () => listDirectories({ ...query, path, inspect: true });
    assert.equal((await inspect()).file?.path, path);
    await unlink(path);
    await assert.rejects(inspect, { code: "directory_unavailable" });
    try {
      await symlink(original, path, "file");
      await symlink(folder, alias, "dir");
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM")
        throw error;
      return t.skip("Windows symlink privilege required");
    }
    await assert.rejects(inspect, { code: "directory_unavailable" });
    await assert.rejects(listDirectories({ ...query, path }), { code: "directory_unavailable" });
    for (const sort of ["name", "size", "modifiedAt"] as const) {
      const listing = await listDirectories({ ...query, sort });
      assert.deepEqual(
        listing.entries.map((entry) => entry.name),
        ["alias", "folder"],
      );
    }
    const throughLink = join(alias, "file");
    assert.equal(
      (await listDirectories({ ...query, path: throughLink, inspect: true })).file?.path,
      throughLink,
    );
  });
});

test("a missing folder or a file cannot select its parent as a workspace", async () => {
  await withTempDir(async (homeDir) => {
    await writeFile(join(homeDir, "file"), "x");
    for (const path of [join(homeDir, "gone"), join(homeDir, "file"), "relative"]) {
      await assert.rejects(listDirectories({ homeDir, path }), {
        code: "directory_unavailable",
        params: { path },
      });
    }
  });
});

test("both modes start at home, apart from recent workspaces and personal folders", async () => {
  await withTempDir(async (homeDir) => {
    const workspace = join(homeDir, "work", "recent");
    await mkdir(workspace, { recursive: true });
    await mkdir(join(homeDir, "Downloads"));
    for (const mode of ["directories", "files"] as const) {
      const listing = await listDirectories({ mode, homeDir, recentWorkspaces: [workspace] });
      assert.equal(listing.exactDirectory, homeDir);
      assert.equal(listing.resolvedDir, homeDir);
      assert.deepEqual(
        listing.recent?.map((item) => item.path),
        [workspace],
      );
      assert.deepEqual(
        listing.roots.map((item) => item.place),
        ["system", "home", "downloads"],
      );
      assert.deepEqual(
        listing.entries.map((item) => item.name),
        mode === "directories" ? ["Downloads", "work"] : ["Downloads", "Projects", "work"],
      );
      if (mode === "directories") await mkdir(join(homeDir, "Projects"));
    }
  });
});

test("file mode returns exact file metadata and sorts across filtered pages", async () => {
  await withTempDir(async (homeDir) => {
    await mkdir(join(homeDir, "part"));
    await mkdir(join(homeDir, "part", ".git"));
    await writeFile(join(homeDir, "part2"), "xx");
    await writeFile(join(homeDir, "part10"), "xxx");
    await writeFile(join(homeDir, "other"), "xxxx");
    const query = {
      homeDir,
      mode: "files",
      sort: "size",
      order: "desc",
      q: "PART",
      limit: 2,
    } as const;
    const first = await listDirectories({ ...query, path: "~/part2" });
    assert.equal(first.resolvedDir, homeDir);
    assert.equal(first.exactDirectory, null);
    assert.equal(first.file?.kind, "file");
    assert.equal(first.file?.size, 2);
    assert.ok(first.file?.modifiedAt);
    assert.equal(first.entries[0]?.git, true);
    assert.deepEqual(
      first.entries.map((item) => item.name),
      ["part", "part10"],
    );
    assert.equal(first.more, true);
    const last = await listDirectories({ ...query, offset: 2 });
    assert.deepEqual(last.entries, [first.file]);
    assert.equal(last.more, false);
    await withTestEngine(
      async ({ client }) => {
        const result = await client.listDirectories({
          inspect: true,
          mode: "files",
          path: join(homeDir, "part2"),
        });
        assert.deepEqual(result.file, first.file);
        assert.deepEqual(result.entries, []);
        assert.deepEqual(result.roots, []);
        assert.equal(result.more, false);
        const folder = await client.listDirectories({ inspect: true, path: homeDir });
        assert.equal(folder.exactDirectory, homeDir);
        assert.deepEqual(folder.entries, []);
        await assert.rejects(
          client.listDirectories({ inspect: true, path: join(homeDir, "gone") }),
          (error) => {
            assert.ok(isApiError(error, "directory_unavailable"));
            assert.match(error.error.detail ?? "", /ENOENT/);
            return true;
          },
        );
      },
      { dir: homeDir, faux: false },
    );
  });
});
