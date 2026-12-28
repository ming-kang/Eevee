import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeTicket, type Ticket, TicketId, WorkerId } from "@eevee/protocol";
import {
  activeBoardWork,
  ticketState,
  WORKER_ACTIVITY_LABELS,
  workerActivityState,
} from "./board.ts";
import { translate } from "./i18n-core.ts";

test("ticketState reads ticket summary activity rather than worker-only Ticket detail", () => {
  const detail: Ticket = {
    id: TicketId.from(99),
    content: "# Running work\n\nRouter summary paragraph.",
    revision: 4,
    contentUpdatedAt: 1,
    workers: [
      {
        id: WorkerId.from(1),
        title: "Work",
        cwd: ".",
        activity: "running",
        startedAt: 1,
      },
    ],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 2,
  };
  const summary = summarizeTicket(detail);
  assert.equal(ticketState(summary), "running");
  const queued = summarizeTicket({
    ...detail,
    workers: [
      { id: WorkerId.from(2), title: "Queued", cwd: ".", activity: "queued", startedAt: 1 },
    ],
  });
  assert.equal(ticketState(queued), "running");
});

test("active board work reads the summary preview, never a lastWorker reply", () => {
  const detail: Ticket = {
    id: TicketId.from(100),
    content: "# Running\n\nRouter conclusion for progress.",
    revision: 2,
    contentUpdatedAt: 5,
    workers: [
      {
        id: WorkerId.from(2),
        title: "Work",
        cwd: ".",
        activity: "running",
        reply: { entryId: 8, summary: "Worker chatter that disagrees" },
        startedAt: 1,
      },
    ],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 5,
  };
  const work = activeBoardWork([summarizeTicket(detail)], new Set());
  assert.equal(work?.progress, "Router conclusion for progress.");
});

test("a Worker with a reply stays replied in the picker and session header", () => {
  const reply = { entryId: 3, summary: "Done" };
  assert.equal(workerActivityState({ activity: "idle", reply }), "replied");
  assert.equal(workerActivityState({ activity: "running", reply }), "running");
});

test("workerActivityState maps protocol worker states and closedAt without waiting", () => {
  for (const activity of ["queued", "running", "idle", "closed"] as const) {
    assert.equal(workerActivityState({ activity }), activity);
    assert.equal(WORKER_ACTIVITY_LABELS[activity].length > 0, true);
  }
  assert.equal("waiting" in WORKER_ACTIVITY_LABELS, false);
  assert.equal(workerActivityState({ activity: "idle", closedAt: 5 }), "closed");
  assert.equal(translate("zh-CN", WORKER_ACTIVITY_LABELS.queued), "排队中");
});
