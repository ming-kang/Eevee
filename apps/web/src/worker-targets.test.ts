import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ticket, TicketWorker } from "@eevee/protocol";
import { readDraft, routerDraftKey, ticketDraftKey, workerDraftKey, writeDraft } from "./drafts.ts";
import {
  activeTicketWorker,
  defaultTicketRecipient,
  newWorkerAssignment,
  routerTicketMessage,
  selectedTicketWorker,
  stoppableTicketWorker,
  ticketWorkerTarget,
  workerSendBlock,
} from "./worker-targets.ts";

const worker = (conversationId: number, assignment: string, outcome?: TicketWorker["outcome"]) =>
  ({
    n: conversationId,
    conversationId,
    assignment,
    cwd: "/work",
    startedAt: conversationId,
    updatedAt: conversationId,
    ...(outcome ? { outcome } : {}),
  }) as TicketWorker;

const ticket = (workers: TicketWorker[], status: Ticket["status"], recent = 22) =>
  ({ workers, status, run: { n: 2, conversationId: recent } }) as Ticket;

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

test("worker drafts, attachments, and request identity stay isolated across A-B-A switches", () => {
  const store = storage();
  const a = workerDraftKey("project", "tk-1", 11);
  const b = workerDraftKey("project", "tk-1", 22);
  const router = ticketDraftKey("project", "tk-1");
  assert.notEqual(a, b);
  assert.notEqual(a, router);
  assert.notEqual(router, routerDraftKey("project"));
  writeDraft(store, a, {
    text: "A instructions",
    attachments: [{ kind: "inline", name: "a.png", mimeType: "image/png", data: "QQ==" }],
    requestId: "request-a",
  });
  writeDraft(store, b, { text: "B instructions", attachments: [], requestId: "request-b" });
  writeDraft(store, router, { text: "Router direction", attachments: [] });
  assert.equal(readDraft(store, b).text, "B instructions");
  assert.equal(readDraft(store, a).text, "A instructions");
  assert.equal(readDraft(store, a).attachments[0]?.name, "a.png");
  assert.equal(readDraft(store, a).requestId, "request-a");
  assert.equal(readDraft(store, b).requestId, "request-b");
  assert.equal(readDraft(store, router).text, "Router direction");
});

test("worker selection is exact and does not follow the latest run or a newly appearing worker", () => {
  const a = worker(11, "Input stability", "review");
  const b = worker(22, "Narrow screens");
  const current = ticket([a, b], "running");
  assert.deepEqual(defaultTicketRecipient(), { kind: "router" });
  assert.equal(selectedTicketWorker(current.workers, { kind: "worker", conversationId: 11 }), a);
  assert.equal(selectedTicketWorker(current.workers, { kind: "worker", conversationId: 22 }), b);
  assert.equal(selectedTicketWorker(current.workers, { kind: "router" }), undefined);
  assert.equal(
    selectedTicketWorker(current.workers, { kind: "worker", conversationId: 33 }),
    undefined,
  );
  assert.equal(activeTicketWorker(current), b);
  assert.equal(stoppableTicketWorker(current, { kind: "worker", conversationId: 11 }), undefined);
  assert.equal(stoppableTicketWorker(current, { kind: "worker", conversationId: 22 }), b);
  assert.equal(workerSendBlock(current, { kind: "new" }), "active");
  assert.equal(workerSendBlock(current, { kind: "worker", conversationId: 11 }), "active");
  assert.equal(workerSendBlock(current, { kind: "worker", conversationId: 22 }), undefined);
  assert.equal(workerSendBlock(current, { kind: "worker", conversationId: 33 }), "missing");
});

test("a running summary with stale Worker details cannot stop or address the previous Worker", () => {
  const old = worker(11, "First", "review");
  const stale = ticket([old], "running", 11);
  assert.equal(stoppableTicketWorker(stale, { kind: "worker", conversationId: 11 }), undefined);
  assert.equal(workerSendBlock(stale, { kind: "worker", conversationId: 11 }), "active");
  assert.equal(workerSendBlock(stale, { kind: "new" }), "active");
});

test("dispatch targets preserve continue identity and derive a new assignment from direct instructions", () => {
  assert.deepEqual(ticketWorkerTarget({ kind: "worker", conversationId: 11 }), {
    kind: "continue",
    conversationId: 11,
  });
  assert.deepEqual(
    ticketWorkerTarget(
      { kind: "new" },
      "  Fix narrow screens\nKeep protocol unchanged.  ",
      "reviewer",
    ),
    {
      kind: "new",
      assignment: "Fix narrow screens\nKeep protocol unchanged.",
      profile: "reviewer",
    },
  );
  assert.equal(
    newWorkerAssignment("  Fix narrow screens\nKeep protocol unchanged.  "),
    "Fix narrow screens\nKeep protocol unchanged.",
  );
});

test("Router ticket messages carry a structured ticket reference", () => {
  assert.deepEqual(routerTicketMessage("tk-123", { text: "Change direction", attachments: [] }), {
    text: "Change direction",
    attachments: [],
    ticket: { ticketId: "tk-123" },
  });
});
