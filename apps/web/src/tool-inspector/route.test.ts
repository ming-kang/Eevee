import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId, TicketId, WorkerId } from "@eevee/protocol";
import type { ProjectRoute } from "../route.ts";
import { linkedEntry } from "../surfaces/chat/locations.ts";
import { sourceJumpRoute } from "./route.ts";

const projectId = ProjectId.parse("p-11111111-1111-4111-8111-111111111111");
const ticketId = TicketId.parse("t-22");
const workerId = WorkerId.parse("w-42");
const router = { kind: "router" } as const;
const worker = { kind: "worker" as const, ticketId, workerId };

test("Router source jump keeps History view and filters while setting panel chat and target entry", () => {
  const route: ProjectRoute = {
    projectId,
    view: "history",
    entry: "16",
    q: "needle",
    marked: "1",
    date: "2026-12-28",
    source: "user",
    mode: "dialogue",
  };
  const next = sourceJumpRoute(route, { owner: router, entryId: 120 });
  assert.deepEqual(next, { ...route, panel: "chat", entry: "120" });
  assert.equal(linkedEntry(next, router), 120);
  assert.equal(route.entry, "16");
  assert.equal(route.panel, undefined);
});

test("Worker source jump targets only the matching Worker session route", () => {
  const route: ProjectRoute = {
    projectId,
    view: "history",
    q: "toolneedle",
    panel: undefined,
  };
  const next = sourceJumpRoute(route, { owner: worker, entryId: 555 });
  assert.deepEqual(next, {
    projectId,
    view: "ticket",
    ticketId,
    workerId,
    panel: undefined,
    entry: "555",
  });
  assert.equal(linkedEntry(next, worker), 555);
  assert.equal(linkedEntry(next, router), undefined);
  assert.equal(
    linkedEntry(next, { kind: "worker", ticketId, workerId: WorkerId.parse("w-43") }),
    undefined,
  );
});
