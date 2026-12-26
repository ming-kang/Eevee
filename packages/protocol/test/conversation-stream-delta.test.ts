import assert from "node:assert/strict";
import { test } from "node:test";
import { type ConversationStreamEvent, createEeveeClient } from "../src/client.ts";
import { ProjectId } from "../src/ids.ts";
import { serveFrames } from "./fake-web-socket.ts";

const demo = ProjectId.parse("p-f47ac10b-58cc-4372-a567-000000000001");
const frame = (event: string, data: unknown) => ({ event, data });

test("streamConversationView merges valid ops immutably without local op revalidation overhead", async (t) => {
  const entry1 = {
    id: 1,
    conversationId: 1,
    kind: "pi.user",
    model: [{ role: "user", content: "hi" }],
  };
  const entry2 = { id: 2, conversationId: 1, kind: "pi.assistant" };
  const live = serveFrames(t, () => [
    frame("snapshot", {
      view: { conversation: { id: 1 }, entries: [entry1], docs: { "pi.live": {} } },
    }),
    frame("patch", {
      ops: [
        [
          "s",
          ["docs", "pi.live", "generation"],
          { message: { role: "assistant", content: "Hel" } },
        ],
      ],
      retired: false,
    }),
    frame("patch", {
      ops: [
        ["a", ["docs", "pi.live", "generation", "message", "content"], "lo"],
        ["p", ["entries"], 1, 0, [entry2]],
      ],
      retired: false,
    }),
    frame("patch", { ops: [["m", ["entries"], [1, 0]]], retired: false }),
    frame("end", { reason: "completed" }),
  ]);
  const client = createEeveeClient({ baseUrl: "http://localhost:4310" });
  const events: ConversationStreamEvent[] = [];
  for await (const event of client.streamAgent(demo, { kind: "router" })) events.push(event);
  assert.equal(events.length, 5);
  const [first, second, third, fourth] = events;
  assert.ok(first?.type === "snapshot");
  assert.equal(first.view.entries.length, 1);
  assert.equal(first.view.docs["pi.live"] && "generation" in first.view.docs["pi.live"], false);
  assert.ok(second?.type === "patch");
  assert.equal(second.view.entries.length, 1);
  assert.ok(third?.type === "patch");
  assert.equal(third.view.entries.length, 2);
  assert.equal(third.view.entries[1]?.id, 2);
  assert.deepEqual(third.ops, [
    ["a", ["docs", "pi.live", "generation", "message", "content"], "lo"],
    ["p", ["entries"], 1, 0, [entry2]],
  ]);
  assert.ok(fourth?.type === "patch");
  assert.deepEqual(
    fourth.view.entries.map((entry) => entry.id),
    [2, 1],
  );
  assert.equal(live.openCount(), 0);
});

for (const [name, ops, pattern] of [
  ["prototype pollution path", [["s", ["__proto__", "polluted"], true]], /__proto__|unsafe/i],
  ["constructor path", [["s", ["constructor", "x"], 1]], /constructor|unsafe/i],
  ["unknown verb", [["z", ["docs", "x"], 1]], /unknown op verb/i],
  ["m permutation with out-of-range index", [["m", ["entries"], [1, 2]]], /permutation/i],
  ["non-permutation m duplicates", [["m", ["entries"], [0, 0]]], /permutation/i],
  ["empty s path", [["s", [], "root"]], /path is empty/i],
] as const) {
  test(`streamConversationView rejects ${name} without mutating prior state`, async (t) => {
    const entry1 = { id: 1, conversationId: 1, kind: "pi.user" };
    const snapshotView = { conversation: { id: 1 }, entries: [entry1], docs: { "pi.live": {} } };
    serveFrames(t, () => [
      frame("snapshot", { view: snapshotView }),
      frame("patch", { ops: [["s", ["docs", "pi.live"], { run: { taskId: 1 } }]], retired: false }),
      frame("patch", { ops, retired: false }),
    ]);
    const before = structuredClone(snapshotView);
    const client = createEeveeClient({ baseUrl: "http://localhost:4311" });
    const seen: ConversationStreamEvent[] = [];
    await assert.rejects(async () => {
      for await (const event of client.streamAgent(demo, { kind: "router" })) {
        seen.push(event);
      }
    }, pattern);
    assert.equal(seen.length, 2);
    assert.deepEqual(snapshotView, before);
    if (seen[1]?.type === "patch") {
      assert.deepEqual(seen[1].view.entries, [entry1]);
      assert.deepEqual(seen[1].view.docs["pi.live"], { run: { taskId: 1 } });
    }
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });
}

test("streamConversationView rejects malformed patch envelopes", async (t) => {
  serveFrames(t, () => [
    frame("snapshot", { view: { conversation: { id: 1 }, entries: [], docs: {} } }),
    frame("patch", { ops: "not-an-array", retired: false }),
  ]);
  const client = createEeveeClient({ baseUrl: "http://localhost:4312" });
  await assert.rejects(async () => {
    for await (const _event of client.streamAgent(demo, { kind: "router" })) {
    }
  }, /Malformed conversation patch frame/);
});

test("streamConversationView stops at reset so the caller reconnects instead of stalling", async (t) => {
  serveFrames(t, () => [
    frame("snapshot", {
      view: { conversation: { id: 1 }, entries: [], docs: {} },
    }),
    frame("reset", { reason: "too_large", bytes: 5, limit: 4 }),
    frame("patch", { ops: [["s", ["docs"], {}]], retired: false }),
  ]);
  const client = createEeveeClient({ baseUrl: "http://127.0.0.1:4173" });
  const events: ConversationStreamEvent[] = [];
  for await (const event of client.streamAgent(demo, { kind: "router" })) events.push(event);
  assert.deepEqual(
    events.map((event) => event.type),
    ["snapshot", "reset"],
  );
});
