import assert from "node:assert/strict";
import { test } from "node:test";
import { type AssetAttachment, assetUrl, ProjectId, type RouterInputData } from "@eevee/protocol";
import { messageAttachments } from "./message-attachments.ts";
import { inputProse, userMessageText, userReferenceKey } from "./message-references.ts";
import { pictureIndex } from "./preview.ts";
import { reduceTranscript } from "./transcript.ts";

const project = ProjectId.parse("p-00000000-0000-4000-8000-000000000001");
const asset = (id: number, name: string, mimeType: string, size: number): AssetAttachment => ({
  kind: "asset",
  assetId: `00000000-0000-4000-8000-00000000000${id}`,
  name,
  mimeType,
  size,
});
const first = asset(1, "image.png", "image/png", 38800);
const second = asset(2, "image.png", "image/png", 1200);
const text = asset(3, "agenda.txt", "text/plain", 0);
const local = {
  kind: "local" as const,
  name: "archive.jpg",
  path: "C:\\files\\archive.jpg",
  size: 4096,
  modifiedAt: 1000,
  mimeType: "image/jpeg",
};
const workspace = {
  kind: "workspace" as const,
  workspace: "ws-1" as const,
  path: "docs/summary.md",
};
const input: RouterInputData = {
  text: "复核附件",
  files: [first, text, second, workspace, local],
  attachments: [first],
};
const imageName = (number: number) => `图片 ${number}`;
const blobUrl = `/api/projects/${project}/blobs/${"a".repeat(64)}`;
const label = (key: string) => key;

test("对照：eevee.input 只用原始 files，不重复展示投喂给模型的图片预览；复制仍含来源与路径", () => {
  const [row] = reduceTranscript([
    {
      id: 17,
      conversationId: 1,
      kind: "eevee.input",
      data: input,
      model: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "AA==" }] }],
    },
  ]);
  assert.ok(row?.kind === "user" && row.references);
  assert.equal(row.images, undefined);
  assert.equal(row.references.length, 5);
  const copied = userMessageText(row, label);
  assert.ok(copied.includes(`Saved · image.png (eevee:asset/${first.assetId})`));
  assert.ok(copied.includes(`Reference · archive.jpg (${local.path})`));
});

test("messageAttachments：按原顺序合并已上传图与原始图，去除同一 asset 的重复预览，保留同名不同图；文件只有一个主行为", () => {
  const item = {
    kind: "user" as const,
    key: "17:0",
    ...inputProse(input),
    images: [
      { assetId: first.assetId, mimeType: "image/png", data: "AA==" },
      { mimeType: "image/png", data: "AQ==" },
      { mimeType: "image/webp", blobUrl },
      { mimeType: "image/png", blobUrl: "https://example.invalid/image.png" },
      { mimeType: "text/plain", data: "AA==" },
      { mimeType: "image/png" },
    ],
  };
  const copied = userMessageText(item, label);
  const before = structuredClone(item);
  const result = messageAttachments(item, project, imageName);
  assert.deepEqual(item, before);
  assert.equal(userMessageText(item, label), copied);
  const { images, files } = result;
  assert.deepEqual(
    images.map((i) => [i.key, i.src, i.name, i.sizeLabel]),
    [
      [`asset:${first.assetId}`, assetUrl(project, first.assetId), "image.png", "38.8 KB"],
      [`asset:${second.assetId}`, assetUrl(project, second.assetId), "image.png", "1.2 KB"],
      ["inline:1", "data:image/png;base64,AQ==", "图片 3", undefined],
      ["inline:2", blobUrl, "图片 4", undefined],
    ],
  );
  const pictures = images.map((i) => i.fullSize);
  for (const [index, image] of images.entries()) {
    assert.equal(image.alt, [image.name, image.sizeLabel].filter(Boolean).join(" · "));
    assert.deepEqual(image.fullSize, { name: image.name, src: image.src });
    assert.equal(pictureIndex(pictures, image.fullSize), index);
  }
  const keyAt = (position: number) => {
    const ref = item.references?.[position];
    assert.ok(ref);
    return `${userReferenceKey(ref)}:${position}`;
  };
  assert.deepEqual(files, [
    {
      key: keyAt(1),
      name: "agenda.txt",
      sizeLabel: "0 B",
      action: "download",
      href: assetUrl(project, text.assetId),
    },
    {
      key: keyAt(3),
      name: "summary.md",
      action: "open-file",
      ref: { kind: "file", workspace: "ws-1", path: "docs/summary.md" },
    },
    {
      key: keyAt(4),
      name: "archive.jpg",
      sizeLabel: "4.1 KB",
      action: "copy-path",
      path: local.path,
    },
  ]);
  const duplicates = inputProse({ text: "", files: [first, first] });
  assert.equal(messageAttachments(duplicates, project, imageName).images.length, 1);
  assert.deepEqual(
    messageAttachments(
      { references: [{ kind: "ticket", label: "任务", detail: "t-1" }] },
      project,
      imageName,
    ),
    { images: [], files: [] },
  );
  assert.deepEqual(messageAttachments({}, project, imageName), { images: [], files: [] });
  assert.deepEqual(messageAttachments(item, project, imageName), result);
});
