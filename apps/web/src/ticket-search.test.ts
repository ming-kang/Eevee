import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketId, type TicketSummary, WorkerId } from "@eevee/protocol";
import {
  appendMatches,
  highlightParts,
  matchSelection,
  mergeTicketHits,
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
  const workerId = WorkerId.from(9);
  assert.deepEqual(matchSelection({ ticketId, where: "worker", workerId, text: "" }), {
    id: ticketId,
    workerId,
  });
  assert.deepEqual(matchSelection({ ticketId, where: "content", text: "" }), { id: ticketId });
  assert.deepEqual(matchSelection({ ticketId, where: "question", text: "" }), { id: ticketId });
  assert.deepEqual(
    highlightParts("Retry C++ retries", "c++ RETR")
      .filter(({ hit }) => hit)
      .map(({ text }) => text),
    ["Retr", "C++", "retr"],
  );
  assert.deepEqual(highlightParts("plain", " "), [{ text: "plain", hit: false }]);
});

test("merging local and server matches keeps server hit sources and live summaries", () => {
  const id3 = TicketId.from(3);
  const id5 = TicketId.from(5);
  const localTitleOnly = { ticket: row(3) };
  const localHit = {
    ticket: row(5),
    match: { ticketId: id5, where: "content" as const, text: "preview match" },
  };
  const serverContent = {
    ticket: { ...row(3), title: "Server copy" },
    match: { ticketId: id3, where: "content" as const, text: "full body match" },
  };
  const serverWorker = {
    ticket: row(5),
    match: {
      ticketId: id5,
      where: "worker" as const,
      text: "worker match",
      workerId: WorkerId.from(2),
    },
  };
  const merged = mergeTicketHits(
    [localTitleOnly, localHit],
    [serverContent, serverWorker],
    "match",
    (ticket) => ticket.id,
  );
  assert.deepEqual(
    merged.map((hit) => [hit.ticket.title, hit.match?.text]),
    [
      ["Ticket 3", "full body match"],
      ["Ticket 5", "worker match"],
    ],
  );
  assert.deepEqual(
    mergeTicketHits([], [serverContent], "t-3", (ticket) => ticket.id).map((hit) => hit.ticket.id),
    [id3],
  );
});

test("earlier results stay while a query narrows and go when it changes", () => {
  const held = result("post", 1);
  assert.equal(visibleSearch(held, "postgres"), held);
  assert.equal(visibleSearch(held, "pos"), undefined);
  assert.equal(visibleSearch(held, ""), undefined);
  assert.equal(visibleSearch(undefined, "post"), undefined);
});
