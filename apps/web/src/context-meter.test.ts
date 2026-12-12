import assert from "node:assert/strict";
import { test } from "node:test";
import { contextMeterState } from "./context-meter.ts";

const model = { provider: "deepseek", modelId: "deepseek-v4-pro", compacting: false };

test("measures usage against the 400k effective budget of a 1M model", () => {
  assert.deepEqual(
    contextMeterState({
      ...model,
      used: 144_000,
      contextWindow: 1_000_000,
      compactionPolicy: { reserveTokens: 600_000 },
    }),
    { limit: 400_000, percent: 36, warm: false, capped: true, visible: false },
  );
});

test("subtracts the standard reserve and warms at 90% of the threshold", () => {
  assert.deepEqual(
    contextMeterState({
      ...model,
      used: 165_255,
      contextWindow: 200_000,
      compactionPolicy: { reserveTokens: 16_384 },
    }),
    { limit: 183_616, percent: 90, warm: true, capped: true, visible: true },
  );
});

test("prefers a matching model override and clamps over-budget usage", () => {
  assert.deepEqual(
    contextMeterState({
      ...model,
      used: 720_000,
      contextWindow: 1_000_000,
      compactionPolicy: {
        reserveTokens: 600_000,
        modelOverrides: { "deepseek/deepseek-v4-pro": { reserveTokens: 300_000 } },
      },
    }),
    { limit: 700_000, percent: 100, warm: true, capped: true, visible: true },
  );
});

test("only active compaction warms a meter with compaction disabled", () => {
  const input = {
    ...model,
    used: 370_000,
    contextWindow: 1_000_000,
    compactionPolicy: { enabled: false, reserveTokens: 600_000 },
  };
  assert.deepEqual(contextMeterState(input), {
    limit: 400_000,
    percent: 93,
    warm: false,
    capped: true,
    visible: true,
  });
  assert.equal(contextMeterState({ ...input, compacting: true }).warm, true);
});

test("uses the physical window for missing or invalid reserves", () => {
  for (const reserveTokens of [undefined, 0, -1, 200_000, 200_001]) {
    assert.deepEqual(
      contextMeterState({
        ...model,
        used: 25_000,
        contextWindow: 200_000,
        compactionPolicy: { reserveTokens },
      }),
      { limit: 200_000, percent: 13, warm: false, capped: false, visible: false },
    );
  }
});

test("stays out of the composer until half the budget is used or compaction runs", () => {
  const input = { ...model, contextWindow: 200_000, compactionPolicy: {} };
  assert.equal(contextMeterState({ ...input, used: 98_000 }).visible, false);
  assert.equal(contextMeterState({ ...input, used: 100_000 }).visible, true);
  assert.equal(contextMeterState({ ...input, used: 2_000, compacting: true }).visible, true);
});
