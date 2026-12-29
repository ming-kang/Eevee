import assert from "node:assert/strict";
import test from "node:test";
import { type ProjectActivitySummary, ProjectId, QuestionId } from "@eevee/protocol";
import { activityTarget, changes, channel } from "./activity.ts";

const projectId = ProjectId.parse("p-12345678-1234-4567-8123-abcdef012345");
const other = ProjectId.parse("p-87654321-1234-4567-8123-abcdef012345");
function snapshot(patch: Partial<ProjectActivitySummary> = {}) {
  return {
    [projectId]: {
      projectId,
      routerActivity: "idle" as const,
      runningTicketCount: 0,
      pendingQuestionCount: 0,
      ...patch,
    },
  };
}

test("baseline, unrelated changes, removals and older pending questions stay silent", () => {
  const first = snapshot({
    routerActivity: "failed",
    pendingQuestionCount: 2,
    latestQuestion: { id: QuestionId.from(8), text: "New" },
    lastRouterReplyAt: 123,
  });
  assert.deepEqual(changes({}, first), []);
  assert.deepEqual(changes(first, first), []);
  assert.deepEqual(changes(first, {}), []);
  assert.deepEqual(
    changes(
      first,
      snapshot({
        runningTicketCount: 1,
        pendingQuestionCount: 1,
        latestQuestion: { id: QuestionId.from(2), text: "Older" },
      }),
    ),
    [],
  );
});

test("a new question takes precedence over the accompanying reply even when the count is unchanged", () => {
  const questionId = QuestionId.from(4);
  const before = snapshot({
    pendingQuestionCount: 1,
    latestQuestion: { id: QuestionId.from(3), text: "Previous" },
  });
  const asked = snapshot({
    pendingQuestionCount: 1,
    latestQuestion: { id: questionId, text: "Next" },
    lastRouterReplyAt: 100,
  });
  const events = changes(before, asked);
  assert.deepEqual(events, [{ kind: "pending", projectId, questionId, text: "Next" }]);
  const event = events[0];
  assert.ok(event);
  assert.deepEqual(activityTarget(event, { projectId: other, view: "tasks" }), {
    projectId,
    view: "board",
    panel: "chat",
    questionId,
  });
  assert.deepEqual(activityTarget(event, { projectId, view: "history", q: "a" }), {
    projectId,
    view: "history",
    q: "a",
    questionId,
  });
  assert.equal(channel(event, other, true, "1", "granted"), "toast");
  assert.equal(channel(event, projectId, true, "1", "granted"), undefined);
});

test("failure and reply transitions are distinct; only opted-in, authorized, unfocused pages send notifications", () => {
  const next = snapshot({
    routerActivity: "failed",
    lastRouterReplyAt: 10,
    lastRouterReply: "Done",
  });
  const [failure, reply] = changes(snapshot(), next);
  assert.ok(failure?.kind === "failure" && reply?.kind === "reply");
  assert.equal(channel(failure, other, true, null), "toast");
  assert.equal(channel(reply, other, true, "1", "granted"), undefined);
  for (const pref of [null, "0", "true"])
    assert.equal(channel(reply, projectId, false, pref, "granted"), undefined);
  for (const permission of [undefined, "default", "denied"] as const)
    assert.equal(channel(failure, other, false, "1", permission), undefined);
  assert.equal(channel(reply, projectId, false, "1", "granted"), "notification");
  assert.deepEqual(
    changes(next, snapshot({ routerActivity: "failed", lastRouterReplyAt: 10 })),
    [],
  );
});
