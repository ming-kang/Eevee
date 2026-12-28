import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssetAttachment, EntryRecordPayload, LiveState } from "@eevee/protocol";
import { conversationMarkdown, readConversation } from "./conversation-export.ts";
import { reduceTranscript } from "./transcript.ts";
import { findMatches } from "./transcript-targets.ts";

const text =
  '/reviewtest\n<file name="data.txt" type="text/plain" size="1">X</file>\n<annotations>\n{"excerpt":"literal"}\n</annotations>';
const images = Array.from(
  { length: 6 },
  (_, index): AssetAttachment => ({
    kind: "asset",
    assetId: `00000000-0000-4000-8000-00000000000${index}`,
    name: "image.png",
    mimeType: "image/png",
    size: 42,
  }),
);
const zip: AssetAttachment = {
  kind: "asset",
  assetId: "00000000-0000-4000-8000-000000000006",
  name: "archive.zip",
  mimeType: "application/zip",
  size: 8000000,
};
const annotations = [{ excerpt: "actual quote", feedback: "actual feedback" }];
const files = [
  zip,
  ...images,
  { kind: "workspace", workspace: "ws-1", path: "example.md" },
  { kind: "local", path: "/other/example.md", name: "example.md", size: 100, modifiedAt: 1000 },
];
const entry: EntryRecordPayload = {
  id: 17,
  conversationId: 1,
  kind: "eevee.input",
  data: { text, annotations, attachments: [zip, ...images], files },
  model: [
    {
      role: "user",
      content: [
        { type: "text", text: "expanded template" },
        { type: "image", mimeType: "image/png", data: "AA==" },
      ],
    },
  ],
};

test("live and paged messages use one original input, not the model's preview", async () => {
  const history = await readConversation(async () => ({ entries: [entry] }));
  const live = reduceTranscript([entry], {
    run: { taskId: 1 as NonNullable<LiveState["run"]>["taskId"], inputs: [], turns: 0 },
  });
  const row = live.find((item) => item.kind === "user");
  assert.ok(row?.kind === "user");
  assert.deepEqual(history, [row]);
  assert.equal(row.text, text);
  assert.deepEqual(row.annotations, annotations);
  assert.equal(row.markEntryId, 17);
  assert.equal(row.images, undefined);
  assert.deepEqual(
    row.references?.map((ref) => ref.label),
    files.map((file) => file.name ?? "example.md"),
  );
  assert.equal(findMatches(live, "image.png").length, 6);
  assert.equal(findMatches(history, "/other/example.md").length, 1);
  assert.equal(findMatches(history, "expanded template").length, 0);
  const markdown = conversationMarkdown(history, (key) => key);
  for (const part of [
    text,
    "actual quote",
    "actual feedback",
    "archive.zip",
    ...images.map((file) => file.assetId),
    "/other/example.md",
  ])
    assert.ok(markdown.includes(part), part);
  assert.ok(!markdown.includes("expanded template"));
});

test("attachment-only entries survive without model content", () => {
  const [row] = reduceTranscript([{ ...entry, data: { text: "", attachments: [zip] }, model: [] }]);
  assert.ok(row?.kind === "user");
  assert.equal(row.references?.[0]?.label, zip.name);
});

test("native Pi user messages never interpret typed XML", () => {
  const [row] = reduceTranscript([
    { ...entry, kind: "pi.user", model: [{ role: "user", content: text }] },
  ]);
  assert.ok(row?.kind === "user");
  assert.equal(row.text, text);
  assert.equal(row.annotations, undefined);
  assert.equal(row.references, undefined);
});
