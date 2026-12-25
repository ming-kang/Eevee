import assert from "node:assert/strict";
import { test } from "node:test";
import type { TicketWorker } from "@eevee/protocol";
import { WORKER_ACTIVITY_LABELS, workerActivityState } from "./board.ts";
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
