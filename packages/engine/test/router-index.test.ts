import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { RouterHistoryEvent } from "@eevee/core";
import { TicketId } from "@eevee/protocol";
import { openRouterIndex } from "../src/router-index.ts";
import { withTempDir } from "./helpers.ts";

function event(
  id: number,
  entryId: number,
  at: number,
  text: string,
  overrides: Partial<RouterHistoryEvent> = {},
): RouterHistoryEvent {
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

test("mixed activity pages by entry without consuming exchange numbers or exposing tool calls to recall", () => {
  const index = openRouterIndex(":memory:");
  const prompt = event(0, 1, 10, "Original");
  const reply = event(1, 3, 30, "Checking", { source: "assistant" });
  const mixed = {
    entryId: 3,
    at: 30,
    source: "tool" as const,
    text: "readFile",
    toolCallId: "call",
  };
  try {
    index.replaceTail(0, [prompt, reply], 4, {
      reset: false,
      hidden: [],
      marks: [{ entryId: 3, author: "user", text: "Review" }],
      activity: [
        { entryId: 2, at: 20, source: "task", text: "Background job" },
        mixed,
        { entryId: 4, at: 40, source: "compaction", text: "Compaction" },
      ],
    });
    const all = { mode: "all", limit: 2 } as const;
    assert.deepEqual(
      index.tree(all).map((row) => row.text),
      ["Compaction", "[readFile] Checking"],
    );
    assert.deepEqual(
      index.tree({ ...all, after: 1 }).map((row) => row.entryId),
      [2, 3],
    );
    assert.deepEqual(
      index.tree({ ...all, before: 3 }).map((row) => row.entryId),
      [2, 1],
    );
    assert.deepEqual(index.tree({ ...all, query: "readFile" }), [mixed]);
    assert.equal(index.tree({ ...all, query: "Review" })[0]?.text, "Checking");
    assert.deepEqual(
      index.tree({ ...all, from: 12, until: 27 }).map((row) => row.entryId),
      [2],
    );
    assert.deepEqual(index.search({ query: "readFile", limit: 5 }), []);
    assert.equal(index.calendar("year", {})[0]?.total, 2);
    assert.equal(index.countBefore(3), 1);
    assert.equal(index.countBefore(5), 2);
    assert.deepEqual(index.read(0, 4), [prompt, reply]);

    index.replaceTail(0, [event(0, 6, 60, "After reset")], 6, {
      reset: true,
      hidden: [],
      marks: [],
      activity: [],
    });
    assert.deepEqual(
      index.tree(all).map((row) => row.text),
      ["After reset"],
    );
    assert.deepEqual(index.tree({ ...all, query: "readFile" }), []);
    assert.deepEqual(index.tree({ mode: "marked", limit: 5 }), []);
  } finally {
    index.close();
  }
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

test("every search word must match the message or its marks, and quotes keep a phrase whole", () => {
  const index = openRouterIndex(":memory:");
  const offer = event(0, 1, 10, "面包店 offers to sponsor the poster");
  const stall = event(1, 2, 20, "The poster names no sponsor; 面包店 stays outside");
  const colors = event(2, 3, 30, "Poster color is green");
  const found = (query: string) => index.search({ query, limit: 10 }).map(({ entryId }) => entryId);
  try {
    index.replaceTail(0, [offer, stall, colors], 3, {
      reset: false,
      hidden: [],
      activity: [],
      marks: [{ entryId: 3, author: "user", text: "赞助前先看" }],
    });
    assert.deepEqual(found("sponsor  面包店 poster"), [2, 1]);
    assert.deepEqual(found("面包店 green"), []);
    assert.deepEqual(found('"sponsor the poster"'), [1]);
    assert.deepEqual(found("green 赞助"), [3]);
  } finally {
    index.close();
  }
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

test("filtering by Ticket does not conflate t-1 and t-10 in calendar or search results", () => {
  const index = openRouterIndex(":memory:");
  const ticketId = TicketId.from(1);
  const events = [
    event(0, 1, 0, "See [details](eevee:t-10)."),
    event(1, 2, 1, "See t-10 and @t-1."),
    event(2, 3, 2, "See t-10.", { ticketId }),
  ];
  try {
    index.replaceTail(0, events, 3);
    assert.equal(index.calendar("year", { ticketId })[0]?.total, 2);
    assert.deepEqual(index.search({ ticketId, limit: 3 }), [events[2], events[1]]);
  } finally {
    index.close();
  }
});

test("the calendar groups local days without holes, even at midnight and after a retry", () => {
  const index = openRouterIndex(":memory:");
  try {
    const start = new Date(2024, 1, 29).getTime();
    const end = new Date(2024, 2, 1).getTime();
    const ticketId = TicketId.from(2);
    const leapDay = [
      event(0, 1, new Date(2023, 11, 31, 23, 59).getTime(), "Earlier year"),
      event(1, 2, start - 1, "Previous day"),
      event(2, 3, start, "Case-sensitive 🌟", { ticketId }),
      event(3, 4, end - 1, "Reply text", { source: "reply", ticketId }),
    ];
    index.replaceTail(0, [...leapDay, event(4, 5, end, "New month")], 5);
    assert.deepEqual(
      index.calendar("year", {}).map((p) => [p.date, p.total]),
      [
        ["2024", 4],
        ["2023", 1],
      ],
    );
    assert.deepEqual(
      index.calendar("month", { from: start }).map((p) => p.date),
      ["2024-03", "2024-02"],
    );
    assert.deepEqual(index.calendar("day", { from: start, until: end }), [
      { date: "2024-02-29", total: 2, users: 1, replies: 1, firstUser: "Case-sensitive 🌟" },
    ]);
    assert.deepEqual(index.calendar("day", { ticketId, source: "reply" }), [
      { date: "2024-02-29", total: 1, users: 0, replies: 1, firstUser: null },
    ]);
    assert.deepEqual(index.search({ source: "reply", limit: 5 }), [leapDay[3]]);
    index.replaceTail(3, [], 6);
    assert.deepEqual(index.calendar("year", { source: "reply" }), []);
    assert.equal(index.calendar("month", {})[0]?.date, "2024-02");
  } finally {
    index.close();
  }
});

test("history pages break timestamp ties in both directions and skip newer arrivals", () => {
  const index = openRouterIndex(":memory:");
  const events = [
    event(0, 1, 1, "needle A"),
    event(1, 2, 2, "needle B"),
    event(2, 3, 2, "needle C"),
  ];
  try {
    index.replaceTail(0, events, 3);
    assert.deepEqual(index.search({ limit: 2 }), [events[2], events[1]]);
    index.replaceTail(3, [event(3, 4, 4, "needle D")], 4);
    assert.deepEqual(index.search({ query: "needle", limit: 2, cursor: 2 }), [
      events[1],
      events[0],
    ]);
    assert.deepEqual(index.search({ oldestFirst: true, limit: 2, cursor: 0 }), events.slice(1));
  } finally {
    index.close();
  }
});
