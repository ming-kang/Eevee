import assert from "node:assert/strict";
import test from "node:test";
import { type ProjectActivitySummary, ProjectId, QuestionId } from "@eevee/protocol";
import type { ProjectsSnapshot } from "../store/projects-store.ts";
import { projectAlerts } from "./labels.ts";

const here = ProjectId.parse("p-12345678-1234-4567-8123-abcdef012345");
const other = ProjectId.parse("p-87654321-1234-4567-8123-abcdef012345");
const another = ProjectId.parse("p-98765432-1234-4567-8123-abcdef012345");
const id = QuestionId.from(8);
function activity(
  projectId: ProjectId,
  patch: Partial<ProjectActivitySummary> = {},
): ProjectActivitySummary {
  return {
    projectId,
    routerActivity: "idle",
    runningTicketCount: 0,
    pendingQuestionCount: 0,
    ...patch,
  };
}
const state: ProjectsSnapshot = {
  projects: [here, other, another].map((id) => ({
    id,
    title: id,
    workspaces: [{ key: "ws-1", binding: 1, path: "/work" }],
    workspaceRevision: 1,
    createdAt: 1,
    updatedAt: 1,
  })),
  summaries: {
    [here]: activity(here, { routerActivity: "failed" }),
    [other]: activity(other, { pendingQuestionCount: 2, latestQuestion: { id, text: "choose" } }),
    [another]: activity(another, { routerActivity: "failed" }),
  },
  unreadable: [],
  loading: false,
};

test("cross-project actions follow the current summary and active project, not reply history", () => {
  assert.deepEqual(projectAlerts(state, here), {
    pending: 2,
    failures: 1,
    alerts: [
      { kind: "question", projectId: other, count: 2, questionId: id, title: other },
      { kind: "failure", projectId: another, title: another },
    ],
  });
  const switched = projectAlerts(state, other);
  assert.equal(switched.pending, 0);
  assert.equal(switched.failures, 2);
  const resolved = activity(other, {
    routerActivity: "running",
    runningTicketCount: 2,
    lastRouterReplyAt: 5,
    lastRouterReply: "done",
    latestQuestion: { id, text: "old" },
  });
  assert.deepEqual(projectAlerts({ ...state, summaries: { [other]: resolved } }, here).alerts, []);
  const both = activity(other, { routerActivity: "failed", pendingQuestionCount: 1 });
  assert.deepEqual(
    projectAlerts({ ...state, summaries: { [other]: both } }, here).alerts.map((item) => item.kind),
    ["question", "failure"],
  );
});

test("missing, unreadable, stale or not yet loaded projects never advertise a destination", () => {
  for (const change of [
    { projects: [], loading: true },
    { summaries: {} },
    { unreadable: [other, another] },
    { streamError: new Error("offline") },
    { error: new Error("list failed") },
  ])
    assert.deepEqual(projectAlerts({ ...state, ...change }, here).alerts, []);
});

test("current project alerts join the menu only when the chat pane is not visible", () => {
  const included = projectAlerts(state, other, true);
  assert.equal(included.pending, 2);
  assert.equal(included.failures, 2);
  assert.ok(included.alerts.some((item) => item.projectId === other && item.kind === "question"));
  assert.ok(included.alerts.some((item) => item.projectId === here && item.kind === "failure"));
  const excluded = projectAlerts(state, other, false);
  assert.ok(!excluded.alerts.some((item) => item.projectId === other));
});
