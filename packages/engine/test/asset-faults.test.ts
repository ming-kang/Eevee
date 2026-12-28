import assert from "node:assert/strict";
import fs, { readdir, readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { mock, test } from "node:test";
import { apiError, withTestEngine } from "./helpers.ts";

const metadata = { requestId: "retry-upload", name: "notes.txt", mimeType: "text/plain", size: 8 };
const content = new Blob(["original"]);

function failOnce(point: "space" | "write" | "rename") {
  if (point === "space") return mock.method(fs, "statfs", async () => ({ bavail: 0, bsize: 4096 }));
  if (point === "rename") {
    const rename = fs.rename;
    return mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
      if (String(args[0]).endsWith("original.part"))
        throw Object.assign(new Error("locked"), { code: "EBUSY" });
      return rename(...args);
    });
  }
  const open = fs.open;
  return mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    if (String(args[0]).endsWith("original.part"))
      mock.method(file, "writeFile", async () => {
        await file.write("orig");
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      });
    return file;
  });
}

for (const point of ["space", "write", "rename"] as const) {
  test(`asset ${point} failure explains the storage issue and accepts a safe retry`, async () => {
    await withTestEngine(
      async ({ client, engine, home, dir }) => {
        const {
          project: { id },
        } = await client.createProject({ workspaces: [dir] });
        const upload = () => client.uploadAsset(id, metadata, content);
        const fault = failOnce(point);
        syncBuiltinESMExports();
        try {
          await assert.rejects(
            upload(),
            point === "rename"
              ? apiError(409, "asset_storage_busy")
              : apiError(507, "asset_storage_full"),
          );
        } finally {
          fault.mock.restore();
          syncBuiltinESMExports();
        }
        const dirPath = join(home, "projects", id, "assets");
        const entries = await readdir(dirPath, { recursive: true });
        assert.equal(
          entries.some((name) => name.endsWith("original.part")),
          point === "rename",
        );
        assert.equal(
          entries.some((name) => name.endsWith("original")),
          false,
        );
        assert.deepEqual((await client.projectAssetUsage(id)).unbound, []);
        const result = await upload();
        const path = await engine.projects.assets.resolve(id, result);
        assert.equal(await readFile(path, "utf8"), "original");
        assert.deepEqual(await readdir(dirPath), [result.assetId]);
        assert.deepEqual(await readdir(join(dirPath, result.assetId)), ["original"]);
      },
      { userHomeDir: null },
    );
  });
}
