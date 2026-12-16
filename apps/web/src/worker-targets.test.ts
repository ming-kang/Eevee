import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ticket, TicketWorker } from "@eevee/protocol";
import {
  newWorkerDraftKey,
  readDraft,
  routerDraftKey,
  submitDraft,
  ticketDraftKey,
  workerDraftKey,
  writeDraft,
} from "./drafts.ts";
import {
  defaultTicketRecipient,
  ensureTicketMessageSent,
  newWorkerTitle,
  routerTicketMessage,
  selectedTicketWorker,
  stoppableTicketWorker,
  ticketProgressRows,
  ticketStopRequest,
  ticketWorkerReport,
  ticketWorkerTarget,
  workerDisplayName,
  workerSendBlock,
  workerStopRequest,
} from "./worker-targets.ts";

const worker = (
  conversationId: number,
  title: string,
  status: TicketWorker["status"] = "running",
  n = conversationId,
) =>
  ({
    n,
    conversationId,
    title,
    status,
    cwd: "/work",
    startedAt: conversationId,
    updatedAt: conversationId,
  }) as TicketWorker;

const ticket = (workers: TicketWorker[], status: Ticket["status"], recent = 22) =>
  ({
    workers,
    status,
    specVersion: 1,
    run: {
      n: workers.find((item) => item.conversationId === recent)?.n ?? 2,
      conversationId: recent,
    },
    activeTasks: 0,
    revision: 7,
  }) as Ticket;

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
  const fresh = newWorkerDraftKey("project", "tk-1");
  assert.notEqual(a, b);
  assert.notEqual(a, fresh);
  assert.notEqual(a, router);
  assert.notEqual(router, routerDraftKey("project"));
  writeDraft(store, a, {
    text: "A instructions",
    attachments: [{ kind: "inline", name: "a.png", mimeType: "image/png", data: "QQ==" }],
    requestId: "request-a",
  });
  writeDraft(store, b, { text: "B instructions", attachments: [], requestId: "request-b" });
  writeDraft(store, router, { text: "Router direction", attachments: [] });
  writeDraft(store, fresh, { text: "New Worker instructions", attachments: [] });
  assert.equal(readDraft(store, b).text, "B instructions");
  assert.equal(readDraft(store, a).text, "A instructions");
  assert.equal(readDraft(store, a).attachments[0]?.name, "a.png");
  assert.equal(readDraft(store, a).requestId, "request-a");
  assert.equal(readDraft(store, b).requestId, "request-b");
  assert.equal(readDraft(store, router).text, "Router direction");
  assert.equal(readDraft(store, fresh).text, "New Worker instructions");
});

test("concurrent Workers can be started, steered, and stopped independently", () => {
  const a = worker(11, "Input stability", "review", 1);
  const b = worker(22, "Narrow screens", "running", 2);
  const c = worker(33, "Protocol checks", "running", 3);
  const current = ticket([a, b, c], "running", 33);
  assert.deepEqual(defaultTicketRecipient(), { kind: "router" });
  assert.equal(selectedTicketWorker(current.workers, { kind: "worker", conversationId: 11 }), a);
  assert.equal(selectedTicketWorker(current.workers, { kind: "worker", conversationId: 22 }), b);
  assert.equal(selectedTicketWorker(current.workers, { kind: "router" }), undefined);
  assert.equal(
    selectedTicketWorker(current.workers, { kind: "worker", conversationId: 44 }),
    undefined,
  );
  assert.equal(stoppableTicketWorker(current, { kind: "worker", conversationId: 11 }), undefined);
  assert.equal(stoppableTicketWorker(current, { kind: "worker", conversationId: 22 }), b);
  assert.equal(stoppableTicketWorker(current, { kind: "worker", conversationId: 33 }), c);
  assert.equal(workerSendBlock(current, { kind: "new" }), undefined);
  assert.equal(workerSendBlock(current, { kind: "worker", conversationId: 11 }), "worker-ended");
  assert.equal(workerSendBlock(current, { kind: "worker", conversationId: 22 }), undefined);
  assert.equal(workerSendBlock(current, { kind: "worker", conversationId: 33 }), undefined);
  assert.equal(workerSendBlock(current, { kind: "worker", conversationId: 44 }), "missing");
  assert.deepEqual(workerStopRequest(current, { kind: "worker", conversationId: 22 }), {
    status: "stopped",
    conversationId: 22,
    run: 2,
  });
});

test("only running Workers accept messages; missing, stopping, and ended Workers do not", () => {
  const stopping = worker(11, "Stopping", "stopping", 1);
  const idle = worker(22, "Idle", "failed", 2);
  const running = worker(33, "Running", "running", 3);
  const current = ticket([stopping, idle, running], "running", 33);
  assert.equal(workerSendBlock(current, { kind: "router" }), undefined);
  assert.equal(workerSendBlock(current, { kind: "new" }), undefined);
  assert.equal(workerSendBlock(current, { kind: "worker", conversationId: 11 }), "worker-stopping");
  assert.equal(workerSendBlock(current, { kind: "worker", conversationId: 22 }), "worker-ended");
  assert.equal(workerSendBlock(current, { kind: "worker", conversationId: 33 }), undefined);
  const wholeTicket = ticket([stopping, idle, running], "stopping", 33);
  assert.equal(workerSendBlock(wholeTicket, { kind: "router" }), undefined);
  assert.equal(workerSendBlock(wholeTicket, { kind: "new" }), "ticket-stopping");
  assert.equal(
    workerSendBlock(wholeTicket, { kind: "worker", conversationId: 22 }),
    "ticket-stopping",
  );
  assert.equal(workerSendBlock(wholeTicket, { kind: "worker", conversationId: 44 }), "missing");
  assert.deepEqual(ticketStopRequest(current), {
    status: "stopped",
    allWorkers: true,
    expectedRevision: 7,
  });
  assert.equal(ticketStopRequest(wholeTicket), undefined);
});

test("finished and already stopping Workers cannot be stopped again", () => {
  for (const status of ["stopping", "review", "blocked", "failed", "stopped"] as const) {
    const current = ticket([worker(11, "Finished", status, 4)], "running");
    const recipient = { kind: "worker", conversationId: 11 } as const;
    assert.equal(stoppableTicketWorker(current, recipient), undefined);
    assert.equal(workerStopRequest(current, recipient), undefined);
    if (status !== "stopping") assert.equal(workerSendBlock(current, recipient), "worker-ended");
  }
});

test("a stale summary cannot retarget stops or reopen a finished Worker", () => {
  const old = worker(11, "First", "review", 1);
  const stale = ticket([old], "running", 11);
  const recipient = { kind: "worker", conversationId: 11 } as const;
  assert.equal(stoppableTicketWorker(stale, recipient), undefined);
  assert.equal(workerStopRequest(stale, recipient), undefined);
  assert.equal(workerSendBlock(stale, recipient), "worker-ended");
  assert.equal(workerSendBlock(stale, { kind: "new" }), undefined);
});

test("overall details list only active Workers with their own progress or status", () => {
  const a = { ...worker(11, "Input", "review", 1), progress: "A progress" };
  const b = { ...worker(22, "Narrow screens", "running", 2), progress: "B progress" };
  const c = worker(33, "Stopping", "stopping", 3);
  const current = {
    ...ticket([a, b, c], "running", 22),
    specVersion: 2,
    report: {
      text: "A report",
      editedPaths: [],
      entryRef: { conversationId: 11, entryId: 9 },
      at: 10,
      specVersion: 1,
    },
  } as Ticket;
  const progress = [
    { run: 2, conversationId: 22, title: b.title, progress: "B progress" },
    { run: 3, conversationId: 33, title: c.title },
  ];
  const rows = ticketProgressRows(current, progress, { kind: "router" });
  assert.deepEqual(
    rows.map((row) => [row.conversationId, row.status, row.progress]),
    [
      [22, "running", "B progress"],
      [33, "stopping", undefined],
    ],
  );
  assert.equal(workerDisplayName(b), "Worker-22 · Narrow screens");
  const selected = { kind: "worker", conversationId: 22 } as const;
  assert.deepEqual(ticketProgressRows(current, progress, selected), [rows[0]]);
  assert.deepEqual(ticketProgressRows(current, undefined, selected), []);
  const updated = [{ run: 4, conversationId: 33, title: c.title, progress: "Fresh" }];
  assert.deepEqual(ticketProgressRows(current, updated, { kind: "router" }), [
    { ...updated[0], status: "running" },
  ]);
  assert.equal(ticketWorkerReport(current, 11)?.text, "A report");
  assert.equal(ticketWorkerReport(current, 11)?.specVersion, 1);
  assert.equal(ticketWorkerReport(current, 22), undefined);
});

test("whole Ticket stops carry the displayed revision and never reuse a Worker target", () => {
  const current = ticket([worker(11, "A", "running", 1)], "running", 11);
  assert.deepEqual(ticketStopRequest(current), {
    status: "stopped",
    allWorkers: true,
    expectedRevision: 7,
  });
  assert.equal(ticketStopRequest({ ...current, revision: 8 })?.expectedRevision, 8);
  assert.equal(ticketStopRequest({ ...current, status: "review" }), undefined);
  assert.equal(
    ticketStopRequest({ ...current, status: "review", activeTasks: 1 })?.allWorkers,
    true,
  );
  assert.equal(ticketStopRequest({ ...current, status: "stopping", activeTasks: 1 }), undefined);
});

test("dispatch targets preserve send identity and derive a start title from direct instructions", () => {
  assert.deepEqual(ticketWorkerTarget({ kind: "worker", conversationId: 11 }), {
    kind: "send",
    conversationId: 11,
  });
  assert.deepEqual(
    ticketWorkerTarget(
      { kind: "new" },
      "  Fix narrow screens\nKeep protocol unchanged.  ",
      "reviewer",
    ),
    {
      kind: "start",
      title: "Fix narrow screens",
      profile: "reviewer",
    },
  );
  assert.equal(
    newWorkerTitle("\n\n  Fix narrow screens  \nKeep protocol unchanged."),
    "Fix narrow screens",
  );
  assert.equal(newWorkerTitle("   "), "");
  const long = newWorkerTitle("x".repeat(200));
  assert.equal(Array.from(long).length, 80);
  assert.equal(long.endsWith("…"), true);
});

test("a report response keeps the unsent draft and a delivered message does not throw", async () => {
  const store = storage();
  const key = workerDraftKey("project", "tk-1", 11);
  const draft = { text: "Additional instruction", attachments: [] };
  writeDraft(store, key, draft);
  let cleared = false;
  await assert.rejects(
    submitDraft(
      draft,
      async () => {
        ensureTicketMessageSent(
          { reportId: "R-00007" },
          (reportId) => new Error(`Message not sent: ${reportId}`),
        );
      },
      () => {
        cleared = true;
        writeDraft(store, key, { text: "", attachments: [] });
      },
    ),
    /Message not sent: R-00007/,
  );
  assert.equal(cleared, false);
  assert.deepEqual(readDraft(store, key), draft);
  assert.doesNotThrow(() =>
    ensureTicketMessageSent({}, (reportId) => new Error(`Unexpected report: ${reportId}`)),
  );
});

test("Router ticket messages carry a structured ticket reference", () => {
  assert.deepEqual(routerTicketMessage("tk-123", { text: "Change direction", attachments: [] }), {
    text: "Change direction",
    attachments: [],
    ticket: { ticketId: "tk-123" },
  });
});
