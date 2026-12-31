import assert from "node:assert/strict";
import { test } from "node:test";
import { createEeveeClient } from "../src/client.ts";
import {
  INPUT_ENTRY_KIND,
  ProjectId,
  routerInputData,
  SendMessageRequestSchema,
  validateWithSchema,
} from "../src/index.ts";

const attachment = {
  kind: "asset",
  assetId: "a-1",
  name: "same.png",
  mimeType: "image/png",
  size: 27,
};

test("Router inputs preserve originals, local references, and structured feedback independently of preview budgets", () => {
  const input = {
    text: "<file>Example</file>",
    annotations: [{ excerpt: "Example", feedback: "Keep this literal" }],
    returnId: 32,
    requestId: "resend",
    attachments: [
      ...Array.from({ length: 6 }, () => attachment),
      {
        kind: "local",
        path: "/work/backup.zip",
        name: "backup.zip",
        size: 5_000_000_000,
        modifiedAt: 1.5,
      },
    ],
  };
  assert.equal(validateWithSchema(SendMessageRequestSchema, input).ok, true);
  assert.equal(
    validateWithSchema(SendMessageRequestSchema, { annotations: input.annotations }).ok,
    true,
  );
  for (const invalid of [
    {},
    { text: "" },
    { annotations: [{}] },
    { annotations: [{ source: { kind: "report" } }] },
    { attachments: [{ ...attachment, assetId: "../another" }] },
    { attachments: [{ ...attachment, assetId: "1497fe62-55d2-494e-b9fa-84cf0bad1d32" }] },
    { attachments: [{ kind: "inline", data: "YWJj", mimeType: "image/png" }] },
  ])
    assert.equal(validateWithSchema(SendMessageRequestSchema, invalid).ok, false);
});

test("paste metadata travels with a message but cannot stand in for its content", () => {
  const pastes = [
    { name: "Pasted text", length: "  hello\r\n".length },
    { name: "Empty", length: 0 },
  ];
  const input = { text: "Check\n\n  hello\r\n", pastes };
  assert.equal(validateWithSchema(SendMessageRequestSchema, input).ok, true);
  assert.deepEqual(routerInputData({ kind: INPUT_ENTRY_KIND, data: input }), input);
  for (const invalid of [
    { pastes },
    { text: "Check", pastes: [{ name: "", length: 5 }] },
    { text: "Check", pastes: [{ name: "file" }] },
    { text: "Check", pastes: [{ name: "file", length: -1 }] },
    { text: "Check", pastes: [{ name: "file", length: 1.5 }] },
    { text: "Check", pastes: [{ name: "file", length: 5, text: "Check" }] },
  ]) {
    assert.equal(validateWithSchema(SendMessageRequestSchema, invalid).ok, false);
    assert.equal(routerInputData({ kind: INPUT_ENTRY_KIND, data: invalid }), undefined);
  }
});

test("losing an asset receipt retries the lookup, not the blob", async () => {
  const sent: string[] = [];
  const body = new Blob([new Uint8Array(attachment.size)]);
  const id = ProjectId.parse("p-0123456789");
  const input = {
    requestId: "resume",
    name: "原件 + #.png",
    mimeType: attachment.mimeType,
    size: body.size,
  };
  const client = createEeveeClient({
    baseUrl: "http://localhost",
    fetch: async (url, init) => {
      const path = new URL(String(url));
      assert.equal(path.pathname, `/api/projects/${id}/assets`);
      assert.equal(path.searchParams.get("name"), input.name);
      assert.equal(path.searchParams.get("requestId"), input.requestId);
      sent.push(init?.method ?? "");
      if (init?.method === "POST") {
        assert.equal(init.body, body);
        throw new TypeError("network interrupted");
      }
      assert.equal(init?.body, undefined);
      return Response.json({ ...attachment, name: input.name });
    },
  });
  assert.deepEqual(await client.uploadAsset(id, input, body), { ...attachment, name: input.name });
  await assert.rejects(client.uploadAsset(id, { ...input, size: 500_000_001 }, body));
  await assert.rejects(client.uploadAsset(id, { ...input, size: 0 }, body));
  assert.deepEqual(sent, ["POST", "GET"]);
});
