import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationViewPayload, EntryRecordPayload } from "@eevee/protocol";
import {
  DEFAULT_WHEN_BUSY,
  parseWhenBusy,
  readWhenBusy,
  WHEN_BUSY_STORAGE_KEY,
} from "../src/lib/composer-prefs.ts";
import {
  lastContextUsage,
  parseSessionUsage,
  summarizeSessionUsage,
} from "../src/lib/transcript.ts";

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

describe("session and context usage", () => {
  it("reads full-session usage from pi.usage document across models and tools", () => {
    const view: ConversationViewPayload = {
      conversation: { id: 1 },
      entries: [],
      docs: {
        "pi.usage": {
          models: {
            "anthropic/claude-sonnet-4": {
              input: 2000,
              output: 600,
              cacheRead: 8000,
              cacheWrite: 300,
              totalTokens: 10900,
              cost: { input: 0.01, output: 0.01, cacheRead: 0.01, cacheWrite: 0.01, total: 0.04 },
            },
          },
          tools: {
            mcp_search: {
              input: 100,
              output: 50,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 150,
              cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
            },
          },
        },
      },
    };
    assert.deepEqual(parseSessionUsage(view), {
      input: 2100,
      output: 650,
      cacheRead: 8000,
      cacheWrite: 300,
      totalTokens: 11050,
      cost: 0.042,
    });
  });

  it("drops stale context watermark on compaction or reset", () => {
    const preCompaction: EntryRecordPayload[] = [
      {
        id: 1,
        conversationId: 1,
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            usage: { input: 100_000, cacheRead: 250_000 },
          },
        ],
      },
    ];
    assert.deepEqual(lastContextUsage(preCompaction), { used: 350_000, cached: 250_000 });

    const afterCompaction: EntryRecordPayload[] = [
      ...preCompaction,
      {
        id: 2,
        conversationId: 1,
        kind: "pi.compaction",
        model: [{ role: "user", content: "<memory>\n0+2|Short summary\n</memory>" }],
      },
    ];
    const compactedUsage = lastContextUsage(afterCompaction);
    assert.ok(compactedUsage !== undefined && compactedUsage.used < 100);
    assert.equal(compactedUsage?.cached, 0);

    const afterReset: EntryRecordPayload[] = [
      ...afterCompaction,
      {
        id: 3,
        conversationId: 1,
        kind: "pi.reset",
        model: [{ role: "user", content: "" }],
      },
    ];
    assert.equal(lastContextUsage(afterReset), undefined);
  });

  it("aggregates tokens and cost across assistant entries as fallback", () => {
    const entries: EntryRecordPayload[] = [
      { kind: "pi.user", id: 1, conversationId: 1 },
      {
        kind: "pi.assistant",
        id: 2,
        conversationId: 1,
        model: [
          {
            role: "assistant",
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
        conversationId: 1,
        model: [
          {
            role: "assistant",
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
    ];

    assert.deepEqual(summarizeSessionUsage(entries), {
      input: 1500,
      output: 500,
      cacheRead: 6000,
      cacheWrite: 100,
      totalTokens: 8100,
      cost: 0.06,
    });
    assert.equal(summarizeSessionUsage([]), undefined);
  });
});
