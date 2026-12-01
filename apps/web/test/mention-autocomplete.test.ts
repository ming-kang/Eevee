import assert from "node:assert/strict";
import { test } from "node:test";
import type { TicketView } from "@eevee/protocol";
import { filterTicketMentions } from "../src/lib/mention-autocomplete.ts";

function makeTicketView(
  id: TicketView["ticket"]["id"],
  title: string,
  status: TicketView["ticket"]["status"],
  updatedAt: number,
): TicketView {
  return {
    ticket: {
      id,
      title,
      body: "",
      todos: [],
      status,
      revision: 1,
      createdAt: updatedAt,
      updatedAt,
    },
    displayStatus: status === "open" ? "active" : status === "draft" ? "draft" : status,
    activeTaskCount: 0,
    tasks: [],
    pendingInboxCount: 0,
  };
}

test("filterTicketMentions filters active/draft tickets by default and matches all on query", () => {
  const tickets: TicketView[] = [
    makeTicketView("ticket-222222", "Old fix", "done", 3),
    makeTicketView("ticket-111111", "Fix login", "open", 2),
    makeTicketView("ticket-333333", "Draft login spec", "draft", 4),
  ];

  const emptyQuery = filterTicketMentions(tickets, "", "all");
  assert.deepEqual(
    emptyQuery.map((t) => t.id),
    ["ticket-333333", "ticket-111111"],
  );

  const searchQuery = filterTicketMentions(tickets, "ticket", "tickets");
  assert.deepEqual(
    searchQuery.map((t) => t.id),
    ["ticket-333333", "ticket-111111", "ticket-222222"],
  );

  const filesOnly = filterTicketMentions(tickets, "login", "files");
  assert.equal(filesOnly.length, 0);
});
