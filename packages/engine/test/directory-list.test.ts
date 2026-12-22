import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { isApiError } from "@eevee/protocol/client";
import { listDirectories } from "../src/directory-list.ts";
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

test("a folder that disappeared opens its parent and says it was not found", async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "kept"));
    const listing = await listDirectories({ path: join(dir, "gone") });
    assert.equal(listing.exactDirectory, null);
    assert.equal(listing.resolvedDir, dir);
    assert.deepEqual(
      listing.entries.map(({ name }) => name),
      ["kept"],
    );
    assert.equal((await listDirectories({ path: dir })).exactDirectory, dir);
  });
});
