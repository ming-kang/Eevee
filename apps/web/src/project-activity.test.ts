import assert from "node:assert/strict";
import { test } from "node:test";
import { hasOtherPendingInbox, updateProjectActivity } from "./project-activity.ts";

test("project switcher only signals pending Inbox items in listed, inactive projects", () => {
  const summary = {
    projectId: "active",
    routerActivity: "idle" as const,
    runningWorkerCount: 2,
    pendingInboxCount: 1,
    failedCount: 0,
  };
  const projects = [{ id: "active" }, { id: "other" }];
  const initial = updateProjectActivity({}, { type: "snapshot", summaries: { active: summary } });
  assert.equal(hasOtherPendingInbox(initial, projects, "active"), false);
  const updated = updateProjectActivity(initial, {
    type: "summary",
    projectId: "other",
    summary: { ...summary, projectId: "other" },
  });
  assert.equal(hasOtherPendingInbox(updated, projects, "active"), true);
  assert.equal(hasOtherPendingInbox(updated, [{ id: "active" }], "active"), false);
  const removed = updateProjectActivity(updated, { type: "removed", projectId: "other" });
  assert.deepEqual(removed, initial);
});
