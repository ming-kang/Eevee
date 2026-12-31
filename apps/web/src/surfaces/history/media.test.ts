import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AssetId,
  assetUrl,
  isProjectImage,
  type MessageAttachment,
  ProjectId,
  type TreeRow,
} from "@eevee/protocol";
import { historyMedia, nativeImages } from "./media.ts";

const projectId = ProjectId.parse("p-43e621adb6");
const row: TreeRow = { entryId: 94, at: 0, source: "user", preview: "", marks: [], imageCount: 1 };

test("History Markdown images are restricted to project image files", () => {
  for (const src of [
    "eevee:ws-1/.artifacts/a%20b.png",
    "eevee:work/cover.png",
    "./screens/a.JPEG",
    "图.webp",
  ])
    assert.equal(isProjectImage(src), true, src);
  for (const src of [
    "eevee:file/.artifacts/a%20b.png?workspace=ws-1",
    "eevee:ws-1/%2e%2e/secret.png",
    "C:/a.png",
    "//outside/a.png",
    "https://example.org/logo.png",
    "data:image/png;base64,AA==",
    "/api/projects/x/files/raw?relPath=a.png",
    "notes.md",
    "eevee:m-1",
  ])
    assert.equal(isProjectImage(src), false, src);
});

test("History displays assets and workspace images by MIME or suffix without fetching local paths", () => {
  const assetId = AssetId.from(1);
  const local: MessageAttachment = {
    kind: "local",
    path: "C:/private/photo.jpg",
    name: "photo.jpg",
    size: 3,
    modifiedAt: 123,
  };
  const document: MessageAttachment = { kind: "workspace", workspace: "ws-1", path: "text.md" };
  const media = historyMedia(projectId, {
    ...row,
    files: [
      { kind: "asset", assetId, mimeType: "IMAGE/JPEG", name: "photo", size: 3 },
      { kind: "workspace", workspace: "ws-1", path: "screen #1.png" },
      local,
      document,
    ],
  });
  assert.deepEqual(media.files, [local, document]);
  assert.equal(media.unavailable, 1);
  assert.deepEqual(
    media.images.map((image) => image.src),
    [
      assetUrl(projectId, assetId),
      `/api/projects/${projectId}/files/raw?workspace=ws-1&relPath=screen+%231.png`,
    ],
  );
  assert.equal(media.native, false);
  assert.equal(historyMedia(projectId, { ...row, files: [local] }).native, false);
  assert.equal(historyMedia(projectId, { ...row, source: "assistant" }).native, false);
  assert.equal(historyMedia(projectId, { ...row, imageCount: undefined }).native, false);
  assert.equal(historyMedia(projectId, row).native, true);
});

test("Native images read exactly one user entry, reject mismatched targets and untrusted blob URLs", async () => {
  const signal = new AbortController().signal;
  const target = { conversationId: 3, entryId: row.entryId };
  const url = `/api/projects/${projectId}/blobs/${"a".repeat(64)}`;
  const image = { type: "image", mimeType: "image/png" };
  const content = [
    { ...image, blobUrl: url },
    { ...image, blobUrl: "https://example.org/track" },
    { ...image, data: "AA==" },
  ];
  const record = { id: 94, conversationId: 3, kind: "pi.user", model: [{ role: "user", content }] };
  function read(entry = record) {
    return nativeImages(
      projectId,
      target,
      async (options) => {
        assert.deepEqual(options, {
          minEntryId: 94,
          maxEntryId: 94,
          limit: 1,
          order: "ascending",
          signal,
        });
        return { entries: [entry] };
      },
      signal,
      "Image",
    );
  }
  assert.deepEqual(
    (await read()).map((image) => image.src),
    [url, "data:image/png;base64,AA=="],
  );
  assert.deepEqual(await read({ ...record, id: 95 }), []);
  assert.deepEqual(await read({ ...record, conversationId: 4 }), []);
  assert.deepEqual(await read({ ...record, model: [{ role: "assistant", content }] }), []);
});
