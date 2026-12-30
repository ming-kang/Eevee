import assert from "node:assert/strict";
import test from "node:test";
import type { Viewport } from "../turn-rail/turns.ts";
import { type MessageWindow, messageIndex, workerReading } from "./messages.ts";

const view: Viewport = {
  width: 600,
  height: 500,
  scrollHeight: 2200,
  partial: true,
  groups: [
    {
      first: 12,
      top: 0,
      bottom: 1000,
      users: [
        { entryId: 12, top: 10 },
        { entryId: 123, top: 640 },
      ],
    },
    { first: 17000, top: 1000, bottom: 1650, users: [] },
    {
      first: 19872,
      top: 1650,
      bottom: 2200,
      users: [
        { entryId: 19970, top: 2001 },
        { entryId: 21008, top: 2090 },
      ],
    },
  ],
};

test("a gap cannot turn a tool-only Worker region into an invented next message", () => {
  const empty = workerReading(view, 1010);
  assert.equal(empty?.entryId, 17000);
  const window: MessageWindow = {
    anchor: 17000,
    page: {
      conversationId: 5,
      through: 22000,
      firstEntryId: 12,
      total: 600,
      focus: 250,
      rows: [
        { index: 250, entryId: 16172, kind: "report", preview: "first report" },
        { index: 251, entryId: 19970, kind: "instruction", preview: "next assignment" },
      ],
    },
  };
  assert.equal(messageIndex(window, 17000), 250);
  assert.equal(messageIndex(window, 19970), 251);
  assert.equal(messageIndex(window, 19872), undefined);
  assert.equal(messageIndex(window, 21008), undefined);
});

test("Worker progress follows measured message heights and confirmation wins at clamped stops", () => {
  const before = workerReading(view, 200);
  const after = workerReading(view, 350);
  assert.ok(before && after && after.ratio > before.ratio);
  assert.equal(workerReading(view, 600)?.entryId, 123);
  assert.equal(workerReading(view, 1700)?.entryId, 21008);
  assert.deepEqual(workerReading(view, 1700, 19970), { entryId: 19970, ratio: 0, pinned: true });
  assert.equal(workerReading(view, 1500, 19970)?.pinned, false);
});
