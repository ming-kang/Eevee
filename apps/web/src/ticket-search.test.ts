import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketId, type TicketSummary, TodoId, WorkerId } from "@eevee/protocol";
import {
  appendMatches,
  forgetDeletedMatches,
  highlightParts,
  matchSelection,
  visibleSearch,
} from "./ticket-search-core.ts";

const row = (serial: number) =>
  ({ id: TicketId.from(serial), title: `Ticket ${serial}` }) as TicketSummary;
const result = (query: string, ...serials: number[]) => ({
  query,
  tickets: serials.map(row),
  matches: [],
  more: false,
});

test("server matches follow the local ones in place; only an exact number jumps to the top", () => {
  const ids = (query: string, shown: number[], found: number[]) =>
    appendMatches(shown.map(row), found.map(row), query, ({ id }) => id).map(({ id }) => id);
  assert.deepEqual(ids("ticket", [9, 4], [4, 2, 9, 1]), ["t-9", "t-4", "t-2", "t-1"]);
  assert.deepEqual(ids("t-1", [12, 10], [1, 12, 3]), ["t-1", "t-12", "t-10", "t-3"]);
  assert.deepEqual(ids("1", [], [3, 1]), ["t-1", "t-3"]);
});

test("a match opens where its words are, with the words marked", () => {
  const ticketId = TicketId.from(3);
  const todoId = TodoId.from(2);
  const workerId = WorkerId.from(9);
  assert.deepEqual(matchSelection({ ticketId, where: "todo", todoId, text: "" }), {
    id: ticketId,
    todoId,
  });
  assert.deepEqual(matchSelection({ ticketId, where: "worker", workerId, text: "" }), {
    id: ticketId,
    section: "workers",
  });
  assert.deepEqual(matchSelection({ ticketId, where: "delivery", text: "" }), { id: ticketId });
  assert.deepEqual(
    highlightParts("Retry C++ retries", "c++ RETR")
      .filter(({ hit }) => hit)
      .map(({ text }) => text),
    ["Retr", "C++", "retr"],
  );
  assert.deepEqual(highlightParts("plain", " "), [{ text: "plain", hit: false }]);
});

test("earlier results stay while a query narrows and go when it changes", () => {
  const held = result("post", 1);
  assert.equal(visibleSearch(held, "postgres"), held);
  assert.equal(visibleSearch(held, "pos"), undefined);
  assert.equal(visibleSearch(held, ""), undefined);
  assert.equal(visibleSearch(undefined, "post"), undefined);
});

test("a Ticket deleted during a search leaves its results", () => {
  const change = {
    previousSeq: 1,
    seq: 2,
    tickets: [],
    removedTicketIds: [TicketId.from(2)],
    questions: [],
    timelines: [],
    results: [],
    routerTasks: false,
  };
  const held = result("a", 1, 2);
  assert.deepEqual(forgetDeletedMatches(held, { type: "change", change })?.tickets, [row(1)]);
  const other = { ...change, removedTicketIds: [TicketId.from(7)] };
  assert.equal(forgetDeletedMatches(held, { type: "change", change: other }), held);
});
