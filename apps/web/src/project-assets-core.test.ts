import assert from "node:assert/strict";
import test from "node:test";
import type { AssetAttachment } from "@eevee/protocol";
import { emptyDraft } from "./drafts.ts";
import { assetDeletionBlock } from "./project-assets-core.ts";

const file: AssetAttachment = {
  kind: "asset",
  name: "sample.zip",
  mimeType: "application/zip",
  size: 12,
  assetId: "a",
};

test("only the IDs held by the current edit and its paused draft are protected", () => {
  const draft = {
    text: "editing",
    attachments: [file],
    paused: { text: "paused", attachments: [{ ...file, assetId: "b" }] },
  };
  const state = { draft, busy: false };
  assert.ok(assetDeletionBlock(state, "a"));
  assert.ok(assetDeletionBlock(state, "b"));
  assert.equal(assetDeletionBlock(state, "c"), undefined);
});

test("overflow restoration and storage failures block even apparently unused uploads", () => {
  const state = { draft: emptyDraft(), busy: true };
  assert.ok(assetDeletionBlock(state, "a"));
  assert.ok(assetDeletionBlock({ ...state, busy: false, storageError: "failed" }, "a"));
  assert.equal(assetDeletionBlock({ ...state, busy: false }, "a"), undefined);
});
