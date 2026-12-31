import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  getCurrentTools,
  type Message,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type EntryId,
  type EntryRecord,
  ResetEntry,
  ROOT_CONVERSATION_ID,
  ToolResultEntry,
  UserEntry,
} from "@earendil-works/pi-durable";
import {
  estimateTokens,
  QuestionId,
  ROUTER_HISTORY_SOURCES,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import { NoticeEntry, RouterDispatchEntry } from "../src/docs.ts";
import { resourceLines } from "../src/extensions/open-records.ts";
import { browseHistory, listExchanges } from "../src/history/browse.ts";
import { searchPreview } from "../src/history/excerpt.ts";
import { projectExchanges } from "../src/history/projection.ts";
import { readRange } from "../src/history/read.ts";
import {
  eventHeader,
  eventText,
  type RouterHistoryEvent,
  type RouterHistoryIndex,
} from "../src/history/records.ts";

import { fauxResponses, lastNonSystem, messageText, openTestProject } from "./project-fixture.ts";

const now = Date.parse("2026-12-14T12:00:00Z");
const ticketId = TicketId.from(1);
const user = (content: string): Message => ({ role: "user", content, timestamp: now });
const result = (
  toolCallId: string,
  text: string,
  isError = false,
  toolName = "ticket",
): Message => ({
  role: "toolResult",
  toolName,
  toolCallId,
  content: [fauxText(text)],
  isError,
  timestamp: now,
});

test("the six exchange types preserve attribution without tool noise, failed dispatches or private reasoning", () => {
  const entries: EntryRecord[] = [];
  let id = 0;
  const send = (kind: string, message: Message, data?: EntryRecord["data"]) => {
    entries.push({
      id: ++id as EntryId,
      conversationId: ROOT_CONVERSATION_ID,
      kind,
      model: [message],
      data,
    });
  };
  send(UserEntry.kind, user("Check the layout.\nKeep the sidebar."));
  send(
    AssistantEntry.kind,
    fauxAssistantMessage(
      [
        fauxThinking("irrelevant"),
        fauxText("I will check."),
        fauxText("Both pages."),
        fauxToolCall(
          "worker",
          {
            action: "start",
            profile: "Balanced",
            ticketId,
            title: "Wrong",
            prompt: "wrong",
          },
          { id: "failed" },
        ),
      ],
      { stopReason: "toolUse" },
    ),
  );
  send(ToolResultEntry.kind, result("failed", "error details", true, "worker"));
  send(
    AssistantEntry.kind,
    fauxAssistantMessage(
      [
        fauxText("Handing it off."),
        fauxToolCall(
          "worker",
          {
            action: "start",
            profile: "Balanced",
            ticketId,
            title: "Toolbar",
            prompt: "Inspect the toolbar",
          },
          { id: "ok" },
        ),
      ],
      { stopReason: "toolUse" },
    ),
  );
  entries.push({
    id: ++id as EntryId,
    conversationId: ROOT_CONVERSATION_ID,
    kind: RouterDispatchEntry.kind,
    data: {
      ticketId,
      workerId: WorkerId.from(2),
      text: "Inspect the toolbar",
      at: now,
    },
  });
  send(ToolResultEntry.kind, result("ok", "tool output", false, "worker"));
  send(NoticeEntry.kind, user("Router-facing prompt"), {
    type: "ticket_message",
    body: "Which screen?",
    workerId: WorkerId.from(2),
    ticketId,
  });
  send(NoticeEntry.kind, user("Small screens"), {
    type: "question_answered",
    questionId: QuestionId.from(1),
    questions: ["Which layouts?"],
    answers: ["Small screens"],
  });
  send(NoticeEntry.kind, user("One model message covering both worker replies"), {
    type: "worker_replies",
    replies: [
      {
        title: "A",
        body: "first",
        editedPaths: [],
        ticketId,
        status: "replied",
        workerId: WorkerId.from(2),
        answerEntryId: 40,
      },
      {
        title: "B",
        body: "second",
        editedPaths: [],
        ticketId: TicketId.from(2),
        status: "replied",
        workerId: WorkerId.from(3),
      },
    ],
  });
  const events = entries.flatMap(projectExchanges);
  assert.deepEqual(
    events.map((event) => [event.source, event.text]),
    [
      ["user", "Check the layout.\nKeep the sidebar."],
      ["assistant", "I will check.\nBoth pages."],
      ["assistant", "Handing it off."],
      ["dispatch", "Inspect the toolbar"],
      ["worker", "Which screen?"],
      ["question", "Small screens"],
      ["reply", "first"],
      ["reply", "second"],
    ],
  );
  assert.deepEqual(
    events.slice(1, 3).map((e) => e.entryId),
    [2, 4],
  );
  assert.equal(events[3]?.ticketId, ticketId);
  assert.deepEqual(
    events.slice(3, 5).map((event) => event.workerId),
    [WorkerId.from(2), WorkerId.from(2)],
  );
  assert.equal(events[6]?.reply?.answerEntryId, 40);
  assert.equal(events[7]?.reply?.answerEntryId, undefined);
  for (const event of events.slice(6)) {
    const header = eventHeader({ id: 0, ...event });
    assert.doesNotMatch(header, /eevee:w-\d+\/report|eevee:w-\d+\/result/);
  }
  assert.ok(events[6]);
  assert.match(eventText({ ...events[6], id: 6 }), /eevee:w-2\/m-40/);
});

test("a worker knock carrying replies keeps the knock and each reply independently addressable", async () => {
  const entry: EntryRecord = {
    id: 9 as EntryId,
    conversationId: ROOT_CONVERSATION_ID,
    kind: NoticeEntry.kind,
    model: [user("expanded model text")],
    data: {
      type: "ticket_message",
      ticketId,
      workerId: WorkerId.from(2),
      body: "API is ready; check the knock.",
      replies: [
        {
          title: "Frontend A",
          body: "Frontend wired up.",
          editedPaths: [],
          ticketId,
          status: "replied",
          workerId: WorkerId.from(3),
          answerEntryId: 51,
        },
        {
          title: "Frontend B",
          body: "",
          editedPaths: [],
          ticketId,
          status: "failed",
          workerId: WorkerId.from(4),
          answerEntryId: 52,
        },
      ],
    },
  };
  const events = projectExchanges(entry);
  assert.deepEqual(
    events.map((event) => [event.source, event.workerId, event.ticketId, event.text]),
    [
      ["worker", WorkerId.from(2), ticketId, "API is ready; check the knock."],
      ["reply", WorkerId.from(3), ticketId, "Frontend wired up."],
      ["reply", WorkerId.from(4), ticketId, "failed"],
    ],
  );
  const endTurnOnly: EntryRecord = {
    id: 10 as EntryId,
    conversationId: ROOT_CONVERSATION_ID,
    kind: AssistantEntry.kind,
    model: [
      fauxAssistantMessage([fauxToolCall("end_turn", {})], {
        stopReason: "toolUse",
        timestamp: now,
      }),
    ],
  };
  assert.deepEqual(projectExchanges(endTurnOnly), []);

  const [knockEvent, firstReply] = events;
  assert.ok(knockEvent && firstReply);
  assert.match(eventText({ ...firstReply, id: 0 }), /eevee:w-3\/m-51/);
  assert.doesNotMatch(eventText({ ...knockEvent, id: 0 }), /eevee:w-/);

  const base = {
    id: entry.id,
    conversationId: ROOT_CONVERSATION_ID,
    kind: entry.kind,
    data: entry.data,
    model: entry.model,
  };
  const reader = {
    latestHeadMarker: async () => undefined,
    scanEntries: async (query: { order?: string }) => ({
      items: query.order === "descending" ? [] : [base],
      next: undefined,
    }),
  } as never;
  const result = await readRange(reader, "m-9", 0, 0);
  assert.match(result.text, /API is ready; check the knock\./);
  assert.match(result.text, /Frontend wired up\./);
  assert.match(result.text, /eevee:w-3\/m-51/);
  assert.deepEqual(
    result.details.rows.map((row) => [row.source, row.workerId, row.answerEntryId]),
    [
      ["worker", WorkerId.from(2), undefined],
      ["reply", WorkerId.from(3), 51],
      ["reply", WorkerId.from(4), 52],
    ],
  );
});

test("history headers identify image-only messages without reinterpreting literal text", () => {
  const user = { id: 0, entryId: 3, at: now, source: "user" as const, text: "[image]" };
  assert.doesNotMatch(eventHeader(user), /images:/);
  assert.match(eventText({ ...user, text: "", imageCount: 2 }), /\[images: 2\]/);
});

test("Router open reports unavailable message history when the index is disabled", async (t) => {
  let tools: string[] = [];
  const results: string[] = [];
  const fixture = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user") {
        tools = getCurrentTools(ctx.messages).map((tool) => tool.name);
        return fauxAssistantMessage(
          [fauxToolCall("open", { ref: messageText(last), offset: 2, limit: 1 })],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult") results.push(messageText(last));
      return fauxAssistantMessage("Done.");
    }),
  });
  t.after(() => fixture.close());
  const { project } = fixture;
  await project.router.send("eevee:m-1");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.ok(tools.includes("open") && !tools.includes("history"));
  assert.match(results[0] ?? "", /History is unavailable/);
});

test("message reads are line-based and bounded, with character paging for an oversized line", () => {
  const ref = "eevee:m-23";
  const page = resourceLines("before\noriginal\nafter", { ref, offset: 2, limit: 1 });
  assert.equal(page.output[0]?.text, "original");
  assert.deepEqual(page.structuredOutput, {
    text: "original",
    truncated: true,
    next: { ref, offset: 3 },
  });
  assert.match(page.diagnostics[0]?.message ?? "", /offset=3/);
  assert.throws(() => resourceLines("line", { ref, offset: 2 }), /beyond end/);
  const long = resourceLines("界".repeat(20_000), { ref }, "Use history read.");
  assert.equal(long.structuredOutput.truncated, true);
  assert.match(long.structuredOutput.notice ?? "", /history read/);
  assert.equal(long.structuredOutput.text, "界".repeat(Math.floor((50 * 1024) / 3)));
  assert.match(long.diagnostics[0]?.message ?? "", /history read/);
});

test("character paging keeps the message address and never splits a Unicode character", async () => {
  const event: RouterHistoryEvent = { id: 0, source: "user", entryId: 27, at: now, text: "" };
  const header = eventHeader(event);
  const text = `${"a".repeat(15_999 - header.length)}🚀 end`;
  const reader = eventReader([{ entryId: 27, source: "user", text }]);
  const { text: first } = await readRange(reader, "eevee:m-27", 0, 0);
  assert.ok(first.isWellFormed());
  const continuation = /\n\[Continue with range=(m-27) offset=(\d+)\]$/.exec(first);
  assert.ok(continuation?.[1]);
  const { text: second, details } = await readRange(
    reader,
    continuation[1],
    0,
    Number(continuation[2]),
  );
  assert.equal(first.slice(0, continuation.index) + second, header + text);
  assert.equal(details.rows[0]?.preview, "🚀 end");
});

function eventReader(
  events: readonly Pick<RouterHistoryEvent, "entryId" | "source" | "text">[],
  reset?: number,
) {
  const byId = Map.groupBy(events, (event) => event.entryId);
  const records = [...byId.entries()].map(([id, group]): EntryRecord => {
    const first = group[0];
    const source = first?.source ?? "user";
    const base = {
      id: id as EntryId,
      conversationId: ROOT_CONVERSATION_ID,
    };
    if (source === "reply") {
      return {
        ...base,
        kind: NoticeEntry.kind,
        model: [user("notice")],
        data: {
          type: "worker_replies",
          replies: group.map((item) => ({
            title: "T",
            body: item.text,
            editedPaths: [],
            ticketId,
            status: "replied",
            workerId: WorkerId.from(2),
          })),
        },
      } as EntryRecord;
    }
    if (source === "assistant") {
      return {
        ...base,
        kind: AssistantEntry.kind,
        model: [fauxAssistantMessage(first?.text ?? "", { timestamp: now })],
      } as EntryRecord;
    }
    return {
      ...base,
      kind: UserEntry.kind,
      model: [user(first?.text ?? "")],
    } as EntryRecord;
  });
  return {
    latestHeadMarker: async () => reset && { id: reset, head: reset, kind: ResetEntry.kind },
    scanEntries: async (
      query: { minEntryId?: number; maxEntryId?: number; order?: string },
      limit: number,
      cursor?: Readonly<Record<string, unknown>>,
    ) => {
      const after = cursor?.after as number | undefined;
      const descending = query.order === "descending";
      const filtered = records.filter(
        (entry) =>
          (query.minEntryId === undefined || entry.id >= query.minEntryId) &&
          (query.maxEntryId === undefined || entry.id <= query.maxEntryId) &&
          (after === undefined || (descending ? entry.id < after : entry.id > after)),
      );
      filtered.sort((a, b) => (descending ? b.id - a.id : a.id - b.id));
      const items = filtered.slice(0, limit);
      const last = items.at(-1);
      return {
        items,
        next:
          last && filtered.length > limit
            ? { after: last.id, order: query.order ?? "ascending" }
            : undefined,
      };
    },
  } as never;
}

test("history reads address messages by their own number, alone or as a range", async () => {
  const index = eventReader([
    { entryId: 12, source: "user", text: "Pick a color" },
    { entryId: 16, source: "assistant", text: "Two options" },
    { entryId: 17, source: "user", text: "The second" },
    { entryId: 21, source: "reply", text: "Worker findings" },
    { entryId: 21, source: "reply", text: "More findings" },
  ]);
  const read = async (range: string, around = 0) => (await readRange(index, range, around, 0)).text;
  const pair = await read("eevee:m-16..eevee:m-17");
  assert.match(
    pair,
    /^\[eevee:m-16 .* assistant\]\nTwo options\n\n\[eevee:m-17 .* user\]\nThe second$/,
  );
  for (const range of ["m-16..m-17", "eevee:m-16..m-17", "16..17", "m-15..m-20"])
    assert.equal(await read(range), pair);
  assert.match(await read("m-21"), /^\[m-21 .*\]\nWorker findings\n\n\[m-21 .*\]\nMore findings$/);
  assert.match(await read("m-16", 1), /Pick a color[\s\S]*Two options[\s\S]*The second$/);
  await assert.rejects(read("m-14"), /Nothing at m-14\. Nearest: m-12 and m-16\./);
  await assert.rejects(read("m-99"), /Nothing at m-99\. Nearest: m-21\./);
  await assert.rejects(read("m-17..m-16"), /start at its earliest/);
  await assert.rejects(read("yesterday"), /such as m-42/);
});

test("a shortened page of multiple replies does not expose a reply on the next page", async () => {
  const index = eventReader([
    { entryId: 7, source: "reply", text: "long reply".repeat(2_000) },
    { entryId: 7, source: "reply", text: "not on this page" },
  ]);
  const page = await readRange(index, "m-7", 0, 0);
  assert.doesNotMatch(page.text, /not on this page/);
  assert.equal(page.details.rows.length, 1);
});

test("history range reads stop at the reset boundary", async () => {
  const index = eventReader(
    [
      { entryId: 12, source: "user", text: "Before reset" },
      { entryId: 16, source: "user", text: "Still before" },
      { entryId: 17, source: "user", text: "After reset" },
    ],
    16,
  );
  const { text, details } = await readRange(index, "m-12..m-17", 0, 0);
  assert.deepEqual(
    details.rows.map((row) => row.entryId),
    [17],
  );
  assert.equal(text.includes("Before reset"), false);
  assert.equal(text.includes("Still before"), false);
  assert.match(text, /After reset/);
});

test("nearby exchanges give way to the requested message, the farthest first", async () => {
  const essay = (name: string) => `${name} ${"字".repeat(9000)} ${name} ending`;
  const index = eventReader([
    { entryId: 1, source: "user", text: "Earlier question" },
    { entryId: 2, source: "assistant", text: essay("before") },
    { entryId: 3, source: "user", text: "Explain book repair" },
    { entryId: 4, source: "assistant", text: essay("after") },
  ]);
  const { text } = await readRange(index, "m-3", 2, 0);
  assert.match(text, /Earlier question/);
  assert.match(text, /before 字+… \[\+\d+ characters: range=m-2\]/);
  assert.match(text, /Explain book repair[\s\S]*after ending$/);
});

test("search shows the matching passage without losing the speaker, Ticket or original spelling", () => {
  const text = `开头${"İ".repeat(500)}前因🌟 CAFÉ 后果${"🚀".repeat(1100)}结尾`;
  const hit = {
    id: 42,
    entryId: 43,
    at: now,
    text,
    source: "reply" as const,
    ticketId,
    workerId: WorkerId.from(2),
    reply: { status: "replied" as const, workerId: WorkerId.from(2), answerEntryId: 40 },
  };
  const preview = searchPreview(hit, "café");
  assert.match(
    preview,
    /^\[m-43 .* reply t-1 Worker w-2 eevee:w-2\/m-40]\n….*前因🌟 CAFÉ 后果.*…$/,
  );
  assert.doesNotMatch(preview, /\/report|\/result/);
  assert.ok(preview.isWellFormed());
  assert.ok(estimateTokens(preview) <= 200);
});

test("history results keep only the returned page with exact targets, separate quotes and image counts", () => {
  const text = `<annotations>\n{"excerpt":"大纲原文"}\n</annotations>\n\n${"早期".repeat(300)}大纲应该靠右`;
  const index = {
    search: () => [
      { id: 6, entryId: 15, source: "user", text, at: now, imageCount: 2 },
      { id: 5, entryId: 12, source: "user", text: "", at: now, imageCount: 1 },
      { id: 4, entryId: 11, source: "user", text: "Not on this page", at: now },
    ],
  } as unknown as RouterHistoryIndex;
  const page = listExchanges(index, { limit: 2, query: "大纲" });
  assert.match(page.text, /cursor=5/);
  assert.deepEqual(
    page.details.rows.map((row) => row.entryId),
    [15, 12],
  );
  const [first, second] = page.details.rows;
  assert.equal(first?.quote, "大纲原文");
  assert.match(first?.preview ?? "", /^….{1,120}大纲应该靠右$/);
  assert.equal(first?.imageCount, 2);
  assert.equal(second?.preview, "");
  assert.equal(second?.imageCount, 1);
  assert.doesNotMatch(JSON.stringify(page.details), /cursor|annotations|Not on this page/);
});

test("calendar summaries count raw replies without calling them reports", () => {
  assert.ok(ROUTER_HISTORY_SOURCES.includes("reply"));
  assert.ok(!(ROUTER_HISTORY_SOURCES as readonly string[]).includes("report"));
  const index = {
    calendar: () => [
      { date: "2026-12-14", total: 3, users: 1, replies: 2, firstUser: "Check the layout" },
    ],
  } as unknown as RouterHistoryIndex;
  const { text: summary } = browseHistory(index, "2026-12", { limit: 10, source: "reply" });
  assert.match(summary, /2026-12-14 {2}3 events \(1 user, 2 replies\) \| Check the layout/);
  assert.doesNotMatch(summary, /report/i);
});

test("router history index syncs lazily on dirty entries and shares clean reads", async (t) => {
  let positionReads = 0;
  const index = {
    position: () => {
      positionReads++;
      return { through: 0, count: 0 };
    },
    replaceTail: () => {},
    byEntry: () => [],
    following: () => [],
    calendar: () => [],
    search: () => [],
    treeDays: () => [],
    tree: () => [],
    turns: () => undefined,
    close: () => {},
  } satisfies RouterHistoryIndex;
  const fixture = await openTestProject({
    project: { openRouterIndex: () => index },
    responses: fauxResponses(() => fauxAssistantMessage("ok")),
  });
  t.after(() => fixture.close());
  await fixture.project.router.tree();
  await fixture.project.router.tree();
  assert.equal(positionReads, 1);

  await fixture.project.harness.commit(
    (tx) =>
      tx.appendEntry(UserEntry, ROOT_CONVERSATION_ID, {
        model: [{ role: "user", content: "dirty", timestamp: Date.now() }],
      }),
    BACKGROUND_CONTEXT,
  );
  await fixture.project.router.tree();
  assert.equal(positionReads, 2);
  await fixture.project.router.tree();
  assert.equal(positionReads, 2);
});

test("history reads wait for a sync another waiting read started", async (t) => {
  let through = 0;
  let duringSync: (() => void) | undefined;
  const index = {
    position: () => ({ through, count: 0 }),
    replaceTail: (_start, _events, last) => {
      through = last;
      duringSync?.();
      duringSync = undefined;
    },
    byEntry: () => [],
    following: () => [],
    calendar: () => [],
    search: () => [],
    treeDays: () => [],
    tree: () => [],
    turns: () => undefined,
    close: () => {},
  } satisfies RouterHistoryIndex;
  const fixture = await openTestProject({
    project: { openRouterIndex: () => index },
    responses: fauxResponses(() => fauxAssistantMessage("ok")),
  });
  t.after(() => fixture.close());
  const { harness, router } = fixture.project;
  const appendPages = () =>
    harness.commit(async (tx) => {
      let id = 0;
      for (let i = 0; i < 600; i++) {
        const entry = await tx.appendEntry(UserEntry, ROOT_CONVERSATION_ID, {
          model: [{ role: "user", content: "late", timestamp: now }],
        });
        id = entry.id;
      }
      return id;
    }, BACKGROUND_CONTEXT);

  const reads = Promise.withResolvers<void>();
  duringSync = () => {
    void appendPages()
      .then((last) =>
        Promise.all(
          Array.from({ length: 3 }, async () => {
            await router.tree();
            assert.ok(through >= last, `read saw ${through}, expected at least ${last}`);
          }),
        ),
      )
      .then(() => reads.resolve(), reads.reject);
  };
  await appendPages();
  await router.tree();
  await reads.promise;
});
