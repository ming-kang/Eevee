import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import {
  formatEeveeRef,
  type ProjectState,
  type TicketTextEditRequest,
  WorkerId,
} from "@eevee/protocol";
import {
  apiError,
  createRouterWork,
  lastMessage,
  messageText,
  startTestEngine,
  ticketMutation,
  waitFor,
} from "./helpers.ts";

async function closeAfterCleanup<T>(close: () => Promise<T>): Promise<T> {
  let result: T | undefined;
  await waitFor(async () => {
    try {
      result = await close();
      return true;
    } catch (error) {
      if (error && typeof error === "object" && "status" in error && error.status === 409)
        return false;
      throw error;
    }
  }, "Ticket closes once prior Worker cleanup settles");
  assert.ok(result !== undefined);
  return result;
}

async function parallelTicket(t: TestContext, maxActiveWorkers: number) {
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const entered = new Set<string>();
  const aborted = new Set<string>();
  const engine = await startTestEngine({
    maxActiveWorkers,
    responseFactory: async (context, options) => {
      const last = lastMessage(context);
      const text = last?.role === "user" ? messageText(last) : "";
      if (text.startsWith("[Worker")) return reply("Noted.");
      if (text.endsWith("[Assignment]\nlaunch service")) {
        const node = JSON.stringify(process.execPath.replaceAll("\\", "/"));
        return reply(
          [
            call("bash", {
              command: `${node} -e 'setInterval(() => {}, 1000);'`,
              async: true,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult" && last.toolName === "bash") return reply("Service ready.");
      const assignment = context.messages.findLast(
        (message) => message.role === "user" && messageText(message).includes("[Assignment]\n"),
      );
      const label = (assignment ? messageText(assignment) : text).split("\n").at(-1) ?? "";
      const gate = gates.get(label);
      if (!gate) return reply("Noted.");
      entered.add(label);
      const signal = options?.signal;
      const abort = () => {
        aborted.add(label);
        gate.resolve();
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      await gate.promise;
      signal?.removeEventListener("abort", abort);
      return aborted.has(label) ? reply("", { stopReason: "aborted" }) : reply(`${label} report`);
    },
  });
  const { client, dir } = engine;
  const projectId = (await client.createProject({ workspaces: [dir], title: "Parallel" })).project
    .id;
  const work = await createRouterWork(engine.engine, projectId);
  t.after(() => work[Symbol.dispose]());
  const ticketId = (await work.create({ content: "# Shared Ticket\n\n## Reports\n" })).id;
  const streamAbort = new AbortController();
  let state: ProjectState | undefined;
  const stream = (async () => {
    for await (const frame of client.streamProjectEvents(projectId, {
      signal: streamAbort.signal,
    })) {
      if (frame.type === "snapshot") state = frame.state;
    }
  })();
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    streamAbort.abort();
    try {
      await stream;
    } finally {
      await engine.close();
    }
  });
  await waitFor(() => !!state, "initial live Project snapshot");
  async function checkProjection() {
    await waitFor(async () => {
      const current = await client.getProjectState(projectId);
      return JSON.stringify(state?.tickets) === JSON.stringify(current.tickets);
    }, "live Project catches up");
  }
  const ticket = async () => (await client.getTicket(projectId, ticketId)).ticket;
  return {
    client,
    projectId,
    ticketId,
    handle: work.handle,
    aborted,
    entered,
    checkProjection,
    dispatch(label: string) {
      if (label !== "launch service") gates.set(label, Promise.withResolvers<void>());
      return work.send(
        ticketId,
        { kind: "start", profile: "Balanced", title: `Worker ${label}` },
        label,
      );
    },
    release: (label: string) => gates.get(label)?.resolve(),
    ticket,
    edit: async (input: TicketTextEditRequest["edits"][number]) => ({
      ticket: await work.handle.router.work.edit(ticketId, {
        revision: (await work.handle.tickets.get(ticketId)).revision,
        edits: [input],
      }),
    }),
    closeTicket: async () =>
      client.closeTicket(
        projectId,
        ticketId,
        ticketMutation((await client.getTicket(projectId, ticketId)).ticket.revision),
      ),
    openTicket: async () =>
      client.openTicket(
        projectId,
        ticketId,
        ticketMutation((await client.getTicket(projectId, ticketId)).ticket.revision),
      ),
    closeWorker: (workerId: WorkerId, options?: { stopTasks?: boolean }) =>
      client.closeWorker(projectId, ticketId, workerId, options),
    result: (workerId: WorkerId) => client.getWorkerResult(projectId, ticketId, workerId),
    summary: async () => (await client.getProjectState(projectId)).tickets[0],
  };
}

test("HTTP worker close closes only the targeted concurrent Worker and live projection matches", async (t) => {
  const p = await parallelTicket(t, 2);
  const a = await p.dispatch("A");
  await waitFor(() => p.entered.has("A"), "A active");
  const b = await p.dispatch("B");
  await waitFor(() => p.entered.has("B"), "B active concurrently");
  assert.notEqual(a.workerId, b.workerId);
  assert.deepEqual(
    (await p.ticket()).workers.map((w) => [w.id, w.activity, w.closedAt]),
    [
      [a.workerId, "running", undefined],
      [b.workerId, "running", undefined],
    ],
  );
  await p.checkProjection();

  await assert.rejects(p.closeWorker(WorkerId.from(999999)), apiError(404, "ticket_not_found"));
  await assert.rejects(p.closeTicket(), apiError(409, "ticket_busy"));

  const closing = await p.closeWorker(a.workerId);
  const closedA = closing.ticket.workers.find((w) => w.id === a.workerId);
  assert.equal(typeof closedA?.closedAt, "number");
  assert.equal(closedA?.activity, "closed");
  assert.equal(closing.ticket.closedAt, undefined);
  assert.equal(closing.ticket.workers.find((w) => w.id === b.workerId)?.activity, "running");
  await assert.rejects(p.closeTicket(), apiError(409, "ticket_busy"));

  await waitFor(() => p.aborted.has("A"), "A run aborted asynchronously after close");
  assert.equal((await p.result(a.workerId)).text, undefined);
  assert.equal((await p.result(b.workerId)).text, undefined);
  await p.checkProjection();

  p.release("B");
  await waitFor(async () => {
    const worker = (await p.ticket()).workers.find((w) => w.id === b.workerId);
    return worker?.reply !== undefined && worker.activity === "idle";
  }, "B replied after A closed");
  assert.equal((await p.result(b.workerId)).text, "B report");
  const bState = (await p.ticket()).workers.find((w) => w.id === b.workerId);
  assert.equal(bState?.closedAt, undefined);
  await p.checkProjection();

  const finalWorkers = (await p.ticket()).workers;
  assert.equal(finalWorkers.find((w) => w.id === a.workerId)?.closedAt !== undefined, true);
  assert.equal(finalWorkers.find((w) => w.id === b.workerId)?.reply?.summary, "B report");
});

test("Markdown edits toggle Todos and update content without spec versions or resetting Worker replies", async (t) => {
  const p = await parallelTicket(t, 2);
  await p.edit({
    oldText: "## Reports",
    newText: "## Todos\n\n- [ ] Review\n- [ ] Verify\n\n## Reports",
  });
  const [a, b] = await Promise.all([p.dispatch("A"), p.dispatch("B")]);
  await waitFor(() => p.entered.size === 2, "both reviewing the Markdown brief");

  await p.handle.router.work.edit(p.ticketId, {
    revision: (await p.handle.tickets.get(p.ticketId)).revision,
    edits: [
      { oldText: "- [ ] Review", newText: "- [x] Review" },
      { oldText: "- [ ] Verify", newText: "- [x] Verify" },
    ],
  });
  const checked = await p.ticket();
  assert.match(checked.content, /- \[x\] Review/);
  assert.match(checked.content, /- \[x\] Verify/);
  assert.deepEqual(
    [a.workerId, b.workerId].map((id) => {
      const worker = checked.workers.find((w) => w.id === id);
      return [worker?.id, worker?.title, worker?.activity];
    }),
    [
      [a.workerId, "Worker A", "running"],
      [b.workerId, "Worker B", "running"],
    ],
  );
  assert.deepEqual((await p.summary())?.todoProgress, { total: 2, completed: 2 });
  await assert.rejects(p.edit({ oldText: "- [x]", newText: "- [ ]" }), { code: "invalid_request" });
  await p.checkProjection();

  p.release("A");
  p.release("B");
  await waitFor(
    async () =>
      (await p.ticket()).workers.every((w) => w.reply !== undefined && w.activity === "idle"),
    "both Worker replies",
  );
  const replied = await p.ticket();
  assert.deepEqual(
    [a.workerId, b.workerId].map((id) => {
      const w = replied.workers.find((item) => item.id === id);
      return [w?.closedAt, w?.reply?.summary];
    }),
    [
      [undefined, "A report"],
      [undefined, "B report"],
    ],
  );
  const entryIds = new Map(replied.workers.map((w) => [w.id, w.reply?.entryId]));

  const revised = await p.edit({ oldText: "## Todos", newText: "## Revised todos" });
  assert.match(revised.ticket.content, /## Revised todos/);
  assert.deepEqual(
    [a.workerId, b.workerId].map((id) => {
      const worker = revised.ticket.workers.find((w) => w.id === id);
      return [worker?.activity, worker?.reply?.entryId, worker?.reply?.summary];
    }),
    [
      ["idle", entryIds.get(a.workerId), "A report"],
      ["idle", entryIds.get(b.workerId), "B report"],
    ],
  );
  assert.equal((await p.summary())?.activity, "idle");
  await p.checkProjection();
});

test("closing Workers requires task cleanup or stopTasks while open Workers block Ticket close", async (t) => {
  const p = await parallelTicket(t, 1);
  const a = await p.dispatch("launch service");
  const owner = { kind: "worker", ticketId: p.ticketId, workerId: a.workerId } as const;
  const task = async () => {
    const [service] = (await p.client.listTasks(p.projectId, owner)).tasks;
    assert.ok(service);
    return (await p.client.readTask(p.projectId, owner, service.id)).task;
  };
  await waitFor(
    async () =>
      (await p.ticket()).workers[0]?.reply?.summary === "Service ready." &&
      (await task()).status === "running",
    "A replied with active background task",
  );

  const refused = await p.closeWorker(a.workerId);
  assert.equal(refused.closed, false);
  assert.equal(refused.reason, "background_tasks_active");
  assert.equal((await p.ticket()).workers[0]?.activity, "idle");
  assert.equal((await task()).status, "running");

  const forced = await p.closeWorker(a.workerId, { stopTasks: true });
  assert.equal(forced.closed, true);
  assert.equal((await p.ticket()).workers[0]?.activity, "closed");
  await waitFor(async () => (await task()).status === "cancelled", "task cancelled by stopTasks");

  const b = await p.dispatch("B");
  await waitFor(() => p.entered.has("B"), "B active");
  const c = await p.dispatch("C");
  await waitFor(async () => (await p.ticket()).workers.length === 3, "C queued behind B");
  assert.deepEqual(
    (await p.ticket()).workers.map((w) => w.activity),
    ["closed", "running", "queued"],
  );
  await assert.rejects(p.closeTicket(), apiError(409, "ticket_busy"));

  await p.closeWorker(c.workerId);
  await p.closeWorker(b.workerId);
  await waitFor(() => p.aborted.has("B"), "B run aborted after close");
  assert.equal(p.entered.has("C"), false);
  const closed = await closeAfterCleanup(() => p.closeTicket());
  assert.equal(typeof closed.ticket.closedAt, "number");
  assert.deepEqual(
    closed.ticket.workers.map((w) => [w.activity, w.closedAt !== undefined]),
    [
      ["closed", true],
      ["closed", true],
      ["closed", true],
    ],
  );
  assert.equal((await task()).status, "cancelled");
  assert.equal((await p.result(a.workerId)).text, "Service ready.");
  await p.checkProjection();
});

test("Ticket close and reopen keep curated Reports links and never reopen closed Workers", async (t) => {
  const p = await parallelTicket(t, 2);
  const a = await p.dispatch("A");
  const b = await p.dispatch("B");
  await waitFor(() => p.entered.size === 2, "both Workers active");
  p.release("A");
  p.release("B");
  await waitFor(
    async () =>
      (await p.ticket()).workers
        .filter((w) => w.id === a.workerId || w.id === b.workerId)
        .every((w) => w.reply !== undefined),
    "both replies",
  );
  const current = await p.ticket();
  const linkFor = (workerId: WorkerId) => {
    const entryId = current.workers.find((w) => w.id === workerId)?.reply?.entryId;
    assert.ok(entryId);
    return formatEeveeRef({ kind: "message", workerId, entryId });
  };
  const linkA = linkFor(a.workerId);
  const linkB = linkFor(b.workerId);
  await p.edit({
    oldText: "## Reports",
    newText: `## Reports\n\n- [A](${linkA}): A report\n- [B](${linkB}): B report`,
  });

  const closed = await p.closeTicket();
  assert.equal(typeof closed.ticket.closedAt, "number");
  assert.ok(closed.ticket.workers.every((w) => w.closedAt === closed.ticket.closedAt));
  assert.equal((await p.summary())?.activity, undefined);
  assert.equal((await p.summary())?.closedAt, closed.ticket.closedAt);
  await p.checkProjection();

  const reopened = await p.openTicket();
  assert.equal(reopened.ticket.closedAt, undefined);
  assert.ok(reopened.ticket.content.includes(linkA));
  assert.ok(reopened.ticket.content.includes(linkB));
  assert.deepEqual(
    reopened.ticket.workers.map((w) => w.closedAt !== undefined),
    [true, true],
  );

  const c = await p.dispatch("C");
  await waitFor(() => p.entered.has("C"), "new Worker on reopened Ticket active");
  p.release("C");
  await waitFor(async () => (await p.result(c.workerId)).text === "C report", "new Worker replied");
  const closedAgain = await p.closeTicket();
  assert.equal(typeof closedAgain.ticket.closedAt, "number");
  assert.deepEqual(
    closedAgain.ticket.workers.map((w) => w.closedAt !== undefined),
    [true, true, true],
  );
  await p.checkProjection();

  assert.equal(closedAgain.ticket.content.includes(linkA), true);
});
