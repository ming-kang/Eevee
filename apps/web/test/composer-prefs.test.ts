import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EntryRecordPayload } from "@eevee/protocol";
import {
  DEFAULT_WHEN_BUSY,
  parseWhenBusy,
  readWhenBusy,
  WHEN_BUSY_STORAGE_KEY,
} from "../src/lib/composer-prefs.ts";
import { summarizeSessionUsage } from "../src/lib/transcript.ts";

describe("composer-prefs", () => {
  it("parses valid busy delivery modes and falls back to followUp", () => {
    assert.equal(parseWhenBusy("steer"), "steer");
    assert.equal(parseWhenBusy("followUp"), "followUp");
    assert.equal(parseWhenBusy("unknown"), DEFAULT_WHEN_BUSY);
    assert.equal(parseWhenBusy(null), DEFAULT_WHEN_BUSY);
  });

  it("reads busy delivery mode from storage", () => {
    const store = {
      getItem: (key: string) => (key === WHEN_BUSY_STORAGE_KEY ? "steer" : null),
    };
    assert.equal(readWhenBusy(store), "steer");
  });
});

describe("summarizeSessionUsage", () => {
  it("aggregates tokens and cost across assistant entries", () => {
    const entries = [
      { kind: "pi.user", id: 1, ts: 1, content: [] },
      {
        kind: "pi.assistant",
        id: 2,
        ts: 2,
        model: [
          {
            usage: {
              input: 1000,
              output: 200,
              cacheRead: 4000,
              cacheWrite: 100,
              totalTokens: 5300,
              cost: { total: 0.04 },
            },
          },
        ],
      },
      {
        kind: "pi.assistant",
        id: 3,
        ts: 3,
        model: [
          {
            usage: {
              input: 500,
              output: 300,
              cacheRead: 2000,
              cacheWrite: 0,
              totalTokens: 2800,
              cost: { total: 0.02 },
            },
          },
        ],
      },
    ] as unknown as EntryRecordPayload[];

    assert.deepEqual(summarizeSessionUsage(entries), {
      input: 1500,
      output: 500,
      cacheRead: 6000,
      cacheWrite: 100,
      totalTokens: 8100,
      cost: 0.06,
    });
  });

  it("returns undefined when no assistant usage exists", () => {
    assert.equal(summarizeSessionUsage([]), undefined);
  });
});
