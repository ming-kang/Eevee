import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { ProjectId, type ProjectState } from "@eevee/protocol";
import { onProjectRemoved } from "./project-removal.ts";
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

test("an explicit project removal wins over an in-flight list and delayed summaries", async () => {
  const otherId = ProjectId.parse("p-79a6cd51-8042-46ab-a7fb-78f1a84397ec");
  const later = Promise.withResolvers<void>();
  const summary = {
    projectId,
    routerActivity: "idle",
    runningTicketCount: 0,
    pendingQuestionCount: 0,
  } as const;
  const store = new ProjectsStore({
    async listProjects() {
      await later.promise;
      return {
        projects: [projectId, otherId].map((id) => ({
          id,
          title: id,
          createdAt: 1,
          updatedAt: 1,
          workspaceRevision: 1,
          workspaces: [{ key: "ws-1", path: "/tmp", binding: 1 }],
        })),
        unreadable: [],
      };
    },
    async *streamProjectSummaries(options) {
      yield { type: "snapshot", summaries: { [projectId]: summary } };
      yield { type: "removed", projectId };
      await later.promise;
      yield { type: "summary", projectId, summary };
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  });
  const removed: ProjectId[] = [];
  const unsubscribe = onProjectRemoved((id) => removed.push(id));
  const release = store.subscribe(() => {});
  await tick();
  assert.equal(store.getSnapshot().summaries[projectId], undefined);
  store.forget(projectId);
  assert.deepEqual(removed, [projectId]);
  unsubscribe();
  later.resolve();
  await tick();
  assert.deepEqual(
    store.getSnapshot().projects.map((item) => item.id),
    [otherId],
  );
  assert.equal(store.getSnapshot().summaries[projectId], undefined);
  release();
});

test("list omissions and unreadable projects do not dispatch cleanup", async () => {
  const removed: ProjectId[] = [];
  const unsubscribe = onProjectRemoved((id) => removed.push(id));
  let calls = 0;
  const store = new ProjectsStore({
    async listProjects() {
      return { projects: [], unreadable: ++calls === 1 ? [projectId] : [] };
    },
    async *streamProjectSummaries(options) {
      yield { type: "snapshot", summaries: {} };
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  });
  const release = store.subscribe(() => {});
  await tick();
  assert.deepEqual(store.getSnapshot().unreadable, [projectId]);
  await store.refresh();
  assert.deepEqual(removed, []);
  store.forget(projectId);
  store.forget(projectId);
  assert.deepEqual(removed, [projectId]);
  release();
  unsubscribe();
});
