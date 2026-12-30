import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { type MarksState, marksIndexView, type RouterHistoryEvent } from "@eevee/core";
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

test("Ticket activity selects only the owner while ordinary history also matches mentions", () => {
  const index = openRouterIndex(":memory:");
  try {
    const owner = TicketId.parse("t-1");
    const other = TicketId.parse("t-2");
    const first = event(0, 1, 10, "Progress", { source: "worker", ticketId: owner });
    const mention = event(1, 2, 10, "See t-1", { source: "worker", ticketId: other });
    const latest = event(2, 3, 10, "Second", { source: "worker", ticketId: owner });
    index.replaceTail(0, [first, mention, latest], 3);
    assert.deepEqual(index.search({ ticketId: owner, limit: 3 }), [latest, mention, first]);
    const query = { ownerTicketId: owner, source: "worker", limit: 1 } as const;
    assert.deepEqual(index.search(query), [latest]);
    assert.deepEqual(index.search({ ...query, cursor: latest.id }), [first]);
  } finally {
    index.close();
  }
});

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
    assert.deepEqual(index.byEntry(4), events.slice(0, 2));
    assert.deepEqual(index.following(0, 10), events.slice(1));
    assert.deepEqual(index.following(2, 10), []);
    index.replaceTail(3, [], 8);
    assert.deepEqual(index.position(), { through: 8, count: 3 });
    index.close();

    const reopened = openRouterIndex(path);
    try {
      assert.deepEqual(reopened.position(), { through: 8, count: 3 });
      assert.deepEqual(reopened.following(-1, 10), events);
      assert.deepEqual(reopened.search({ query: "latest", limit: 10 }), [events[2]]);
    } finally {
      reopened.close();
    }
  });
});

test("replaceTail atomically replaces stale tails, truncates empty tails, and appends", async () => {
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
        index.following(-1, 10).map((item) => item.text),
        ["zero", "new one", "new two", "three"],
      );
      assert.deepEqual(index.position(), { through: 3, count: 4 });

      index.replaceTail(1, [event(1, 1, 20, "retry one")], 4);
      assert.deepEqual(
        index.following(-1, 10).map((item) => item.text),
        ["zero", "retry one"],
      );
      assert.deepEqual(index.position(), { through: 4, count: 2 });

      index.replaceTail(1, [], 5);
      assert.deepEqual(
        index.following(-1, 10).map((item) => item.id),
        [0],
      );
      assert.deepEqual(index.position(), { through: 5, count: 1 });
      index.replaceTail(1, [], 6);
      assert.deepEqual(index.position(), { through: 6, count: 1 });

      assert.throws(() => index.replaceTail(1, [event(2, 1, 20, "wrong id")], 7));
      assert.throws(() => index.replaceTail(3, [], 7));
      assert.deepEqual(index.position(), { through: 6, count: 1 });
      assert.equal(index.following(-1, 10)[0]?.text, "zero");
    } finally {
      index.close();
    }
  });
});

test("mixed activity pages by entry without exposing tool calls to recall", () => {
  const index = openRouterIndex(":memory:");
  const prompt = event(0, 1, 10, "Original");
  const reply = event(1, 3, 30, "Checking", { source: "assistant" });
  const tools = [{ id: "call", name: "readFile", preview: "src/a.ts" }];
  const mixed = {
    entryId: 3,
    at: 30,
    source: "tool" as const,
    text: "readFile",
    toolCallId: "call",
    tools,
  };
  const state: MarksState = {
    byEntry: { "3": { user: { text: "Review", references: [] } } },
  };
  try {
    index.replaceTail(0, [prompt, reply], 4, {
      reset: false,
      activity: [
        { entryId: 2, at: 20, source: "task", text: "Background job" },
        mixed,
        { entryId: 4, at: 40, source: "compaction", text: "Compaction" },
      ],
    });
    const markedIndex = marksIndexView(index, state);
    const all = { mode: "all", limit: 2 } as const;
    assert.deepEqual(
      markedIndex
        .tree(all)
        .flat()
        .map((row) => row.text),
      ["Compaction", "Checking"],
    );
    assert.deepEqual(
      markedIndex
        .tree({ ...all, after: 1 })
        .flat()
        .map((row) => row.entryId),
      [2, 3],
    );
    assert.deepEqual(
      markedIndex
        .tree({ ...all, before: 3 })
        .flat()
        .map((row) => row.entryId),
      [2, 1],
    );
    assert.deepEqual(markedIndex.tree({ ...all, query: "readFile" }).flat(), [mixed]);
    assert.deepEqual(markedIndex.tree({ ...all, source: "tool", marked: true }), []);
    assert.deepEqual(markedIndex.tree({ ...all, source: "tool", query: "Review" }), []);
    assert.deepEqual(markedIndex.tree({ ...all, source: "assistant", query: "readFile" }), []);
    assert.equal(markedIndex.tree({ ...all, query: "Review" }).flat()[0]?.text, "Checking");
    assert.deepEqual(markedIndex.tree({ ...all, query: "Review" }).flat()[0]?.marks, [
      { author: "user", text: "Review", references: [] },
    ]);
    assert.deepEqual(
      markedIndex
        .tree({ ...all, from: 12, until: 27 })
        .flat()
        .map((row) => row.entryId),
      [2],
    );
    assert.deepEqual(markedIndex.search({ query: "readFile", limit: 5 }), []);
    assert.equal(markedIndex.calendar("year", {})[0]?.total, 2);
    assert.deepEqual(index.byEntry(3), [reply]);
    assert.deepEqual(index.following(0, 5), [reply]);

    index.replaceTail(0, [event(0, 6, 60, "After reset")], 6, {
      reset: true,
      activity: [],
    });
    assert.deepEqual(
      markedIndex
        .tree(all)
        .flat()
        .map((row) => row.text),
      ["After reset"],
    );
    assert.deepEqual(markedIndex.tree({ ...all, query: "readFile" }), []);
    assert.deepEqual(markedIndex.tree({ mode: "dialogue", marked: true, limit: 5 }), []);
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
  const state: MarksState = {
    byEntry: {
      "3": { user: { text: "赞助前先看", references: [] } },
      "2": { router: { text: "备选颜色", references: [] } },
    },
  };
  const markedIndex = marksIndexView(index, state);
  const found = (query: string) =>
    markedIndex.search({ query, limit: 10 }).map(({ entryId }) => entryId);
  try {
    index.replaceTail(0, [offer, stall, colors], 3);
    assert.deepEqual(found("sponsor  面包店 poster"), [2, 1]);
    assert.deepEqual(found("面包店 green"), []);
    assert.deepEqual(found('"sponsor the poster"'), [1]);
    assert.deepEqual(found("green 赞助"), [3]);
    assert.deepEqual(
      markedIndex.search({ marked: true, limit: 10 }).map((h) => h.entryId),
      [3, 2],
    );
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

test("all view keeps one mixed row per entry with ordered tools and searches tool arguments", () => {
  const index = openRouterIndex(":memory:");
  const prompt = event(0, 1, 10, "Inspect everything");
  const mixedReply = event(1, 3, 30, "Checking the files.", { source: "assistant" });
  const longCommand = `node scripts/verify.mjs ${"--flag=value ".repeat(20)}--tail=UNIQUE-ARGUMENT-TAIL`;
  const tools = [
    { id: "c1", name: "read", preview: "packages/core/src/a.ts:5+12" },
    { id: "c2", name: "bash", preview: `${longCommand.slice(0, 130)}…` },
  ];
  try {
    index.replaceTail(0, [prompt, mixedReply], 4, {
      reset: false,
      activity: [
        {
          entryId: 3,
          at: 30,
          source: "tool",
          text: "read",
          toolCallId: "c1",
          tools: tools.slice(0, 1),
          searchText: "read packages/core/src/a.ts:5+12",
        },
        {
          entryId: 3,
          at: 30,
          source: "tool",
          text: "bash",
          toolCallId: "c2",
          tools: tools.slice(1),
          searchText: `bash ${longCommand}`,
        },
        {
          entryId: 4,
          at: 40,
          source: "tool",
          text: "read",
          toolCallId: "c3",
          tools: [{ id: "c3", name: "read", preview: "other.txt" }],
          searchText: "read other.txt",
        },
      ],
    });

    const all = index.tree({ mode: "all", limit: 10 }).flat();
    assert.equal(all.filter((row) => row.entryId === 3).length, 1);
    const mixed = all.find((row) => row.entryId === 3);
    assert.equal(mixed?.source, "assistant");
    assert.equal(mixed?.text, "Checking the files.");
    assert.deepEqual(mixed?.tools, tools);

    assert.deepEqual(index.tree({ mode: "all", query: "bash packages/core", limit: 10 }), []);
    assert.deepEqual(
      index.tree({ mode: "all", source: "tool", before: 4, limit: 1 }).flat()[0]?.tools,
      tools,
    );
    assert.equal(JSON.stringify(mixed?.tools).includes("UNIQUE-ARGUMENT-TAIL"), false);
    for (const query of [
      "Checking the files",
      "bash",
      "packages/core/src/a.ts",
      "UNIQUE-ARGUMENT-TAIL",
    ]) {
      const hits = index.tree({ mode: "all", query, limit: 10 }).flat();
      assert.equal(hits.length, 1, query);
      assert.equal(hits[0]?.entryId, 3);
      if (query === "Checking the files") assert.deepEqual(hits, [mixedReply]);
      else {
        assert.equal(hits[0]?.source, "tool");
        assert.equal(hits[0]?.tools?.length, 1);
        assert.equal(hits[0]?.tools?.[0]?.id, query.startsWith("packages") ? "c1" : "c2");
        if (query.startsWith("UNIQUE"))
          assert.match(hits[0]?.tools?.[0]?.preview ?? "", /UNIQUE-ARGUMENT-TAIL/);
      }
    }

    assert.deepEqual(
      index
        .tree({ mode: "dialogue", limit: 10 })
        .flat()
        .map((row) => row.entryId),
      [3, 1],
    );
    assert.deepEqual(
      index
        .tree({ mode: "dialogue", source: "user", limit: 10 })
        .flat()
        .map((row) => row.entryId),
      [1],
    );
    assert.deepEqual(index.tree({ mode: "dialogue", marked: true, markedIds: [4], limit: 10 }), []);
    assert.deepEqual(
      index
        .tree({ mode: "all", before: 4, limit: 1 })
        .flat()
        .map((row) => row.entryId),
      [3],
    );
    assert.deepEqual(
      index
        .tree({ mode: "all", from: 35, limit: 10 })
        .flat()
        .map((row) => row.entryId),
      [4],
    );
  } finally {
    index.close();
  }
});
