import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectEventListener } from "@eevee/core";
import type { ProjectChange, ProjectState } from "@eevee/protocol";
import { EventHub } from "../src/event-hub.ts";

test("late initial reads and detached sessions never overwrite a committed view", async () => {
  const hub = new EventHub();
  const applied: number[] = [];
  const initial: ProjectState = {
    projectId: "p",
    seq: 0,
    router: { activity: "idle" },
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
  const gate = Promise.withResolvers<ProjectState>();
  let listener: ProjectEventListener | undefined;
  hub.attach(
    "p",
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
  hub.subscribeProject("p", (frame) => frames.push(frame.type));
  const patch: ProjectChange = {
    previousSeq: 0,
    seq: 1,
    router: { activity: "running" },
    tickets: [],
    removedTicketIds: [],
    today: [],
    questions: [],
    timelines: [],
    results: [],
    routerTasks: false,
  };
  const next: ProjectState = { ...initial, seq: 1, router: { activity: "running" } };
  assert.ok(listener);
  listener.change?.(patch, next);
  gate.resolve(initial);
  await gate.promise;
  hub.detach("p", "reset");
  listener.change?.(patch, { ...next, seq: 2 });
  assert.deepEqual(applied, [1]);
  assert.deepEqual(frames, ["change", "reset"]);
  hub.close();
});
