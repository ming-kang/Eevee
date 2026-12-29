import assert from "node:assert/strict";
import test from "node:test";
import {
  BackgroundTaskId,
  ProjectId,
  type Ticket,
  TicketId,
  type TicketWorker,
  WorkerId,
} from "@eevee/protocol";
import {
  canCloseWorker,
  confirmClose,
  failureDescription,
  prepareClose,
  sortTicketWorkers,
  workerIdentity,
} from "./workers.ts";

const target = {
  projectId: ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e"),
  ticketId: TicketId.from(12),
  workerId: WorkerId.from(1),
};
const failed = { reason: "model_error", detail: "Provider unavailable" };
function worker(id: number, fields: Partial<TicketWorker> = {}): TicketWorker {
  return {
    id: WorkerId.from(id),
    title: `Review ${id}`,
    activity: "idle",
    cwd: ".",
    startedAt: 1,
    ...fields,
  };
}
function ticket(...workers: TicketWorker[]): Ticket {
  return {
    id: target.ticketId,
    revision: 1,
    content: "# Example",
    workers,
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    contentUpdatedAt: 1,
    updatedAt: 1,
  };
}

test("active, failed, idle and closed groups preserve ticket order without mutating the source", () => {
  const workers = Object.freeze([
    worker(1, { closedAt: 0, failure: failed }),
    worker(2),
    worker(3, { activity: "queued" }),
    worker(4, { failure: failed }),
    worker(5, { reply: { entryId: 71, summary: "Done" } }),
    worker(6, { activity: "running" }),
    worker(7, { closedAt: 80, activity: "closed" }),
    worker(8, { failure: failed, reply: { entryId: 98 } }),
    worker(9, { activity: "queued", failure: failed }),
  ]);
  assert.deepEqual(
    sortTicketWorkers(workers).map(({ id }) => id),
    [3, 6, 9, 4, 8, 2, 5, 1, 7].map(WorkerId.from),
  );
  assert.deepEqual(sortTicketWorkers([]), []);
});

test("compact labels keep the full identity, optional profile and the original cause", () => {
  const title = "统一设计主稿 · 三栏工作台与完整交互走查";
  assert.equal(
    workerIdentity(worker(134159, { title, profile: "Precise" })),
    `${title} · w-134159 · Precise`,
  );
  assert.equal(workerIdentity(worker(2)), "Review 2 · w-2");
  assert.equal(failureDescription(failed, "zh-CN"), "模型出错：Provider unavailable");
  assert.equal(failureDescription({ reason: "no_model" }, "en"), "No model configured");
  assert.equal(
    failureDescription({ reason: "unknown", detail: "Unknown cause" }, "en"),
    "unknown: Unknown cause",
  );
});

test("only an open Worker on its original open ticket may be closed", async () => {
  const open = worker(1, { activity: "running" });
  assert.ok(canCloseWorker(ticket(open), open));
  assert.ok(canCloseWorker(ticket(open), worker(1, { failure: failed })));
  for (const data of [
    { ...ticket(open), id: TicketId.from(13) },
    { ...ticket(open), closedAt: 0 },
    ticket(worker(2)),
    ticket(worker(1, { closedAt: 0 })),
    ticket(worker(1, { activity: "closed" })),
  ]) {
    const prepared = await prepareClose(
      async () => ({ ticket: data }),
      target,
      new AbortController().signal,
    );
    assert.equal(prepared, undefined);
  }
});

test("late preflight and close responses are discarded even if the transport ignores abort", async () => {
  const first = new AbortController();
  const old = Promise.withResolvers<{ ticket: Ticket }>();
  const preview = prepareClose(
    async (_project, _ticket, signal) => {
      assert.equal(signal, first.signal);
      return old.promise;
    },
    target,
    first.signal,
  );
  first.abort();
  const second = new AbortController();
  const next = { ...target, workerId: WorkerId.from(2) };
  const current = await prepareClose(
    async () => ({ ticket: ticket(worker(2)) }),
    next,
    second.signal,
  );
  old.resolve({ ticket: ticket(worker(1)) });
  assert.equal(await preview, undefined);
  assert.ok(current);
  assert.equal(current.workerId, next.workerId);
  const pending = confirmClose(
    async (_project, _ticket, workerId, options) => {
      assert.equal(workerId, next.workerId);
      assert.equal(options?.signal, second.signal);
      second.abort();
      return { closed: true, ticket: ticket(worker(2, { closedAt: 5 })) };
    },
    current,
    second.signal,
  );
  assert.equal(await pending, undefined);
  await confirmClose(async () => assert.fail("aborted target submitted"), current, second.signal);
});

test("active tasks require a server refusal and a separate explicit stop-and-close submission", async () => {
  const { signal } = new AbortController();
  const original = ticket(worker(1, { title: "Updated title" }));
  const initial = await prepareClose(async () => ({ ticket: original }), target, signal);
  assert.ok(initial);
  assert.equal(initial.title, "Updated title");
  const task = {
    id: BackgroundTaskId.from(12),
    status: "running",
    command: "node verify.mjs",
  } as const;
  const blocked = await confirmClose(
    async (project, id, workerId, options) => {
      assert.deepEqual(
        [project, id, workerId],
        [target.projectId, target.ticketId, target.workerId],
      );
      assert.deepEqual(options, { signal });
      return { closed: false, reason: "background_tasks_active", tasks: [task], ticket: original };
    },
    initial,
    signal,
  );
  assert.ok(blocked && !blocked.closed);
  assert.equal(blocked.reason, "background_tasks_active");
  assert.deepEqual(blocked.tasks, [task]);
  const result = await confirmClose(
    async (project, id, workerId, options) => {
      assert.deepEqual(
        [project, id, workerId],
        [target.projectId, target.ticketId, target.workerId],
      );
      assert.deepEqual(options, { signal, stopTasks: true });
      return { closed: true, ticket: ticket(worker(1, { closedAt: 5 })) };
    },
    blocked,
    signal,
  );
  assert.equal(result?.closed, true);
});

test("an error does not authorize stopping tasks or lose the server cause", async () => {
  const { signal } = new AbortController();
  const cause = new Error("disk unavailable");
  await assert.rejects(
    prepareClose(
      async () => {
        throw cause;
      },
      target,
      signal,
    ),
    cause,
  );
  const initial = await prepareClose(async () => ({ ticket: ticket(worker(1)) }), target, signal);
  assert.ok(initial);
  await assert.rejects(
    confirmClose(
      async () => {
        throw cause;
      },
      initial,
      signal,
    ),
    cause,
  );
  assert.ok(!("reason" in initial));
});
