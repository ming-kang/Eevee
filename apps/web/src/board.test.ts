import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ticket } from "@eevee/protocol";
import {
  activeBoardWork,
  isClosedTicket,
  resolveBoardSelection,
  ticketNoticeSelection,
} from "./board.ts";

const ticket: Ticket = {
  id: "tk-demo0001",
  title: "Verify exports",
  body: "Compare against the reference.",
  todos: [],
  progress: "Checking dates",
  status: "running",
  activeTasks: 0,
  failedTasks: 0,
  createdAt: 1,
  updatedAt: 3,
  revision: 1,
};

test("a ticket selection resolves to the ticket while it exists", () => {
  const selection = { kind: "ticket", id: ticket.id } as const;
  assert.deepEqual(resolveBoardSelection(selection, [ticket]), { ticket });
  assert.equal(resolveBoardSelection(selection, []), undefined);
});

test("a ticket report notice opens its ticket", () => {
  assert.deepEqual(ticketNoticeSelection(ticket.id, [ticket]), { kind: "ticket", id: ticket.id });
  assert.equal(ticketNoticeSelection("tk-missing01", [ticket]), undefined);
});

test("the Router strip counts running and stopping tickets and opens the latest one", () => {
  const older: Ticket = { ...ticket, id: "tk-demo0002", status: "stopping", updatedAt: 2 };
  const review: Ticket = { ...ticket, id: "tk-demo0003", status: "review", updatedAt: 9 };
  assert.deepEqual(activeBoardWork([older, ticket, review]), {
    count: 2,
    selection: { kind: "ticket", id: ticket.id },
    title: ticket.title,
    progress: ticket.progress,
  });
  assert.equal(activeBoardWork([review]), undefined);
});

test("only stopped and done tickets count as closed", () => {
  const statuses: Ticket["status"][] = [
    "draft",
    "running",
    "stopping",
    "review",
    "blocked",
    "failed",
    "stopped",
    "done",
  ];
  assert.deepEqual(
    statuses.filter((status) => isClosedTicket({ status })),
    ["stopped", "done"],
  );
});
