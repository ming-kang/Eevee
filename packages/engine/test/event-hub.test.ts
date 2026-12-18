import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectEventListener } from "@eevee/core";
import type { ProjectChange, ProjectState } from "@eevee/protocol";
import { EventHub } from "../src/event-hub.ts";
import { TEST_PROJECT_ID } from "./helpers.ts";

function makeState(
  seq: number,
  activity: ProjectState["router"]["activity"] = "idle",
): ProjectState {
  return {
    projectId: TEST_PROJECT_ID,
    seq,
    router: { activity },
    counts: {
      runningTickets: 0,
      totalTickets: 0,
      pendingQuestions: 0,
      totalQuestions: 0,
      failedTickets: 0,
    },
    today: [],
    tickets: [],
    questions: [],
  };
}

function makeChange(
  previousSeq: number,
  seq: number,
  activity: ProjectState["router"]["activity"] = "running",
): ProjectChange {
  return {
    previousSeq,
    seq,
    router: { activity },
    tickets: [],
    removedTicketIds: [],
    today: [],
    questions: [],
    timelines: [],
    results: [],
    routerTasks: false,
  };
}

test("late initial reads and detached sessions never overwrite a committed view", async () => {
  const hub = new EventHub();
  const applied: number[] = [];
  const initial = makeState(0);
  const gate = Promise.withResolvers<ProjectState>();
  let listener: ProjectEventListener | undefined;
  hub.attach(
    TEST_PROJECT_ID,
    {
      snapshot: () => gate.promise,
      subscribeEvents: (l) => {
        listener = l;
        return () => {};
      },
    },
    (state) => applied.push(state.seq),
  );
  const frames: string[] = [];
  hub.subscribeProject(TEST_PROJECT_ID, (frame) => frames.push(frame.type));
  const patch = makeChange(0, 1);
  const next = makeState(1, "running");
  assert.ok(listener);
  listener.change?.(patch, next);
  gate.resolve(initial);
  await gate.promise;
  hub.detach(TEST_PROJECT_ID, "reset");
  listener.change?.(patch, { ...next, seq: 2 });
  assert.deepEqual(applied, [1]);
  assert.deepEqual(frames, ["change", "reset"]);
  hub.close();
});

test("a failed activity projection never detaches the subscription or drops a change", async () => {
  const errors: unknown[] = [];
  const hub = new EventHub((_, error) => errors.push(error));
  const initial = Promise.resolve(makeState(0));
  const frames: string[] = [];
  let listener: ProjectEventListener | undefined;
  hub.attach(
    TEST_PROJECT_ID,
    {
      snapshot: () => initial,
      subscribeEvents: (l) => {
        listener = l;
        return () => {
          listener = undefined;
        };
      },
    },
    (state) => {
      throw new Error(`cannot save ${state.seq}`);
    },
  );
  hub.subscribeProject(TEST_PROJECT_ID, (frame) => frames.push(frame.type));
  await initial;
  assert.ok(listener);
  listener.change?.(makeChange(0, 1), makeState(1));
  listener.change?.(makeChange(1, 2), makeState(2));
  assert.deepEqual(frames, ["change", "change"]);
  assert.deepEqual(errors.map(String), [
    "Error: cannot save 0",
    "Error: cannot save 1",
    "Error: cannot save 2",
  ]);
  hub.close();
});

test("a failed initial read still resets the stream", async () => {
  const errors: unknown[] = [];
  const hub = new EventHub((_, error) => errors.push(error));
  const initial = Promise.withResolvers<ProjectState>();
  const frames: string[] = [];
  hub.attach(
    TEST_PROJECT_ID,
    {
      snapshot: () => initial.promise,
      subscribeEvents: () => () => {},
    },
    () => assert.fail("no state available"),
  );
  hub.subscribeProject(TEST_PROJECT_ID, (frame) => frames.push(frame.type));
  const failure = new Error("snapshot read failed");
  initial.reject(failure);
  await initial.promise.catch(() => undefined);
  assert.deepEqual(frames, ["reset"]);
  assert.deepEqual(errors, [failure]);
  hub.close();
});
