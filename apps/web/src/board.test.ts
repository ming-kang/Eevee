import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketId, type TicketWorker } from "@eevee/protocol";
import {
  defaultBoardSelection,
  isSplitBoard,
  WORKER_ACTIVITY_LABELS,
  workerActivityState,
} from "./board.ts";
import { translate } from "./i18n-core.ts";

test("workerActivityState maps all five protocol worker states and closedAt", () => {
  const base = { title: "W", id: "w-1" } as unknown as TicketWorker;
  for (const activity of ["queued", "running", "waiting", "idle", "closed"] as const) {
    assert.equal(workerActivityState({ ...base, activity }), activity);
    assert.equal(WORKER_ACTIVITY_LABELS[activity].length > 0, true);
  }
  assert.equal(workerActivityState({ ...base, activity: "idle", closedAt: 5 }), "closed");
  assert.equal(translate("zh-CN", WORKER_ACTIVITY_LABELS.queued), "排队中");
  assert.equal(translate("zh-CN", WORKER_ACTIVITY_LABELS.waiting), "等待回复");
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
