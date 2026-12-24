import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import {
  applyProjectChange,
  isReport,
  type ProjectId,
  type ProjectState,
  type StopTicketRequest,
  type TicketId,
  TodoId,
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
        const { result } = await clientRef.getTicketResult(
          reviewProjectId,
          reviewTicketId,
          workerId,
        );
        return reply([call("report", saveReportArgs(result, `Accepted ${workerId}`))], {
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
    result: async (workerId: WorkerId) =>
      (await client.getTicketResult(projectId, ticketId, workerId)).result,
    results: async () =>
      (await client.listTicketResults(projectId, ticketId, { limit: 10 })).results.map((r) => [
        r.dispatchNo,
        r.workerId,
        r.outcome,
        r.workerTitle,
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
    (await p.ticket()).workers.map((w) => [w.id, w.dispatchNo, w.status]),
    [
      [a.workerId, 1, "running"],
      [b.workerId, 2, "running"],
    ],
  );
  await p.checkProjection();
  const stop = { status: "stopped", workerId: a.workerId } as const;
  const accept = async () =>
    p.update({
      status: "done",
      expectedRevision: (await p.ticket()).revision,
      acceptance: { reportWorkers: [b.workerId] },
    });
  await assert.rejects(accept(), { code: "ticket_busy" });
  await assert.rejects(
    p.stop({ ...stop, workerId: WorkerId.from(999999) }),
    apiError(404, "ticket_not_found"),
  );
  const stopping = await p.stop(stop);
  assert.equal(stopping.status, "running");
  assert.deepEqual(
    stopping.workers.map((w) => w.status),
    ["stopping", "running"],
  );
  await waitFor(async () => (await p.ticket()).workers[0]?.status === "stopped", "only A stopped");
  assert.deepEqual([...p.aborted], ["A"]);
  assert.equal((await p.ticket()).status, "running");
  await assert.rejects(accept(), { code: "ticket_busy" });
  assert.equal((await p.result(a.workerId)).text, undefined);
  await assert.rejects(p.result(b.workerId), apiError(404, "ticket_not_found"));
  await p.checkProjection();
  p.release("B");
  await waitFor(async () => (await p.ticket()).status === "review", "B reports after A stopped");
  assert.equal((await p.result(b.workerId)).text, "B report");
  const expected = [
    [1, a.workerId, "stopped", "Worker A"],
    [2, b.workerId, "review", "Worker B"],
  ];
  assert.deepEqual(await p.results(), expected.toReversed());
  await p.checkProjection();
  assert.deepEqual(
    (await p.events())
      .filter((e) => e.type === "run.started")
      .map((e) => [e.dispatchNo, e.workerId]),
    [
      [1, a.workerId],
      [2, b.workerId],
    ],
  );
  assert.deepEqual(
    (await p.events())
      .filter((e) => e.type === "run.ended")
      .map((e) => [e.dispatchNo, e.workerId, e.data.outcome]),
    expected.map(([dispatchNo, workerId, outcome]) => [dispatchNo, workerId, outcome]),
  );
});

test("the SDK merges concurrent to-do checks, and live events keep Worker progress until requirements change", async (t) => {
  const p = await parallelTicket(t, 2);
  const brief = await p.update({
    todos: [{ text: "Review" }, { text: "Verify" }],
  });
  const [a, b] = await Promise.all([p.dispatch("A"), p.dispatch("B")]);
  await waitFor(() => p.entered.size === 2, "both reviewing the brief");
  await Promise.all([p.update({ check: [TodoId.from(1)] }), p.update({ check: [TodoId.from(2)] })]);
  const checked = await p.ticket();
  assert.equal(checked.specVersion, brief.specVersion);
  assert.deepEqual(
    checked.workers.map(({ id, dispatchNo, title }) => ({ workerId: id, dispatchNo, title })),
    [
      { workerId: a.workerId, dispatchNo: a.dispatchNo, title: "Worker A" },
      { workerId: b.workerId, dispatchNo: b.dispatchNo, title: "Worker B" },
    ].sort((x, y) => x.dispatchNo - y.dispatchNo),
  );
  const checkedSummary = (await p.client.getProjectState(p.projectId)).tickets[0];
  assert.deepEqual(
    checkedSummary?.workerProgress,
    checked.workers.map(({ id, dispatchNo, title }) => ({ workerId: id, dispatchNo, title })),
  );
  assert.deepEqual(
    checked.todos.map((todo) => todo.done),
    [true, true],
  );
  await assert.rejects(p.update({ todos: brief.todos, expectedRevision: brief.revision }), {
    code: "revision_conflict",
  });
  await assert.rejects(p.update({ todos: brief.todos }), { code: "invalid_request" });
  const correction = await p.update({ uncheck: [TodoId.from(1)] });
  assert.deepEqual(
    correction.todos.map((todo) => todo.done),
    [false, true],
  );
  await p.checkProjection();
  p.release("A");
  p.release("B");
  await waitFor(async () => (await p.ticket()).status === "review", "both reports");
  const replied = await p.ticket();
  assert.deepEqual(
    [a.workerId, b.workerId].map((id) => {
      const w = replied.workers.find((item) => item.id === id);
      return [w?.replySpecVersion, w?.replySummary];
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
  assert.equal(revised.workers.at(-1)?.replySpecVersion, brief.specVersion);
  for (const { workerId } of [a, b]) {
    const result = await p.result(workerId);
    assert.equal(result.specVersion, brief.specVersion);
    assert.equal(isReport(result), false);
  }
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
    async () => (await p.ticket()).status === "review" && (await task()).status === "running",
    "A delivered a persistent service",
  );
  await assert.rejects(
    p.update({
      status: "done",
      expectedRevision: (await p.ticket()).revision,
      acceptance: { reportWorkers: [a.workerId], conclusion: "pass" },
    }),
    { code: "ticket_busy" },
  );
  const b = await p.dispatch("B");
  await waitFor(() => p.entered.has("B"), "B active");
  const c = await p.dispatch("C");
  await waitFor(
    async () =>
      (await p.events()).some(
        (e) =>
          e.type === "run.queued" && e.dispatchNo === c.dispatchNo && e.workerId === c.workerId,
      ),
    "C queued behind B",
  );
  const before = await p.ticket();
  assert.equal(before.activeTasks, 1);
  assert.equal(before.workers.at(-1)?.dispatchNo, c.dispatchNo);
  assert.deepEqual(
    before.workers.map((w) => w.status),
    ["review", "running", "running"],
  );
  const stop = { status: "stopped", allWorkers: true } as const;
  await assert.rejects(p.stop({ ...stop, workerId: c.workerId }), apiError(400, "invalid_request"));
  await assert.rejects(
    p.stop({ ...stop, expectedRevision: before.revision - 1 }),
    apiError(409, "revision_conflict"),
  );
  const stopping = await p.stop({ ...stop, expectedRevision: before.revision });
  assert.equal(stopping.status, "stopping");
  assert.deepEqual(
    stopping.workers.map((w) => w.status),
    ["stopping", "stopping", "stopped"],
  );
  await waitFor(async () => (await p.ticket()).status === "stopped", "all work stopped");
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
  const aResult = await p.result(a.workerId);
  assert.equal(aResult.outcome, "stopped");
  assert.equal(aResult.text, undefined);
  assert.equal(isReport(aResult), false);
  const expected = [
    [3, c.workerId, "stopped", "Worker C"],
    [2, b.workerId, "stopped", "Worker B"],
    [1, a.workerId, "stopped", "Worker launch service"],
  ];
  assert.deepEqual(await p.results(), expected);
  await p.checkProjection();
  const allEnded = (await p.events()).filter((e) => e.type === "run.ended");
  assert.ok(
    allEnded.some(
      (e) =>
        e.dispatchNo === a.dispatchNo && e.workerId === a.workerId && e.data.outcome === "review",
    ),
  );
  const ended = allEnded
    .filter((e) => e.data.outcome === "stopped")
    .sort((x, y) => (y.dispatchNo ?? 0) - (x.dispatchNo ?? 0));
  assert.deepEqual(
    ended.map((e) => [e.dispatchNo, e.workerId, e.data.outcome]),
    expected.map(([dispatchNo, workerId, outcome]) => [dispatchNo, workerId, outcome]),
  );
});

test("Router acceptance adopts chosen Worker reports, reaches live events and keeps history across reopen", async (t) => {
  const p = await parallelTicket(t, 2);
  const a = await p.dispatch("A");
  const b = await p.dispatch("B");
  await waitFor(() => p.entered.size === 2, "both Workers active");
  const active = await p.ticket();
  const chosen = { reportWorkers: [a.workerId], conclusion: "pass" };
  await assert.rejects(
    p.update({ status: "done", expectedRevision: active.revision - 1, acceptance: chosen }),
    { code: "revision_conflict" },
  );
  await assert.rejects(
    p.update({ status: "done", expectedRevision: active.revision, acceptance: chosen }),
    { code: "ticket_busy" },
  );
  assert.equal((await p.ticket()).acceptance, undefined);
  p.release("A");
  p.release("B");
  await waitFor(async () => (await p.ticket()).status === "review", "both reports");
  const ready = await p.ticket();
  await assert.rejects(
    p.update({ status: "done", expectedRevision: ready.revision, acceptance: chosen }),
    { code: "ticket_busy" },
  );
  assert.equal(isReport(await p.result(a.workerId)), false);
  await p.client.sendRouterMessage(p.projectId, { text: `Review ${a.workerId}` });
  await waitFor(
    async () => (await p.ticket()).workers.find((w) => w.id === a.workerId)?.status === "reported",
    "Router saved A's report",
  );
  assert.equal(isReport(await p.result(a.workerId)), true);
  assert.equal((await p.result(a.workerId)).description, `Accepted ${a.workerId}`);
  await p.stop({ status: "stopped", workerId: b.workerId });
  await waitFor(
    async () => (await p.ticket()).workers.find((w) => w.id === b.workerId)?.status === "stopped",
    "B assignment stopped while awaiting feedback",
  );
  assert.equal((await p.ticket()).status, "review");
  await assert.rejects(
    p.update({
      status: "done",
      expectedRevision: (await p.ticket()).revision,
      acceptance: { reportWorkers: [b.workerId] },
    }),
    { code: "invalid_request" },
  );
  await assert.rejects(
    p.update({
      status: "done",
      expectedRevision: (await p.ticket()).revision,
      acceptance: { reportWorkers: [] },
    }),
    { code: "invalid_request" },
  );
  const first = await p.update({
    status: "done",
    expectedRevision: (await p.ticket()).revision,
    acceptance: chosen,
  });
  const firstAcceptance = first.acceptance;
  assert.ok(firstAcceptance);
  assert.equal(firstAcceptance.by, "router");
  assert.equal(firstAcceptance.specVersion, first.specVersion);
  assert.deepEqual(firstAcceptance.reportWorkers, [a.workerId]);
  assert.equal(firstAcceptance.conclusion, "pass");
  const summary = async () => (await p.client.getProjectState(p.projectId)).tickets[0];
  assert.deepEqual((await summary())?.acceptance, firstAcceptance);
  await p.checkProjection();
  const draft = await p.update({ status: "draft", expectedRevision: first.revision });
  assert.equal(draft.workers.length, 2);
  assert.equal((await summary())?.acceptance, undefined);
  await p.checkProjection();
  const c = await p.dispatch("C");
  await waitFor(() => p.entered.has("C"), "reopened Worker active");
  await p.checkProjection();
  p.release("C");
  await waitFor(async () => (await p.ticket()).status === "review", "reopened report");
  const secondChoice = { reportWorkers: [c.workerId], conclusion: "pass" };
  await p.client.sendRouterMessage(p.projectId, { text: `Review ${c.workerId}` });
  await waitFor(
    async () => (await p.ticket()).workers.find((w) => w.id === c.workerId)?.status === "reported",
    "Router saved C's report",
  );
  assert.equal(isReport(await p.result(c.workerId)), true);
  const reopened = await p.ticket();
  await assert.rejects(
    p.update({ status: "done", expectedRevision: first.revision, acceptance: secondChoice }),
    { code: "revision_conflict" },
  );
  assert.deepEqual(await p.ticket(), reopened);
  const second = await p.update({
    status: "done",
    expectedRevision: (await p.ticket()).revision,
    acceptance: secondChoice,
  });
  const secondAcceptance = second.acceptance;
  assert.ok(secondAcceptance);
  assert.ok(secondAcceptance.revision > firstAcceptance.revision);
  assert.deepEqual(secondAcceptance.reportWorkers, [c.workerId]);
  assert.deepEqual((await summary())?.acceptance, secondAcceptance);
  await p.checkProjection();
  const list = (before?: number) =>
    p.client.listTicketAcceptances(p.projectId, p.ticketId, { before, limit: 1 });
  assert.deepEqual(await list(), { acceptances: [secondAcceptance], more: true });
  assert.deepEqual(await list(secondAcceptance.revision), {
    acceptances: [firstAcceptance],
    more: false,
  });
  assert.deepEqual(await list(firstAcceptance.revision), { acceptances: [], more: false });
});
