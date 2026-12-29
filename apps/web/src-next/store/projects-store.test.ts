import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { ProjectId, type ProjectState } from "@eevee/protocol";
import { ProjectStore, ProjectsStore } from "./projects-store.ts";

const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
const state: ProjectState = {
  projectId,
  seq: 13,
  router: { activity: "idle" },
  tickets: [],
  questions: [],
  counts: {
    openTickets: 0,
    totalTickets: 0,
    runningTickets: 0,
    pendingQuestions: 0,
    totalQuestions: 0,
  },
};

test("project event consumers share a snapshot and release the last socket", async () => {
  let starts = 0;
  const signals: AbortSignal[] = [];
  const store = new ProjectStore(projectId, {
    async *streamProjectEvents(id, options) {
      assert.equal(id, projectId);
      const signal = options?.signal;
      assert.ok(signal);
      starts++;
      signals.push(signal);
      yield { type: "snapshot", state };
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  });
  const a = store.subscribe(() => {});
  const b = store.subscribe(() => {});
  await tick();
  assert.equal(store.getSnapshot().seq, 13);
  assert.equal(starts, 1);
  a();
  assert.equal(signals[0]?.aborted, false);
  b();
  assert.equal(signals[0]?.aborted, true);
  const c = store.subscribe(() => {});
  assert.equal(store.getSnapshot().seq, 13);
  await tick();
  assert.equal(store.getSnapshot().reconnects, 1);
  c();
});

test("a list failure exits the loading state, is shared and can be refreshed", async () => {
  let calls = 0;
  const error = new Error("Service unavailable");
  const store = new ProjectsStore({
    async listProjects() {
      calls++;
      if (calls === 1) throw error;
      return { projects: [], unreadable: [projectId] };
    },
    async *streamProjectSummaries(options) {
      yield { type: "snapshot", summaries: {} };
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  });
  const a = store.subscribe(() => {});
  const b = store.subscribe(() => {});
  await tick();
  assert.equal(calls, 1);
  assert.equal(store.getSnapshot().loading, false);
  assert.equal(store.getSnapshot().error, error);
  await store.refresh();
  assert.equal(store.getSnapshot().error, undefined);
  assert.deepEqual(store.getSnapshot().unreadable, [projectId]);
  a();
  b();
});
