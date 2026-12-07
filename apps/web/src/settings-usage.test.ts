import assert from "node:assert/strict";
import { test } from "node:test";
import { lastUsageDays, summarizeUsage } from "./settings-usage-core.ts";

test("usage summary counts both models and metered tools", () => {
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 };
  const metrics = { input: 100, output: 30, cacheRead: 2, cacheWrite: 0, totalTokens: 132, cost };
  assert.deepEqual(summarizeUsage({ models: { model: metrics }, tools: { tool: metrics } }), {
    tokens: 264,
    cost: 0.5,
  });
  assert.deepEqual(summarizeUsage({ models: {}, tools: {} }), { tokens: 0, cost: 0 });
});

test("the usage chart includes exactly 14 UTC days, filling gaps and ignoring old buckets", () => {
  const bucket = {
    input: 80,
    output: 40,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 120,
    cost: 0.15,
    turns: 1,
  };
  const days = lastUsageDays(
    [
      { ...bucket, date: "2026-05-20" },
      { ...bucket, date: "2026-06-01" },
      { ...bucket, date: "2026-06-03" },
    ],
    new Date("2026-06-03T00:30:00Z"),
  );
  assert.equal(days.length, 14);
  assert.deepEqual(days[0], { date: "2026-05-21", tokens: 0, cost: 0 });
  assert.deepEqual(days.slice(-3), [
    { date: "2026-06-01", tokens: 120, cost: 0.15 },
    { date: "2026-06-02", tokens: 0, cost: 0 },
    { date: "2026-06-03", tokens: 120, cost: 0.15 },
  ]);
});
