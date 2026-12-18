import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { type Episode, type MemoryEvent, memoryDay } from "@eevee/core";
import { TicketId } from "@eevee/protocol";
import { openRouterIndex } from "../src/router-index.ts";
import { withTempDir } from "./helpers.ts";

function event(
  id: number,
  entryId: number,
  at: number,
  text: string,
  overrides: Partial<MemoryEvent> = {},
): MemoryEvent {
  return { id, entryId, source: "user", at, text, ...overrides };
}

function episode(start: number, end: number, fromAt: number, toAt: number, title: string): Episode {
  return {
    start,
    end,
    fromAt,
    toAt,
    title,
    importance: "normal",
    brief: `${title} brief`,
    detailed: `${title} detailed`,
  };
}

function ids(values: (MemoryEvent | Episode)[]): number[] {
  return values.map((value) => ("id" in value ? value.id : value.end));
}

test("Router index persists events, cursor, ranges, entry counts, and activity days", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "router-index.sqlite");
    const firstDay = new Date(2026, 0, 2, 9).getTime();
    const secondDay = new Date(2026, 0, 3, 9).getTime();
    const events = [
      event(0, 4, firstDay, "first"),
      event(1, 4, firstDay + 1, "same entry"),
      event(2, 5, secondDay, "latest"),
    ];
    const index = openRouterIndex(path);
    assert.deepEqual(index.position(), { through: 0, count: 0 });
    index.replaceTail(0, events, 5);
    assert.deepEqual(index.position(), { through: 5, count: 3 });
    assert.equal(index.countBefore(4), 0);
    assert.equal(index.countBefore(5), 2);
    assert.equal(index.countBefore(6), 3);
    assert.deepEqual(index.read(1, 3), events.slice(1));
    assert.deepEqual(index.read(1, 1), []);
    assert.deepEqual(index.activeDays(1), [memoryDay(secondDay)]);
    assert.deepEqual(index.activeDays(5), [memoryDay(secondDay), memoryDay(firstDay)]);
    index.replaceTail(3, [], 8);
    assert.deepEqual(index.position(), { through: 8, count: 3 });
    index.close();

    const reopened = openRouterIndex(path);
    try {
      assert.deepEqual(reopened.position(), { through: 8, count: 3 });
      assert.deepEqual(reopened.read(0, 3), events);
      assert.deepEqual(reopened.search({ query: "latest", limit: 10 }, []), [events[2]]);
    } finally {
      reopened.close();
    }
  });
});

test("replaceTail atomically replaces retries, truncates empty tails, and appends", async () => {
  await withTempDir(async (dir) => {
    const index = openRouterIndex(join(dir, "router-index.sqlite"));
    try {
      index.replaceTail(
        0,
        [event(0, 0, 10, "zero"), event(1, 1, 20, "one"), event(2, 2, 30, "old two")],
        2,
      );
      index.replaceTail(
        1,
        [event(1, 1, 20, "new one"), event(2, 2, 30, "new two"), event(3, 3, 40, "three")],
        3,
      );
      assert.deepEqual(
        index.read(0, 10).map((item) => item.text),
        ["zero", "new one", "new two", "three"],
      );
      assert.deepEqual(index.position(), { through: 3, count: 4 });

      index.replaceTail(1, [event(1, 1, 20, "retry one")], 4);
      assert.deepEqual(
        index.read(0, 10).map((item) => item.text),
        ["zero", "retry one"],
      );
      assert.deepEqual(index.position(), { through: 4, count: 2 });

      index.replaceTail(1, [], 5);
      assert.deepEqual(
        index.read(0, 10).map((item) => item.id),
        [0],
      );
      assert.deepEqual(index.position(), { through: 5, count: 1 });
      index.replaceTail(1, [], 6);
      assert.deepEqual(index.position(), { through: 6, count: 1 });

      assert.throws(() => index.replaceTail(1, [event(2, 1, 20, "wrong id")], 7));
      assert.throws(() => index.replaceTail(3, [], 7));
      assert.deepEqual(index.position(), { through: 6, count: 1 });
      assert.equal(index.read(0, 10)[0]?.text, "zero");
    } finally {
      index.close();
    }
  });
});

test("search treats queries literally and handles CJK, short terms, and Latin case", async () => {
  await withTempDir(async (dir) => {
    const index = openRouterIndex(join(dir, "router-index.sqlite"));
    const events = [
      event(0, 0, 10, 'Literal .* [x] % _ and "quotes"'),
      event(1, 1, 20, "中文 記憶"),
      event(2, 2, 30, "Cat CAThedral"),
      event(3, 3, 40, "unrelated"),
    ];
    try {
      index.replaceTail(0, events, 4);
      assert.deepEqual(index.search({ query: ".*", limit: 10 }, []), [events[0]]);
      assert.deepEqual(index.search({ query: "[x]", limit: 10 }, []), [events[0]]);
      assert.deepEqual(index.search({ query: '"quotes"', limit: 10 }, []), [events[0]]);
      assert.deepEqual(index.search({ query: "中文", limit: 10 }, []), [events[1]]);
      assert.deepEqual(index.search({ query: "記", limit: 10 }, []), [events[1]]);
      assert.deepEqual(index.search({ query: "cat", limit: 10 }, []), [events[2]]);
      assert.deepEqual(index.search({ query: "c", limit: 10 }, []), [events[2]]);
    } finally {
      index.close();
    }
  });
});

test("search merges raw events and chronological episodes newest first with one limit", async () => {
  await withTempDir(async (dir) => {
    const index = openRouterIndex(join(dir, "router-index.sqlite"));
    const events = [
      event(0, 0, 100, "needle oldest"),
      event(1, 1, 200, "other"),
      event(2, 2, 300, "needle newest"),
    ];
    const episodes = [
      episode(0, 1, 100, 150, "Needle old episode"),
      episode(1, 3, 200, 400, "Needle new episode"),
    ];
    try {
      index.replaceTail(0, events, 3);
      assert.deepEqual(index.search({ query: "needle", limit: 3 }, episodes), [
        episodes[1],
        events[2],
        episodes[0],
      ]);
      assert.deepEqual(ids(index.search({ query: "needle", limit: 10 }, episodes)), [3, 2, 1, 0]);
    } finally {
      index.close();
    }
  });
});

test("search filters events by source, Ticket references, and half-open times", async () => {
  await withTempDir(async (dir) => {
    const index = openRouterIndex(join(dir, "router-index.sqlite"));
    const ticketA = TicketId.from(1);
    const ticketB = TicketId.from(2);
    const events = [
      event(0, 0, 100, `alpha references ${ticketA}`),
      event(1, 1, 200, "alpha known ticket", { source: "assistant", ticketId: ticketB }),
      event(2, 2, 300, "alpha known ticket", { source: "worker", ticketId: ticketA }),
      event(3, 3, 400, "other"),
    ];
    const episodes = [
      episode(0, 1, 100, 120, "alpha reference episode"),
      episode(1, 2, 200, 220, "alpha known episode"),
      episode(2, 3, 300, 320, "alpha worker episode"),
      episode(3, 4, 400, 420, "alpha unrelated episode"),
    ];
    try {
      index.replaceTail(0, events, 4);
      assert.deepEqual(index.search({ query: "alpha", ticketId: ticketA, limit: 10 }, episodes), [
        episodes[2],
        events[2],
        episodes[0],
        events[0],
      ]);
      assert.deepEqual(
        index.search(
          { query: "alpha", source: "assistant", ticketId: ticketB, limit: 10 },
          episodes,
        ),
        [episodes[1], events[1]],
      );
      assert.deepEqual(
        index.search(
          { query: "alpha", source: "assistant", from: 200, until: 300, limit: 10 },
          episodes,
        ),
        [episodes[1], events[1]],
      );
      assert.deepEqual(
        index.search(
          { query: "alpha", source: "worker", from: 200, until: 300, limit: 10 },
          episodes,
        ),
        [],
      );
    } finally {
      index.close();
    }
  });
});
