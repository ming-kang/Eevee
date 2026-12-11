import assert from "node:assert/strict";
import { test } from "node:test";
import type { EeveeEvent } from "@eevee/protocol";
import { formatUsageCost, ticketUsageLabel, ticketUsageStale } from "./ticket-usage-core.ts";

const usage = { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 1500 };

test("ticket usage reads as cost, or tokens when the model has no price", () => {
  assert.equal(ticketUsageLabel(undefined, "en"), undefined);
  assert.equal(ticketUsageLabel({ ...usage, totalTokens: 0, cost: 0 }, "en"), undefined);
  assert.deepEqual(ticketUsageLabel({ ...usage, cost: 0.012345 }, "en"), {
    short: "$0.012",
    tokens: "1.5K",
    cost: "$0.012",
  });
  assert.deepEqual(ticketUsageLabel({ ...usage, cost: 0 }, "en"), {
    short: "1.5K",
    tokens: "1.5K",
  });
  assert.equal(formatUsageCost(12.3456, "en"), "$12.35");
  assert.equal(formatUsageCost(0.5, "en"), "$0.5");
});

test("ticket usage reloads after a run ends, a ticket is deleted or the feed resyncs", () => {
  const event = (type: string) => ({ type, ticketId: "tk-1" }) as unknown as EeveeEvent;
  assert.equal(ticketUsageStale({ type: "event", event: event("run.ended") }), true);
  assert.equal(ticketUsageStale({ type: "event", event: event("ticket.deleted") }), true);
  assert.equal(ticketUsageStale({ type: "event", event: event("progress.set") }), false);
  assert.equal(ticketUsageStale({ type: "snapshot", state: {} as never }), true);
});
