import assert from "node:assert/strict";
import { hash } from "node:crypto";
import fs, { type FileHandle, link, mkdir, readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context, withCancel } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import type { VerifiedInputAsset } from "@eevee/core";
import { AssetId } from "@eevee/protocol";
import { createAssetReader } from "../src/asset-reader.ts";

async function fixture(t: TestContext, onCopy?: (file: FileHandle) => void) {
  const temp = fs.mkdtempDisposable;
  const root = await temp(join(tmpdir(), "eevee-reader-test-"));
  const assets = createAssetReader(root.path);
  const copies: string[] = [];
  const originals: FileHandle[] = [];
  const reads: (() => Promise<number[]>)[] = [];
  const makeDir = t.mock.method(fs, "mkdtempDisposable", async () => {
    const directory = await temp(join(root.path, "copy-"));
    copies.push(directory.path);
    return directory;
  });
  const open = fs.open;
  const opened = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    if (basename(String(args[0])) === "original") {
      originals.push(file);
      const read = t.mock.method(file, "read");
      reads.push(() =>
        Promise.all(read.mock.calls.map(async (call) => (await call.result)?.bytesRead ?? 0)),
      );
    } else if (copies.includes(dirname(String(args[0])))) onCopy?.(file);
    return file;
  });
  syncBuiltinESMExports();
  t.after(async () => {
    opened.mock.restore();
    makeDir.mock.restore();
    syncBuiltinESMExports();
    await assets.close();
    await root.remove();
  });
  let serial = 0;
  async function upload(name: string, data: Buffer) {
    const asset: VerifiedInputAsset = {
      kind: "asset",
      assetId: AssetId.from(++serial),
      size: data.length,
      name,
      mimeType: "application/octet-stream",
      sha256: hash("sha256", data),
    };
    const path = join(root.path, "assets", asset.assetId, "original");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
    return { asset, path };
  }
  return { assets, copies, originals, upload, reads };
}

const png = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489",
  "hex",
);

test("read transfers the verified original reader only for previews and creates no copies", async (t) => {
  const { assets, upload, copies, originals } = await fixture(t);
  for (const data of [Buffer.from("first\n第二行"), png, Buffer.alloc(0)]) {
    const { asset } = await upload("data", data);
    const opened = await assets.open(asset, "read", context);
    assert.equal(opened.kind, "preview");
    try {
      assert.deepEqual(
        Buffer.from(getOrThrow(await opened.reader.read(0, data.length, context))),
        data,
      );
      assert.notEqual(originals.at(-1)?.fd, -1);
    } finally {
      await opened.reader.close(context);
    }
  }
  for (const data of [Buffer.from("%PDF-test"), Buffer.alloc(4096), Buffer.from([255, 254])]) {
    const { asset } = await upload("file", data);
    assert.deepEqual(await assets.open(asset, "read", context), { kind: "binary" });
  }
  assert.equal(originals.length, 6);
  assert.ok(originals.every((file) => file.fd === -1));
  assert.deepEqual(copies, []);
});

test("verification reads each original byte once, including the header and the working copy", async (t) => {
  const { assets, upload, reads, copies } = await fixture(t);
  const data = Buffer.alloc(4 * 1024 * 1024, 65);
  const { asset } = await upload("sample.txt", data);
  const preview = await assets.open(asset, "read", context);
  assert.equal(preview.kind, "preview");
  await preview.reader.close(context);
  assert.equal(copies.length, 0);
  const copy = await assets.open(asset, "local_path", context);
  assert.equal(copy.kind, "workingCopy");
  assert.deepEqual(await readFile(copy.path), data);
  assert.equal(reads.length, 2);
  for (const count of reads) {
    const chunks = await count();
    assert.ok(chunks.length > 1);
    assert.equal(
      chunks.reduce((sum, size) => sum + size, 0),
      data.length,
    );
  }
});

test("invalid attachment metadata and missing project originals are rejected before staging", async (t) => {
  const { assets, upload, copies, originals } = await fixture(t);
  const { asset } = await upload("sample.txt", Buffer.from("one"));
  for (const invalid of [
    { assetId: AssetId.from(100) },
    { size: 2 },
    { sha256: "bad" },
    { name: "" },
  ]) {
    await assert.rejects(assets.open({ ...asset, ...invalid }, "local_path", context), {
      code: "file_not_found",
    });
  }
  assert.equal(originals.length, 0);
  assert.equal(copies.length, 0);
});

test("local_path creates isolated copies of every type and close removes just those copies", async (t) => {
  const { assets, upload, copies, originals } = await fixture(t);
  for (const data of [Buffer.from("project text"), png, Buffer.alloc(2 * 1024 * 1024 + 9, 0x91)]) {
    const { asset, path } = await upload("中文 文件.bin", data);
    const [first, second] = await Promise.all([
      assets.open(asset, "local_path", context),
      assets.open(asset, "local_path", context),
    ]);
    assert.equal(first.kind, "workingCopy");
    assert.equal(second.kind, "workingCopy");
    assert.notEqual(first.path, second.path);
    assert.equal(basename(first.path), "input.bin");
    assert.deepEqual(await readFile(first.path), data);
    await writeFile(first.path, "changed");
    assert.deepEqual(await readFile(second.path), data);
    assert.deepEqual(await readFile(path), data);
  }
  assert.equal(originals.length, 6);
  assert.ok(originals.every((file) => file.fd === -1));
  assert.equal(copies.length, 6);
  await assets.close();
  for (const dir of copies) await assert.rejects(fs.stat(dir), { code: "ENOENT" });
});

test("same-length corruption at the end of an asset rejects both intents and removes staging files", async (t) => {
  const { assets, upload, copies, originals } = await fixture(t);
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 65);
  const { asset, path } = await upload("notes.txt", bytes);
  bytes[bytes.length - 1] = 66;
  await writeFile(path, bytes);
  for (const intent of ["read", "local_path"] as const)
    await assert.rejects(assets.open(asset, intent, context), { code: "file_not_found" });
  assert.equal(copies.length, 1);
  assert.ok(copies[0]);
  await assert.rejects(fs.stat(copies[0]), { code: "ENOENT" });
  assert.ok(originals.every((file) => file.fd === -1));
  await link(path, `${path}.alias`);
  await assert.rejects(assets.open(asset, "local_path", context), { code: "file_not_found" });
  assert.equal(originals.length, 2);
  assert.equal(copies.length, 1);
});

for (const action of ["cancel", "close", "write failure"] as const) {
  test(`${action} while copying closes the original and removes the unpublished directory`, async (t) => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const { assets, upload, copies, originals } = await fixture(t, (file) => {
      t.mock.method(file, "writeFile", async () => {
        await file.write("partial");
        started.resolve();
        await resume.promise;
        if (action === "write failure") throw new Error("disk full");
      });
    });
    const { asset } = await upload("notes.txt", Buffer.from("attached"));
    const caller = withCancel(context);
    const opening = assets.open(asset, "local_path", caller.context);
    await Promise.race([started.promise, opening.then(() => assert.fail("copy skipped staging"))]);
    let closed = false;
    const closing =
      action === "close"
        ? assets.close().then(() => {
            closed = true;
          })
        : undefined;
    if (action === "cancel") caller.cancel();
    try {
      assert.ok(copies[0]);
      assert.deepEqual(await fs.readdir(copies[0]), ["pending"]);
      assert.equal(closed, false);
    } finally {
      resume.resolve();
    }
    await assert.rejects(opening);
    await closing;
    assert.ok(originals.every((file) => file.fd === -1));
    await assert.rejects(fs.stat(copies[0]), { code: "ENOENT" });
    if (action === "close") await assert.rejects(assets.open(asset, "read", context));
  });
}
