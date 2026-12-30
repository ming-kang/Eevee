import assert from "node:assert/strict";
import test from "node:test";
import { BackgroundTaskId, type EntryId, TicketId, WorkerId } from "@eevee/protocol";
import { targetRow } from "./locations.ts";
import { currentExecution, routerDialogue } from "./router-dialogue.ts";
import type { ChatRow, ProcessRow, Step, TaskStep } from "./timeline.ts";

const user: ChatRow = {
  kind: "user",
  key: "prompt",
  entryId: 1,
  items: [],
  bodyText: "Go",
  content: "Go",
};
const reply: ChatRow = {
  kind: "assistant",
  key: "reply",
  entryId: 10,
  text: "Done",
  streaming: false,
};
const date: ChatRow = { kind: "date", key: "date", at: 1000 };
const past: ChatRow = {
  kind: "failure",
  state: "past",
  key: "error",
  entryId: 5,
  attempts: [{ key: "retry", entryId: 5, text: "busy" }],
};
const read: Step = {
  kind: "tool",
  name: "read",
  key: "read",
  callId: "a",
  entryId: 2,
  resultId: 3,
  status: "done",
};
const task: TaskStep = {
  kind: "task",
  key: "task",
  entryId: 4,
  task: { taskId: BackgroundTaskId.from(1), status: "completed", command: "build" },
};
function work(...steps: Step[]): ProcessRow {
  return {
    kind: "process",
    key: `group:${steps[0]?.key}`,
    entryId: steps[0]?.entryId,
    steps,
    category: "work",
  };
}

test("Router reads messages without process rows, receipts, recovered errors, or empty days; the original evidence stays reachable", () => {
  const group = work(read, task);
  const source: ChatRow[] = [
    date,
    user,
    group,
    past,
    reply,
    { ...date, key: "later" },
    { kind: "notice", source: "system", internal: true, key: "check", text: "internal" },
    work({ ...read, key: "end", name: "end_turn", entryId: 11, resultId: 12 }),
  ];
  const { rows, actions } = routerDialogue(source);
  assert.deepEqual(rows, [date, user, reply]);
  assert.deepEqual(actions.get(reply.key)?.rows, [group, past]);
  assert.equal(source.length, 8);
  for (const id of [2, 3, 4, 5]) {
    const focus = targetRow(source, id);
    assert.equal(focus, id === 5 ? past : group);
    assert.ok(focus && routerDialogue(source, focus).rows.includes(focus));
  }
});

test("execution never joins a different user turn or crosses an unloaded gap; tool-only fragments retain an action", () => {
  const group = work(read);
  const orphan = work({ ...read, key: "other", entryId: 15, resultId: 16 });
  const gap: ChatRow = {
    kind: "gap",
    key: "gap:3:14",
    gap: { kind: "gap", after: 3 as EntryId, upTo: 14 as EntryId },
  };
  const next = { ...user, key: "next", entryId: 17 };
  assert.deepEqual(routerDialogue([date, group, gap, reply]).rows, [gap, date, reply]);
  const { rows, actions, detached } = routerDialogue([user, group, gap, orphan, next, reply]);
  assert.deepEqual(rows, [user, gap, next, reply]);
  assert.deepEqual(actions.get(user.key), { turnKey: user.key, rows: [group], partial: true });
  assert.deepEqual(detached, { rows: [orphan], partial: true });
  assert.equal(actions.has(reply.key), false);
});

test("decision cards, real failures, task links, collaboration, and public summaries remain independent of execution records", () => {
  const ask = {
    ...work({ ...read, name: "ask_user", key: "ask" }),
    category: "decision" as const,
    answers: ["yes"],
  };
  const failure = { ...past, state: "failed" as const };
  const blocked = { ...task, task: { ...task.task, status: "failed" as const } };
  const jobs = work(blocked, {
    ...task,
    key: "other",
    task: { ...task.task, taskId: BackgroundTaskId.from(2) },
  });
  const collaboration = work({
    key: "send",
    kind: "dispatch",
    ticketId: TicketId.from(1),
    workerId: WorkerId.from(1),
    text: "review",
  });
  const thoughts = work({
    key: "safe",
    kind: "thinking",
    text: "private",
    publicSummary: "summary",
  });
  const source = [user, ask, jobs, collaboration, thoughts, failure];
  const { rows, alerts } = routerDialogue(source);
  assert.deepEqual(rows, source);
  assert.deepEqual(alerts.get(jobs.key), [blocked]);
});

test("an open log follows the same turn from a live tool through persistence and its new reply action", () => {
  const live = work({
    ...read,
    key: "live-call",
    entryId: undefined,
    resultId: undefined,
    status: "running",
  });
  const opened = routerDialogue([user, live]).actions.get(user.key);
  assert.ok(opened);
  const group = work(read);
  const finished = routerDialogue([user, group, reply]);
  assert.equal(currentExecution(finished, opened), finished.actions.get(reply.key));
  assert.equal(
    currentExecution(routerDialogue([{ ...user, key: "other" }, group]), opened),
    undefined,
  );
});

test("a nearby answer is not repeated across hidden tools, but later receipts and explicit links remain", () => {
  const ask = {
    ...work({ ...read, name: "ask_user", key: "ask" }),
    category: "decision" as const,
    answers: ["yes"],
  };
  const notice: ChatRow = {
    kind: "notice",
    source: "answered",
    text: "yes",
    key: "answer",
    hasAskCard: true,
    askResultId: 3,
  };
  const rows = [ask, work(task), notice];
  assert.deepEqual(routerDialogue(rows).rows, [ask]);
  assert.deepEqual(routerDialogue(rows, notice).rows, [ask, notice]);
  assert.deepEqual(routerDialogue([ask, reply, notice]).rows, [ask, reply, notice]);
});

test("adjacent exchanges share one fold across hidden work, never across messages, questions or gaps", () => {
  const dispatch: Step = {
    key: "sent",
    kind: "dispatch",
    ticketId: TicketId.from(2),
    workerId: WorkerId.from(3),
    text: "review",
    entryId: 3,
  };
  const first = work(dispatch);
  const next = work({ ...dispatch, workerId: WorkerId.from(4), key: "again", entryId: 9 });
  const hidden: ChatRow = {
    kind: "notice",
    key: "internal",
    internal: true,
    source: "system",
    text: "check",
  };
  const source = [user, first, past, hidden, next, reply];
  const result = routerDialogue(source);
  assert.deepEqual(result.rows, [user, first, reply]);
  assert.deepEqual(result.collaborations.get(first.key), [...first.steps, ...next.steps]);
  assert.deepEqual(result.actions.get(reply.key)?.rows, [first, past, next]);
  assert.ok(routerDialogue(source, next).rows.includes(next));
  const boundaries: ChatRow[] = [
    user,
    reply,
    { ...work(read), category: "decision" },
    { kind: "earlier", key: "earlier" },
    { kind: "gap", key: "gap", gap: { kind: "gap", after: 4 as EntryId, upTo: 7 as EntryId } },
  ];
  for (const boundary of boundaries) {
    assert.equal(routerDialogue([first, boundary, next]).collaborations.size, 2, boundary.kind);
  }
});

test("task alerts require positive recovery for the same ID, not a matching command", () => {
  const issue = { ...task, task: { ...task.task, exitCode: 7 } };
  const another = {
    ...task,
    key: "retry",
    task: { ...task.task, taskId: BackgroundTaskId.from(2) },
  };
  const failed = work(issue, another);
  const recovered = work({ ...task, key: "completed" });
  const result = routerDialogue([user, failed, reply]);
  assert.deepEqual(result.alerts.get(failed.key), [issue]);
  const clear = routerDialogue([user, failed, reply, { ...user, key: "again" }, recovered]);
  assert.equal(clear.alerts.size, 0);
  assert.deepEqual(clear.actions.get(reply.key)?.rows, [failed]);
  const blocked = work({ ...task, task: { ...task.task, status: "interrupted" } });
  assert.ok(routerDialogue([blocked]).alerts.has(blocked.key));
});

test("private and streaming thought-only steps never create execution logs", () => {
  const thought: Step = { kind: "thinking", key: "draft", text: "private" };
  const live = work({ ...thought, streaming: true });
  const { rows, actions } = routerDialogue([user, work({ ...thought, key: "old" }), live]);
  assert.deepEqual(rows, [user, live]);
  assert.equal(actions.size, 0);
});
