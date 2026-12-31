import assert from "node:assert/strict";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { API_PREFIX, assetUrl, type ProjectId, type UploadAssetRequest } from "@eevee/protocol";
import { apiError, withTempDir, withTestEngine } from "./helpers.ts";

const meta = (requestId: string, bytes: Buffer, name = "data.bin"): UploadAssetRequest => ({
  requestId,
  name,
  mimeType: "application/octet-stream",
  size: bytes.length,
});
const uploadUrl = (url: string, id: ProjectId, input: UploadAssetRequest) =>
  `${url}${API_PREFIX}/projects/${id}/assets?${new URLSearchParams({
    ...input,
    size: String(input.size),
  })}`;

async function fetchBytes(url: string) {
  const response = await fetch(url);
  assert.equal(response.status, 200);
  return Buffer.from(await response.arrayBuffer());
}

test("asset IDs are project-local a-N serials with project-scoped URLs and idempotent opaque receipts", async () => {
  await withTestEngine(
    async ({ client, url, dir }) => {
      const p1 = (await client.createProject({ workspaces: [dir] })).project.id;
      const p2 = (await client.createProject({ workspaces: [dir] })).project.id;
      const bytes1 = Buffer.from([0, 255, 1, 2, 3, 254]);
      const bytes2 = Buffer.from("second project's distinct bytes");
      const input1 = meta("opaque:shared-1", bytes1);
      const input2 = meta("opaque:shared-1", bytes2);
      const a1 = await client.uploadAsset(p1, input1, new Blob([bytes1]));
      const b1 = await client.uploadAsset(p2, input2, new Blob([bytes2]));
      assert.equal(a1.assetId, "a-1");
      assert.equal(b1.assetId, "a-1");
      assert.deepEqual(await fetchBytes(url + assetUrl(p1, a1.assetId)), bytes1);
      assert.deepEqual(await fetchBytes(url + assetUrl(p2, b1.assetId)), bytes2);

      assert.deepEqual(await client.uploadAsset(p1, input1, new Blob([bytes1])), a1);
      const found = await fetch(uploadUrl(url, p1, input1));
      assert.equal(found.status, 200);
      assert.deepEqual(await found.json(), a1);

      const sameSizeOther = Buffer.from(bytes1).fill(7);
      await assert.rejects(
        client.uploadAsset(p1, input1, new Blob([sameSizeOther])),
        apiError(422, "idempotency_mismatch"),
      );
      await assert.rejects(
        client.uploadAsset(p1, { ...input1, name: "other.bin" }, new Blob([bytes1])),
        apiError(422, "idempotency_mismatch"),
      );
      const badLookup = await fetch(uploadUrl(url, p1, { ...input1, name: "other.bin" }));
      assert.equal(badLookup.status, 422);
      await badLookup.body?.cancel();
      assert.deepEqual(await fetchBytes(url + assetUrl(p1, a1.assetId)), bytes1);

      await client.discardProjectAsset(p1, a1.assetId);
      assert.equal((await fetch(url + assetUrl(p1, a1.assetId))).status, 404);
      assert.deepEqual(await fetchBytes(url + assetUrl(p2, b1.assetId)), bytes2);
      const bytesAfter = Buffer.from("fresh upload after discard");
      const next = await client.uploadAsset(
        p1,
        meta("opaque:next-2", bytesAfter),
        new Blob([bytesAfter]),
      );
      assert.equal(next.assetId, "a-2");
      assert.deepEqual(await fetchBytes(url + assetUrl(p1, next.assetId)), bytesAfter);
    },
    { userHomeDir: null },
  );
});

test("concurrent uploads and discarded serials never reuse IDs across restart and HOME moves", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home-before");
    const moved = join(dir, "home-after");
    const firstBytes = Buffer.from("original a-1 bytes");
    const firstInput = meta("req:first", firstBytes);
    const options = { dir, userHomeDir: null };
    const { id, first } = await withTestEngine(
      async ({ client, url }) => {
        const { id } = (await client.createProject({ workspaces: [dir] })).project;
        const first = await client.uploadAsset(id, firstInput, new Blob([firstBytes]));
        assert.equal(first.assetId, "a-1");
        const pairA = Buffer.from("concurrent payload A");
        const pairB = Buffer.from("concurrent payload B, different");
        const [one, two] = await Promise.all([
          client.uploadAsset(id, meta("req:pair-a", pairA), new Blob([pairA])),
          client.uploadAsset(id, meta("req:pair-b", pairB), new Blob([pairB])),
        ]);
        assert.deepEqual([one.assetId, two.assetId].sort(), ["a-2", "a-3"]);
        assert.deepEqual(await fetchBytes(url + assetUrl(id, one.assetId)), pairA);
        assert.deepEqual(await fetchBytes(url + assetUrl(id, two.assetId)), pairB);

        await client.discardProjectAsset(id, "a-3");
        assert.equal((await fetch(url + assetUrl(id, "a-3"))).status, 404);
        const fourthBytes = Buffer.from("fourth upload");
        const afterDiscard = await client.uploadAsset(
          id,
          meta("req:after-discard", fourthBytes),
          new Blob([fourthBytes]),
        );
        assert.equal(afterDiscard.assetId, "a-4");
        await client.discardProjectAsset(id, afterDiscard.assetId);
        return { id, first };
      },
      { ...options, dataDir: home },
    );
    await rename(home, moved);
    await withTestEngine(
      async ({ client, url }) => {
        assert.deepEqual(await client.uploadAsset(id, firstInput, new Blob([firstBytes])), first);
        const found = await fetch(uploadUrl(url, id, firstInput));
        assert.equal(found.status, 200);
        assert.deepEqual(await found.json(), first);
        assert.deepEqual(await fetchBytes(url + assetUrl(id, first.assetId)), firstBytes);
        for (const gone of ["a-3", "a-4"]) {
          assert.equal((await fetch(`${url}${assetUrl(id, gone)}`)).status, 404);
        }

        const fifthBytes = Buffer.from("allocated after move");
        const fifth = await client.uploadAsset(
          id,
          meta("req:fifth", fifthBytes),
          new Blob([fifthBytes]),
        );
        assert.equal(fifth.assetId, "a-5");
        await client.discardProjectAsset(id, fifth.assetId);
        const sixthBytes = Buffer.from("allocated after post-restart discard");
        const sixth = await client.uploadAsset(
          id,
          meta("req:sixth", sixthBytes),
          new Blob([sixthBytes]),
        );
        assert.equal(sixth.assetId, "a-6");
        assert.deepEqual(await fetchBytes(url + assetUrl(id, sixth.assetId)), sixthBytes);
      },
      { ...options, dataDir: moved },
    );
  });
});
