import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createModels,
  fauxProvider,
  fauxAssistantMessage as reply,
  type Usage,
} from "@earendil-works/pi-ai";
import { estimateTokens } from "@eevee/protocol";
import { nextDream } from "../src/memory/dream-batch.ts";
import { dream, parseEpisodes } from "../src/memory/dreamer.ts";
import { eventText, type MemoryEvent } from "../src/memory/records.ts";

const now = Date.parse("2026-12-14T12:00:00Z");
const idle = 15 * 60_000;

function event(id: number, text: string, at = now): MemoryEvent {
  return { id, at, entryId: id + 1, text, source: "user" };
}

function records(...events: MemoryEvent[]) {
  return {
    position: () => ({ count: events.length, through: events.length }),
    read: (start: number, end: number) => events.slice(start, end),
  };
}

test("Dreamer wakes on volume or quiet, never just to reconsider an unchanged discussion", () => {
  const short = records(event(0, "Thanks"));
  const ongoing = records(event(0, "讨论".repeat(340)));
  assert.equal(nextDream(short, 0, 0, now + idle, 6000), undefined);
  assert.deepEqual(nextDream(ongoing, 0, 0, now, 6000), { wait: idle });
  const quiet = nextDream(ongoing, 0, 0, now + idle, 6000);
  assert.ok(quiet && "events" in quiet && !quiet.advance);
  assert.equal(nextDream(ongoing, 0, 1, now + idle, 6000), undefined);
  const large = nextDream(records(event(0, "讨论".repeat(1600))), 0, 0, now, 6000);
  assert.ok(large && "events" in large && !large.advance);
});

test("a new exchange brings back the inspected but unsettled tail, not the earlier episode", () => {
  const prior = event(0, "settled");
  const tail = event(1, "还在讨论");
  const fresh = event(2, "新".repeat(3000));
  const batch = nextDream(records(prior, tail, fresh), 1, 2, now, 6000);
  assert.ok(batch && "events" in batch);
  assert.equal(batch.source, [tail, fresh].map(eventText).join("\n\n"));
  assert.equal(batch.advance, false);
});

test("the source cap and a full small window both force progress before the next exchange", () => {
  const first = event(0, "问".repeat(5900));
  const batch = nextDream(records(first, event(1, "答".repeat(5900))), 0, 0, now, 32_000);
  assert.deepEqual(batch, { events: [first], advance: true, source: eventText(first) });

  const pending = event(0, "Thanks");
  const text = `begin-${"讨论".repeat(4_000)}-end`;
  const index = records(pending, event(1, text));
  assert.deepEqual(nextDream(index, 0, 1, now, 400), {
    events: [pending],
    advance: true,
    source: eventText(pending),
  });
  const next = nextDream(index, 1, 1, now, 400);
  assert.ok(next && "events" in next && next.advance);
  assert.match(next.source, /^\[1 .*\]\nbegin-.*\n\[… excerpted …\]\n.*-end$/);
  assert.ok(estimateTokens(next.source) <= 400);
  assert.equal(index.read(1, 2)[0]?.text, text);
  assert.equal(nextDream(index, 1, 1, now, 1), undefined);
});

test("Dreamer derives consecutive ranges and original times from inclusive lastEvent numbers", () => {
  const events = [event(4, "why", now - 500), event(5, "because"), event(6, "next", now + 10)];
  const batch = { events, advance: true, source: "" };
  const summary = {
    title: "Plan",
    brief: "Keep it",
    detailed: "Keep it for the rollout",
    importance: "high",
  };
  const payload = (...ends: number[]) =>
    JSON.stringify({ episodes: ends.map((lastEvent) => ({ ...summary, lastEvent })) });
  const first = { ...summary, start: 4, end: 6, fromAt: now - 500, toAt: now };
  assert.deepEqual(parseEpisodes(payload(5), batch), [first]);
  assert.deepEqual(parseEpisodes(payload(5, 6), batch), [
    first,
    { ...summary, start: 6, end: 7, fromAt: now + 10, toAt: now + 10 },
  ]);
  assert.deepEqual(parseEpisodes(payload(), { ...batch, advance: false }), []);
  for (const invalid of [payload(), payload(3), payload(7), payload(5, 5), payload(5, 4)]) {
    assert.throws(() => parseEpisodes(invalid, batch));
  }
  const oversized = { ...summary, lastEvent: 5, brief: "错".repeat(121) };
  assert.throws(() => parseEpisodes(JSON.stringify({ episodes: [oversized] }), batch), /brief/);
});

test("a provider overflow shrinks the batch; correction must still advance the shortened prefix", async () => {
  const faux = fauxProvider({ models: [{ id: "dream", contextWindow: 8000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const usage: Usage[] = [];
  const summary = {
    lastEvent: 0,
    title: "Proposal",
    importance: "normal",
    brief: "Pending",
    detailed: "Not approved.",
  };
  faux.setResponses([
    reply("", { stopReason: "error", errorMessage: "context_length_exceeded" }),
    reply('{"episodes":[]}'),
    reply(JSON.stringify({ episodes: [summary] })),
  ]);
  const first = event(0, "问".repeat(1700));
  const result = await dream({
    models,
    choice: { provider: faux.provider.id, modelId: "dream" },
    index: records(first, event(1, "答".repeat(2100))),
    inspected: 0,
    signal: new AbortController().signal,
    record: (entry) => usage.push(entry),
  });
  assert.ok(result && "episodes" in result);
  assert.equal(result.last.id, 0);
  assert.equal(result.episodes[0]?.end, 1);
  assert.equal(usage.length, 3);
});
