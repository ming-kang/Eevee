import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeTicket, type Ticket, TicketId, WorkerId } from "@eevee/protocol";
import {
  defaultBoardSelection,
  isSplitBoard,
  ticketState,
  WORKER_ACTIVITY_LABELS,
  workerActivityState,
} from "./board.ts";
import { translate } from "./i18n-core.ts";

test("ticketState reads ticket summary activity rather than worker-only Ticket detail", () => {
  const detail: Ticket = {
    id: TicketId.from(99),
    content: "# Running work",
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

test("the default Ticket stays put when it closes and changes only once it is gone", () => {
  const [first, second, third] = [1, 2, 3].map((serial) => ({ id: TicketId.from(serial) }));
  assert.ok(first && second && third);
  const closedFirst = [{ ...first, closedAt: 1 }, second, third];
  assert.deepEqual(defaultBoardSelection([first, second], []), first);
  assert.deepEqual(defaultBoardSelection(closedFirst, []), second);
  assert.deepEqual(defaultBoardSelection(closedFirst, [undefined, first]), first);
  assert.deepEqual(defaultBoardSelection(closedFirst, [third, first]), third);
  assert.deepEqual(defaultBoardSelection([second, third], [undefined, first]), second);
  assert.equal(defaultBoardSelection([{ ...first, closedAt: 1 }], []), undefined);
});

test("the Board splits at the same width as its styles for any root font size", () => {
  assert.equal(isSplitBoard(704, 16), true);
  assert.equal(isSplitBoard(703, 16), false);
  assert.equal(isSplitBoard(704, 20), false);
  assert.equal(isSplitBoard(880, 20), true);
});
