import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { InputAssetDoc, readInputAsset } from "@eevee/core";
import {
  API_PREFIX,
  assetUrl,
  MAX_ASSET_BYTES,
  type ProjectId,
  type UploadAssetRequest,
} from "@eevee/protocol";
import { apiError, waitFor, withTempDir, withTestEngine } from "./helpers.ts";

const bytes = Buffer.from("<script>alert(1)</script>");
const blob = new Blob([bytes]);
const input: UploadAssetRequest = {
  requestId: "test:upload",
  name: "中文.html",
  mimeType: "image/png",
  size: bytes.length,
};
function uploadUrl(url: string, id: ProjectId, size = input.size) {
  const query = new URLSearchParams({ ...input, size: String(size) });
  return `${url}${API_PREFIX}/projects/${id}/assets?${query}`;
}

test("upload receipts survive reopen; binding is transactional and scoped to the project", async () => {
  await withTempDir(async (dir) => {
    const options = { dir, userHomeDir: null, responseFactory: () => fauxAssistantMessage("ok") };
    const { id, asset } = await withTestEngine(async ({ client }) => {
      const {
        project: { id },
      } = await client.createProject({ title: "test", workspaces: [dir] });
      return { id, asset: await client.uploadAsset(id, input, blob) };
    }, options);
    await withTestEngine(async ({ client, engine, url }) => {
      const { assets } = engine.projects;
      assert.deepEqual(await (await fetch(uploadUrl(url, id))).json(), asset);
      assert.deepEqual(await client.uploadAsset(id, input, blob), asset);
      await assert.rejects(
        client.uploadAsset(id, input, new Blob([Buffer.alloc(bytes.length)])),
        apiError(422, "idempotency_mismatch"),
      );
      await assert.rejects(assets.lookup(id, { ...input, name: "other" }), {
        code: "idempotency_mismatch",
      });
      assert.notEqual(
        (await client.uploadAsset(id, { ...input, requestId: randomUUID() }, blob)).assetId,
        asset.assetId,
      );
      const path = await assets.resolve(id, asset);
      assert.deepEqual(await readFile(path), bytes);
      const other = await engine.projects.create({ title: "other", workspaces: [dir] });
      assert.equal((await fetch(url + assetUrl(other.id, asset.assetId))).status, 404);
      const download = await fetch(url + assetUrl(id, asset.assetId));
      assert.equal(download.headers.get("content-type"), "application/octet-stream");
      assert.match(download.headers.get("content-disposition") ?? "", /^attachment;/);
      assert.equal(download.headers.get("x-content-type-options"), "nosniff");
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
      await engine.withProject(id, async ({ harness, router, root }) => {
        const bound = () => readInputAsset(harness, asset.assetId, context, "bound");
        await assert.rejects(bound());
        const send = (name: string) =>
          router.send("check", {
            original: { text: "check", attachments: [asset, { ...asset, name }] },
          });
        await assert.rejects(send("fake"), { code: "attachment_invalid" });
        await assert.rejects(bound());
        await send(asset.name);
        await root.waitForIdle(context);
        assert.deepEqual(await bound(), {
          ...asset,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
      });
      await writeFile(path, Buffer.alloc(bytes.length));
      await assert.rejects(assets.resolve(id, asset));
    }, options);
  });
});

test("concurrent matching uploads share one original; filenames never control its path", async () => {
  await withTestEngine(
    async ({ dir, home, engine, client, url }) => {
      const { id } = await engine.projects.create({ title: "concurrent", workspaces: [dir] });
      const image = Buffer.from("89504e470d0a1a0a", "hex");
      const metadata = {
        ...input,
        name: "../x'()*.png",
        mimeType: "text/html",
        size: image.length,
      };
      const upload = () => client.uploadAsset(id, metadata, new Blob([image]));
      const [first, second] = await Promise.all([upload(), upload()]);
      assert.deepEqual(first, second);
      const root = join(home, "projects", id, "assets");
      assert.deepEqual(await readdir(root), [first.assetId]);
      const folder = join(root, first.assetId);
      assert.deepEqual(await readdir(folder), ["original"]);
      const download = url + assetUrl(id, first.assetId);
      const response = await fetch(download);
      assert.equal(response.headers.get("content-type"), "image/png");
      assert.match(
        response.headers.get("content-disposition") ?? "",
        /^inline; filename\*=UTF-8''\.\._x%27%28%29%2a\.png$/i,
      );
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), image);
      await rename(folder, `${folder}.moved`);
      assert.equal((await fetch(download)).status, 404);
      await assert.rejects(upload(), apiError(404, "file_not_found"));
      assert.deepEqual(await readFile(join(`${folder}.moved`, "original")), image);
    },
    { userHomeDir: null },
  );
});

test("sealed uploads resume before and after rename, but conflicts preserve both files", async () => {
  await withTestEngine(
    async ({ dir, client, engine }) => {
      const { assets } = engine.projects;
      const { id } = await engine.projects.create({ title: "test", workspaces: [dir] });
      const asset = await client.uploadAsset(id, input, blob);
      const path = await assets.resolve(id, asset);
      const seal = () =>
        engine.withProject(id, ({ harness }) =>
          harness.commit(async (tx) => {
            (await tx.doc(InputAssetDoc, asset.assetId, null)).status = "sealed";
          }, context),
        );
      await seal();
      assert.deepEqual(await assets.lookup(id, input), asset);
      await seal();
      await writeFile(`${path}.part`, "unrelated");
      await assert.rejects(assets.lookup(id, input));
      assert.deepEqual(await readFile(path), bytes);
      assert.equal(await readFile(`${path}.part`, "utf8"), "unrelated");
      await rename(`${path}.part`, `${path}.unknown`);
      await rename(path, `${path}.part`);
      assert.deepEqual(await assets.lookup(id, input), asset);
      assert.deepEqual(await readFile(path), bytes);
    },
    { userHomeDir: null },
  );
});

test("reject inaccurate lengths; disconnect leaves no usable partial and the upload key can retry", async () => {
  await withTestEngine(
    async ({ dir, home, client, engine, url }) => {
      const { id } = await engine.projects.create({ title: "test", workspaces: [dir] });
      const post = { method: "POST", body: bytes };
      assert.equal((await fetch(uploadUrl(url, id, MAX_ASSET_BYTES + 1), post)).status, 413);
      assert.equal((await fetch(uploadUrl(url, id, bytes.length - 1), post)).status, 400);
      const size = 5 * 1024 * 1024;
      const folder = join(home, "projects", id, "assets");
      const req = request(uploadUrl(url, id, size), {
        method: "POST",
        headers: { "Content-Length": size },
      });
      req.on("error", () => {});
      req.write(Buffer.alloc(32 * 1024));
      try {
        await waitFor(
          async () =>
            (await readdir(folder, { recursive: true }).catch(() => [])).some((name) =>
              name.endsWith(".part"),
            ),
          "temporary upload",
        );
      } finally {
        req.destroy();
      }
      const metadata = { ...input, size };
      assert.equal(await engine.projects.assets.lookup(id, metadata), undefined);
      assert.ok(
        !(await readdir(folder, { recursive: true })).some((name) => name.endsWith(".part")),
      );
      const body = Buffer.alloc(size, 42);
      const asset = await client.uploadAsset(id, metadata, new Blob([body]));
      assert.deepEqual(await readFile(await engine.projects.assets.resolve(id, asset)), body);
    },
    { userHomeDir: null },
  );
});
