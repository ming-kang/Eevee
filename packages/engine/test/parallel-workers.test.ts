import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import {
  applyProjectChange,
  type ProjectId,
  type ProjectState,
  type StopTicketRequest,
  type TicketId,
  TodoId,
  ticketActivity,
  type UpdateTicketRequest,
  WorkerId,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import {
  apiError,
  createRouterWork,
  lastMessage,
  messageText,
  startTestEngine,
  waitFor,
} from "./helpers.ts";
import { saveReportArgs } from "./report-workflow.ts";

async function parallelTicket(t: TestContext, maxActiveWorkers: number) {
  let clientRef: EeveeClient | undefined;
  let reviewProjectId: ProjectId | undefined;
  let reviewTicketId: TicketId;
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const entered = new Set<string>();
  const aborted = new Set<string>();
  const engine = await startTestEngine({
    maxActiveWorkers,
    responseFactory: async (context, options) => {
      const last = lastMessage(context);
      const text = last?.role === "user" ? messageText(last) : "";
      if (text.startsWith("Review ")) {
        const workerId = WorkerId.parse(text.slice("Review ".length));
        assert.ok(clientRef && reviewProjectId);
        const { ticket } = await clientRef.getTicket(reviewProjectId, reviewTicketId);
        const worker = ticket.workers.find(({ id }) => id === workerId);
        assert.ok(worker);
        return reply([call("report", saveReportArgs(worker, `Accepted ${workerId}`))], {
          stopReason: "toolUse",
        });
      }
      if (text.endsWith("[Assignment]\nlaunch service")) {
        const node = JSON.stringify(process.execPath.replaceAll("\\", "/"));
        return reply(
          [
            call("bash", {
              command: `${node} -e 'setInterval(() => {}, 1000);'`,
              background: true,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult" && last.toolName === "bash")
        return reply([call("ticket", { action: "outcome", value: "done" })], {
          stopReason: "toolUse",
        });
      if (last?.role === "toolResult" && last.toolName === "ticket") return reply("Service ready.");
      const label = text.split("\n").at(-1) ?? "";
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
  clientRef = client;
  const streamAbort = new AbortController();
  let state: ProjectState | undefined;
  let stream: Promise<void> | undefined;
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    streamAbort.abort();
    try {
      await stream;
    } finally {
      await engine.close();
    }
  });
  const projectId = (await client.createProject({ workspaces: [dir], title: "Parallel" })).project
    .id;
  reviewProjectId = projectId;
  const work = await createRouterWork(engine.engine, projectId);
  t.after(() => work[Symbol.dispose]());
  const ticketId = (await work.create({ title: "Shared Ticket" })).id;
  reviewTicketId = ticketId;
  stream = (async () => {
    for await (const frame of client.streamProjectEvents(projectId, {
      signal: streamAbort.signal,
    })) {
      if (frame.type === "snapshot") state = frame.state;
      if (frame.type === "change" && state) state = applyProjectChange(state, frame.change);
    }
  })();
  await waitFor(() => !!state, "initial live Project snapshot");
  async function checkProjection() {
    const current = await client.getProjectState(projectId);
    await waitFor(() => (state?.seq ?? -1) >= current.seq, "live Project catches up");
    assert.deepEqual(state?.tickets[0], current.tickets[0]);
  }
  return {
    client,
    projectId,
    ticketId,
    events: async () => (await client.listTicketEvents(projectId, ticketId)).events,
    aborted,
    entered,
    checkProjection,
    dispatch(label: string) {
      if (label !== "launch service") gates.set(label, Promise.withResolvers<void>());
      return work.send(ticketId, { kind: "start", title: `Worker ${label}` }, label);
    },
    release: (label: string) => gates.get(label)?.resolve(),
    ticket: async () => (await client.getTicket(projectId, ticketId)).ticket,
    update: async (input: UpdateTicketRequest) => work.update(ticketId, input),
    stop: async (input: StopTicketRequest) =>
      (await client.stopTicket(projectId, ticketId, input)).ticket,
    result: (workerId: WorkerId) => client.getWorkerResult(projectId, ticketId, workerId),
    workers: async () =>
      (await client.getTicket(projectId, ticketId)).ticket.workers.map((w) => [
        w.id,
        w.status,
        w.title,
      ]),
  };
}

test("HTTP stops only the targeted concurrent Worker; live events attribute both runs and matches the snapshot", async (t) => {
  const p = await parallelTicket(t, 2);
  const a = await p.dispatch("A");
  await waitFor(() => p.entered.has("A"), "A active");
  const b = await p.dispatch("B");
  await waitFor(() => p.entered.has("B"), "B active concurrently");
  assert.notEqual(a.workerId, b.workerId);
  assert.deepEqual(
    (await p.ticket()).workers.map((w) => [w.id, w.status]),
    [
      [a.workerId, "running"],
      [b.workerId, "running"],
    ],
  );
  await p.checkProjection();
  const stop = { status: "stopped", workerId: a.workerId } as const;
  const accept = async () =>
    p.update({
      status: "done",
      acceptance: { reportWorkers: [b.workerId] },
    });
  await assert.rejects(accept(), { code: "ticket_busy" });
  await assert.rejects(
    p.stop({ ...stop, workerId: WorkerId.from(999999) }),
    apiError(404, "ticket_not_found"),
  );
  const stopping = await p.stop(stop);
  assert.equal(ticketActivity(stopping), "running");
  assert.deepEqual(
    stopping.workers.map((w) => w.status),
    ["stopping", "running"],
  );
  await waitFor(async () => (await p.ticket()).workers[0]?.status === "stopped", "only A stopped");
  assert.deepEqual([...p.aborted], ["A"]);
  assert.equal(ticketActivity(await p.ticket()), "running");
  await assert.rejects(accept(), { code: "ticket_busy" });
  assert.equal((await p.result(a.workerId)).text, undefined);
  assert.equal((await p.result(b.workerId)).text, undefined);
  await p.checkProjection();
  p.release("B");
  await waitFor(
    async () => ticketActivity(await p.ticket()) === "replied",
    "B reports after A stopped",
  );
  assert.equal((await p.result(b.workerId)).text, "B report");
  const expected = [
    [a.workerId, "stopped", "Worker A"],
    [b.workerId, "replied", "Worker B"],
  ];
  assert.deepEqual(await p.workers(), expected);
  await p.checkProjection();
  assert.deepEqual(
    (await p.events()).filter((e) => e.type === "run.started").map((e) => e.workerId),
    [a.workerId, b.workerId],
  );
  assert.deepEqual(
    (await p.events())
      .filter((e) => e.type === "run.ended")
      .map((e) => [e.workerId, e.data.outcome]),
    expected.map(([workerId, outcome]) => [workerId, outcome]),
  );
});

test("the SDK merges concurrent to-do checks, and live events keep Worker progress until requirements change", async (t) => {
  const p = await parallelTicket(t, 2);
  const brief = await p.update({
    todos: [{ text: "Review" }, { text: "Verify" }],
  });
  const [a, b] = await Promise.all([p.dispatch("A"), p.dispatch("B")]);
  await waitFor(() => p.entered.size === 2, "both reviewing the brief");
  await Promise.all([
    p.update({ todos: [{ id: TodoId.from(1), done: true }] }),
    p.update({ todos: [{ id: TodoId.from(2), done: true }] }),
  ]);
  const checked = await p.ticket();
  assert.equal(checked.specVersion, brief.specVersion);
  assert.deepEqual(
    new Map(checked.workers.map(({ id, title }) => [id, title])),
    new Map([
      [a.workerId, "Worker A"],
      [b.workerId, "Worker B"],
    ]),
  );
  const checkedSummary = (await p.client.getProjectState(p.projectId)).tickets[0];
  assert.deepEqual(
    checkedSummary?.workerProgress,
    checked.workers.map(({ id, title }) => ({ workerId: id, title, status: "running" })),
  );
  assert.deepEqual(
    checked.todos.map((todo) => todo.done),
    [true, true],
  );
  const correction = await p.update({ todos: [{ id: TodoId.from(1), done: false }] });
  assert.deepEqual(
    correction.todos.map((todo) => todo.done),
    [false, true],
  );
  await p.checkProjection();
  p.release("A");
  p.release("B");
  await waitFor(async () => ticketActivity(await p.ticket()) === "replied", "both reports");
  const replied = await p.ticket();
  assert.deepEqual(
    [a.workerId, b.workerId].map((id) => {
      const w = replied.workers.find((item) => item.id === id);
      return [w?.reply?.specVersion, w?.reply?.summary];
    }),
    [
      [brief.specVersion, "A report"],
      [brief.specVersion, "B report"],
    ],
  );
  const revised = await p.update({ body: "Use the new sample." });
  assert.equal(revised.specVersion, brief.specVersion + 1);
  const revisedSummary = (await p.client.getProjectState(p.projectId)).tickets[0];
  assert.equal(revisedSummary?.workerProgress, undefined);
  assert.deepEqual(
    revised.workers.map(({ status, reply }) => [status, reply?.specVersion]),
    [
      ["replied", brief.specVersion],
      ["replied", brief.specVersion],
    ],
  );
  await p.checkProjection();
});

test("HTTP whole-Ticket stop cancels active, queued and service work while done reports ticket_busy", async (t) => {
  const p = await parallelTicket(t, 1);
  const a = await p.dispatch("launch service");
  const owner = { kind: "ticket", ticketId: p.ticketId, workerId: a.workerId } as const;
  const task = async () => {
    const [service] = (await p.client.listTasks(p.projectId, owner)).tasks;
    assert.ok(service);
    return (await p.client.readTask(p.projectId, owner, service.id)).task;
  };
  await waitFor(
    async () =>
      ticketActivity(await p.ticket()) === "replied" && (await task()).status === "running",
    "A delivered a persistent service",
  );
  await assert.rejects(
    p.update({
      status: "done",
      acceptance: { reportWorkers: [a.workerId], conclusion: "pass" },
    }),
    { code: "ticket_busy" },
  );
  const b = await p.dispatch("B");
  await waitFor(() => p.entered.has("B"), "B active");
  const c = await p.dispatch("C");
  await waitFor(
    async () =>
      (await p.events()).some((e) => e.type === "run.queued" && e.workerId === c.workerId),
    "C queued behind B",
  );
  const before = await p.ticket();
  assert.equal(before.activeTasks, 1);
  assert.equal(before.workers.at(-1)?.id, c.workerId);
  assert.deepEqual(
    before.workers.map((w) => w.status),
    ["replied", "running", "queued"],
  );
  const stop = { status: "stopped", allWorkers: true } as const;
  await assert.rejects(p.stop({ ...stop, workerId: c.workerId }), apiError(400, "invalid_request"));
  await assert.rejects(
    p.stop({ ...stop, expectedRevision: before.revision - 1 }),
    apiError(409, "revision_conflict"),
  );
  const stopping = await p.stop({ ...stop, expectedRevision: before.revision });
  assert.equal(ticketActivity(stopping), "stopping");
  assert.deepEqual(
    stopping.workers.map((w) => w.status),
    ["stopping", "stopping", "stopped"],
  );
  assert.equal(stopping.status, "stopped");
  await waitFor(async () => ticketActivity(await p.ticket()) === undefined, "all work stopped");
  const stopped = await p.ticket();
  assert.equal(stopped.activeTasks, 0);
  assert.deepEqual(
    stopped.workers.map((w) => w.status),
    ["stopped", "stopped", "stopped"],
  );
  assert.deepEqual([...p.aborted], ["B"]);
  assert.equal(p.entered.has("C"), false);
  assert.equal((await task()).status, "cancelled");
  assert.deepEqual(await p.stop(stop), stopped);
  assert.equal((await p.result(a.workerId)).text, undefined);
  assert.deepEqual(await p.workers(), [
    [a.workerId, "stopped", "Worker launch service"],
    [b.workerId, "stopped", "Worker B"],
    [c.workerId, "stopped", "Worker C"],
  ]);
  await p.checkProjection();
  const allEnded = (await p.events()).filter((e) => e.type === "run.ended");
  assert.ok(allEnded.some((e) => e.workerId === a.workerId && e.data.outcome === "replied"));
  assert.deepEqual(
    new Set(allEnded.filter((e) => e.data.outcome === "stopped").map((e) => e.workerId)),
    new Set([a.workerId, b.workerId, c.workerId]),
  );
});

test("Router acceptance adopts chosen Worker reports, reaches live events and keeps history across reopen", async (t) => {
  const p = await parallelTicket(t, 2);
  const a = await p.dispatch("A");
  const b = await p.dispatch("B");
  await waitFor(() => p.entered.size === 2, "both Workers active");
  const chosen = { reportWorkers: [a.workerId], conclusion: "pass" };
  await assert.rejects(p.update({ status: "done", acceptance: chosen }), { code: "ticket_busy" });
  assert.deepEqual((await p.ticket()).acceptances, []);
  p.release("A");
  p.release("B");
  await waitFor(async () => ticketActivity(await p.ticket()) === "replied", "both reports");
  await assert.rejects(p.update({ status: "done", acceptance: chosen }), { code: "ticket_busy" });
  await p.client.sendRouterMessage(p.projectId, { text: `Review ${a.workerId}` });
  await waitFor(
    async () => (await p.ticket()).workers.find((w) => w.id === a.workerId)?.status === "reported",
    "Router saved A's report",
  );
  assert.equal((await p.ticket()).workers[0]?.reply?.description, `Accepted ${a.workerId}`);
  await p.stop({ status: "stopped", workerId: b.workerId });
  await waitFor(
    async () => (await p.ticket()).workers.find((w) => w.id === b.workerId)?.status === "stopped",
    "B assignment stopped while awaiting feedback",
  );
  assert.equal(ticketActivity(await p.ticket()), "reported");
  await assert.rejects(
    p.update({
      status: "done",
      acceptance: { reportWorkers: [b.workerId] },
    }),
    { code: "invalid_request" },
  );
  await assert.rejects(
    p.update({
      status: "done",
      acceptance: { reportWorkers: [] },
    }),
    { code: "invalid_request" },
  );
  const first = await p.update({
    status: "done",
    acceptance: chosen,
  });
  const [firstAcceptance] = first.acceptances;
  assert.ok(firstAcceptance);
  assert.equal(firstAcceptance.by, "router");
  assert.equal(firstAcceptance.specVersion, first.specVersion);
  assert.deepEqual(firstAcceptance.reportWorkers, [a.workerId]);
  assert.equal(firstAcceptance.conclusion, "pass");
  const summary = async () => (await p.client.getProjectState(p.projectId)).tickets[0];
  assert.deepEqual((await summary())?.accepted, { at: firstAcceptance.at, text: "pass" });
  await p.checkProjection();
  const draft = await p.update({ status: "open" });
  assert.equal(draft.workers.length, 2);
  assert.equal((await summary())?.accepted, undefined);
  await p.checkProjection();
  const c = await p.dispatch("C");
  await waitFor(() => p.entered.has("C"), "reopened Worker active");
  await p.checkProjection();
  p.release("C");
  await waitFor(async () => ticketActivity(await p.ticket()) === "replied", "reopened report");
  const secondChoice = { reportWorkers: [c.workerId], conclusion: "pass" };
  await p.client.sendRouterMessage(p.projectId, { text: `Review ${c.workerId}` });
  await waitFor(
    async () => (await p.ticket()).workers.find((w) => w.id === c.workerId)?.status === "reported",
    "Router saved C's report",
  );
  const second = await p.update({
    status: "done",
    acceptance: secondChoice,
  });
  const secondAcceptance = second.acceptances.at(-1);
  assert.ok(secondAcceptance);
  assert.ok(secondAcceptance.revision > firstAcceptance.revision);
  assert.deepEqual(secondAcceptance.reportWorkers, [c.workerId]);
  assert.deepEqual((await summary())?.accepted, { at: secondAcceptance.at, text: "pass" });
  await p.checkProjection();
  assert.deepEqual((await p.ticket()).acceptances, [firstAcceptance, secondAcceptance]);
});
