import assert from "node:assert/strict";
import { test } from "node:test";
import type { EeveeEvent } from "@eevee/protocol";
import {
  formatTokens,
  formatUsageCost,
  ticketUsageLabel,
  ticketUsageStale,
} from "./ticket-usage-core.ts";

const usage = { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 1500 };

test("ticket usage reads as cost, or tokens when the model has no price", () => {
  assert.equal(ticketUsageLabel(undefined), undefined);
  assert.equal(ticketUsageLabel({ ...usage, totalTokens: 0, cost: 0 }), undefined);
  assert.deepEqual(ticketUsageLabel({ ...usage, cost: 0.012345 }), {
    tokens: "1.5K",
    cost: "$0.012",
  });
  assert.deepEqual(ticketUsageLabel({ ...usage, cost: 0 }), {
    tokens: "1.5K",
  });
  assert.equal(formatUsageCost(12.3456), "$12.35");
  assert.equal(formatUsageCost(0.5), "$0.5");
});

test("tokens and cost use the same compact form in every locale", () => {
  assert.equal(formatTokens(383_000), "383K");
  assert.equal(formatTokens(1_250_000), "1.3M");
  assert.equal(formatTokens(950), "950");
  assert.equal(formatUsageCost(0.0059), "$0.0059");
});

test("ticket usage reloads after a run ends, a ticket is deleted or the feed resyncs", () => {
  const event = (type: string) => ({ type, ticketId: "tk-1" }) as unknown as EeveeEvent;
  assert.equal(ticketUsageStale({ type: "event", event: event("run.ended") }), true);
  assert.equal(ticketUsageStale({ type: "event", event: event("ticket.deleted") }), true);
  assert.equal(ticketUsageStale({ type: "event", event: event("progress.set") }), false);
  assert.equal(ticketUsageStale({ type: "snapshot", state: {} as never }), true);
});
