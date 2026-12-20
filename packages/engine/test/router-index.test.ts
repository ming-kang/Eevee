import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { MemoryEvent } from "@eevee/core";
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

test("Router index persists events, cursor, ranges and entry counts", async () => {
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
    index.replaceTail(3, [], 8);
    assert.deepEqual(index.position(), { through: 8, count: 3 });
    index.close();

    const reopened = openRouterIndex(path);
    try {
      assert.deepEqual(reopened.position(), { through: 8, count: 3 });
      assert.deepEqual(reopened.read(0, 3), events);
      assert.deepEqual(reopened.search({ query: "latest", limit: 10 }), [events[2]]);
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
      assert.deepEqual(index.search({ query: ".*", limit: 10 }), [events[0]]);
      assert.deepEqual(index.search({ query: "[x]", limit: 10 }), [events[0]]);
      assert.deepEqual(index.search({ query: '"quotes"', limit: 10 }), [events[0]]);
      assert.deepEqual(index.search({ query: "中文", limit: 10 }), [events[1]]);
      assert.deepEqual(index.search({ query: "記", limit: 10 }), [events[1]]);
      assert.deepEqual(index.search({ query: "cat", limit: 10 }), [events[2]]);
      assert.deepEqual(index.search({ query: "c", limit: 10 }), [events[2]]);
    } finally {
      index.close();
    }
  });
});

test("search returns the newest matches first, breaking ties by event number before applying the limit", async () => {
  await withTempDir(async (dir) => {
    const index = openRouterIndex(join(dir, "router-index.sqlite"));
    const events = [
      event(0, 0, 300, "needle"),
      event(1, 1, 300, "needle"),
      event(2, 2, 200, "needle"),
      event(3, 3, 400, "other"),
    ];
    try {
      index.replaceTail(0, events, 4);
      assert.deepEqual(index.search({ query: "needle", limit: 2 }), [events[1], events[0]]);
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
    try {
      index.replaceTail(0, events, 4);
      assert.deepEqual(index.search({ query: "alpha", ticketId: ticketA, limit: 10 }), [
        events[2],
        events[0],
      ]);
      assert.deepEqual(
        index.search({ query: "alpha", source: "assistant", ticketId: ticketB, limit: 10 }),
        [events[1]],
      );
      assert.deepEqual(
        index.search({ query: "alpha", source: "assistant", from: 200, until: 300, limit: 10 }),
        [events[1]],
      );
      assert.deepEqual(
        index.search({ query: "alpha", source: "worker", from: 200, until: 300, limit: 10 }),
        [],
      );
    } finally {
      index.close();
    }
  });
});

test("an existing Router index with a required day column can still be extended", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "router-index.sqlite");
    const original = event(0, 1, 10, "first");
    const index = openRouterIndex(path);
    index.replaceTail(0, [original], 1);
    index.close();
    {
      using db = new DatabaseSync(path);
      db.exec(`
        ALTER TABLE events ADD COLUMN day TEXT NOT NULL DEFAULT '2026-01-01';
        CREATE INDEX idx_router_days ON events(day);
      `);
    }
    const reopened = openRouterIndex(path);
    try {
      const next = event(1, 2, 20, "second");
      reopened.replaceTail(1, [next], 2);
      assert.deepEqual(reopened.read(0, 2), [original, next]);
      assert.deepEqual(reopened.search({ query: "first", limit: 1 }), [original]);
    } finally {
      reopened.close();
    }
    using db = new DatabaseSync(path);
    assert.equal(
      db.prepare("SELECT 1 FROM pragma_table_info('events') WHERE name = 'day'").get(),
      undefined,
    );
  });
});
