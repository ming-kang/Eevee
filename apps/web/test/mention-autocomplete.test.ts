import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoardViewPayload } from "@eevee/protocol";
import { filterBoardMentions } from "../src/lib/mention-autocomplete.ts";

test("filterBoardMentions filters active workers and draft/open tickets respecting scope", () => {
  const board: BoardViewPayload = {
    workers: [
      {
        id: "worker-111111",
        ticketId: "ticket-111111",
        name: "backend",
        cwd: "/repo",
        conversationId: 2,
        createdAt: 1,
        status: "running",
        activeTaskCount: 0,
        tasks: [],
      },
      {
        id: "worker-222222",
        ticketId: "ticket-222222",
        name: "old",
        cwd: "/repo",
        conversationId: 3,
        createdAt: 2,
        closedAt: 3,
        status: "closed",
        activeTaskCount: 0,
        tasks: [],
      },
    ],
    tickets: [
      {
        id: "ticket-222222",
        workerId: "worker-222222",
        title: "Old fix",
        body: "",
        todos: [],
        status: "done",
        createdAt: 2,
        updatedAt: 3,
        closedAt: 3,
      },
      {
        id: "ticket-111111",
        workerId: "worker-111111",
        title: "Fix login",
        body: "",
        todos: [],
        status: "open",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ticket-333333",
        title: "Draft login spec",
        body: "# Spec",
        todos: [],
        status: "draft",
        createdAt: 4,
        updatedAt: 4,
      },
    ],
    questions: [],
  };

  const emptyQuery = filterBoardMentions(board, "", "all");
  assert.deepEqual(
    emptyQuery.workers.map((w) => w.id),
    ["worker-111111"],
  );
  assert.deepEqual(
    emptyQuery.tickets.map((t) => t.id),
    ["ticket-111111", "ticket-333333"],
  );

  const searchQuery = filterBoardMentions(board, "ticket", "tickets");
  assert.deepEqual(
    searchQuery.tickets.map((t) => t.id),
    ["ticket-111111", "ticket-333333", "ticket-222222"],
  );

  const filesOnly = filterBoardMentions(board, "worker", "files");
  assert.equal(filesOnly.workers.length, 0);
  assert.equal(filesOnly.tickets.length, 0);
});
