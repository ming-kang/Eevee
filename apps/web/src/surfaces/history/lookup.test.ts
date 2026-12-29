import assert from "node:assert/strict";
import test from "node:test";
import type { EntryRecordPayload } from "@eevee/protocol";
import { readTool, resultInfo, textParts } from "./lookup.ts";

const target = { conversationId: 1, entryId: 8 };
const tool = { type: "toolCall", id: "c-1", name: "read", arguments: { path: "file.ts" } };
const source: EntryRecordPayload = {
  id: 8,
  conversationId: 1,
  kind: "assistant",
  model: [{ role: "assistant", content: [{ type: "text", text: "hello" }, tool] }],
};
const result = { role: "toolResult", toolName: "read", toolCallId: "c-1", content: "output" };
const signal = new AbortController().signal;

test("Tool detail pairs the correct call, skips other conversations, and stops before a reused ID on the next turn", async () => {
  const other = { ...source, id: 9, conversationId: 2, model: [result] };
  const response = { ...source, id: 10, model: [result] };
  const found = await readTool(
    async (query) => ({ entries: query.maxEntryId ? [source] : [other, response] }),
    target,
    tool.id,
    signal,
  );
  assert.deepEqual(found?.result?.message, result);
  assert.equal(found?.result?.entryId, 10);
  assert.equal(found?.result?.modelIndex, 0);
  assert.equal(found?.entryId, 8);
  assert.equal(found?.modelIndex, 0);
  assert.deepEqual(found?.rawCall, tool);
  assert.equal(found?.tool.arguments.path, "file.ts");
  const stale = await readTool(
    async (query) => ({ entries: query.maxEntryId ? [source] : [{ ...source, id: 9 }, response] }),
    target,
    tool.id,
    signal,
  );
  assert.equal(stale?.result, undefined);
  assert.equal(
    await readTool(async () => ({ entries: [other] }), target, tool.id, signal),
    undefined,
  );
});

test("Tool detail handles inline results without additional requests and caps scanning", async () => {
  let count = 0;
  const inline = { ...source, model: [...(source.model ?? []), result] };
  const found = await readTool(
    async () => {
      count++;
      return { entries: [inline] };
    },
    target,
    tool.id,
    signal,
  );
  assert.equal(count, 1);
  assert.deepEqual(found?.result?.message, result);
  assert.equal(found?.result?.modelIndex, 1);
  assert.equal(found?.result?.entryId, target.entryId);
  const pending = await readTool(
    async (query) => {
      count++;
      return query.maxEntryId ? { entries: [source] } : { entries: [], nextCursor: "more" };
    },
    target,
    tool.id,
    signal,
  );
  assert.equal(count, 4);
  assert.equal(pending?.next, "more");
  const completed = await readTool(
    async (params) => {
      assert.equal(params.cursor, "more");
      return {
        entries: [
          {
            ...source,
            id: 15,
            model: [{ role: "toolResult", toolCallId: "wrong" }, result],
            data: { diagnostics: [{ code: "truncated" }] },
          },
        ],
      };
    },
    target,
    tool.id,
    signal,
    pending,
  );
  assert.equal(completed?.result?.entryId, 15);
  assert.equal(completed?.result?.modelIndex, 1);
  assert.deepEqual(completed?.result?.diagnostics, [{ code: "truncated" }]);
});

test("Tool evidence distinguishes backend truncation from local pagination and retains explicit output paths", () => {
  const info = resultInfo({
    message: {
      ...result,
      details: { exitCode: 1, fullOutputPath: "output.txt", truncation: { truncated: true } },
    },
    entryId: 10,
    modelIndex: 0,
  });
  assert.equal(info.path, "output.txt");
  assert.equal(info.exitCode, 1);
  assert.equal(info.partial, true);
  assert.equal(
    resultInfo({ message: { ...result, content: "x".repeat(150000) }, entryId: 10, modelIndex: 0 })
      .partial,
    false,
  );
  assert.equal(
    resultInfo({
      message: result,
      entryId: 10,
      modelIndex: 0,
      diagnostics: [{ code: "result_limit" }],
    }).partial,
    true,
  );
});

test("Long tool text pages are lossless and never split a supplementary character", () => {
  const text = "abc😃\nxyz中文".repeat(16);
  const parts = textParts(text, 4);
  assert.equal(parts.join(""), text);
  assert.ok(parts.every((item) => item.isWellFormed()));
});
