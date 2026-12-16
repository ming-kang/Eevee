import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import {
  applyEvent,
  type EeveeEvent,
  type ProjectState,
  type UpdateTicketRequest,
} from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { lastMessage, messageText, startTestEngine, waitFor } from "./helpers.ts";

function apiError(status: number, code?: string) {
  return (error: unknown) =>
    error instanceof EeveeApiError &&
    error.status === status &&
    (!code || error.error.code === code);
}

async function parallelTicket(t: TestContext, maxActiveWorkers: number) {
  let reviewTicketId = "";
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const entered = new Set<string>();
  const aborted = new Set<string>();
  const engine = await startTestEngine({
    maxActiveWorkers,
    responseFactory: async (context, options) => {
      const last = lastMessage(context);
      const text = last?.role === "user" ? messageText(last) : "";
      const review = /^Review run ([1-9][0-9]*)$/.exec(text);
      if (review) {
        const run = Number(review[1]);
        return reply(
          [
            call("report", {
              action: "approve",
              ticketId: reviewTicketId,
              reportId: `R-${String(run).padStart(5, "0")}`,
              description: `Accepted run ${run}`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (text.endsWith("\n\nlaunch service")) {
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
  const streamAbort = new AbortController();
  const events: EeveeEvent[] = [];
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
  const ticketId = (await client.createTicket(projectId, { title: "Shared Ticket" })).ticket.id;
  reviewTicketId = ticketId;
  stream = (async () => {
    for await (const frame of client.streamProjectEvents(projectId, {
      signal: streamAbort.signal,
    })) {
      if (frame.type === "snapshot") state = frame.state;
      if (frame.type === "event" && state) {
        state = applyEvent(state, frame.event);
        if (frame.event.ticketId === ticketId) events.push(frame.event);
      }
    }
  })();
  await waitFor(() => !!state, "initial Project SSE snapshot");
  async function checkProjection() {
    const current = (await client.getProjectState(projectId)).tickets[0];
    await waitFor(
      () => state?.tickets[0]?.last?.seq === current?.last?.seq,
      "Project SSE catches up",
    );
    assert.deepEqual(state?.tickets[0], current);
  }
  return {
    client,
    projectId,
    ticketId,
    events,
    aborted,
    entered,
    checkProjection,
    dispatch(label: string) {
      if (label !== "launch service") gates.set(label, Promise.withResolvers<void>());
      return client.sendTicket(projectId, ticketId, {
        target: { kind: "start", title: `Worker ${label}` },
        content: label,
      });
    },
    release: (label: string) => gates.get(label)?.resolve(),
    ticket: async () => (await client.getTicket(projectId, ticketId)).ticket,
    update: async (input: UpdateTicketRequest) =>
      (await client.updateTicket(projectId, ticketId, input)).ticket,
    result: async (run: number) => (await client.getTicketResult(projectId, ticketId, run)).result,
    results: async () =>
      (await client.listTicketResults(projectId, ticketId, { limit: 10 })).results.map((r) => [
        r.run,
        r.conversationId,
        r.outcome,
        r.workerTitle,
      ]),
  };
}

test("HTTP stops only the targeted concurrent Worker; SSE attributes both runs and matches the snapshot", async (t) => {
  const p = await parallelTicket(t, 2);
  const a = await p.dispatch("A");
  await waitFor(() => p.entered.has("A"), "A active");
  const b = await p.dispatch("B");
  await waitFor(() => p.entered.has("B"), "B active concurrently");
  assert.notEqual(a.conversationId, b.conversationId);
  assert.deepEqual(
    (await p.ticket()).workers.map((w) => [w.conversationId, w.n, w.status]),
    [
      [a.conversationId, 1, "running"],
      [b.conversationId, 2, "running"],
    ],
  );
  await p.checkProjection();
  const stop = { status: "stopped", conversationId: a.conversationId, run: a.run } as const;
  await assert.rejects(p.update({ status: "done" }), apiError(409, "ticket_busy"));
  await assert.rejects(
    p.update({ status: "stopped" } as UpdateTicketRequest),
    apiError(400, "invalid_request"),
  );
  await assert.rejects(
    p.update({ ...stop, conversationId: 999999 }),
    apiError(404, "ticket_not_found"),
  );
  await assert.rejects(p.update({ ...stop, run: b.run }), apiError(409, "ticket_busy"));
  const stopping = await p.update(stop);
  assert.equal(stopping.status, "running");
  assert.deepEqual(
    stopping.workers.map((w) => w.status),
    ["stopping", "running"],
  );
  await waitFor(async () => (await p.ticket()).workers[0]?.status === "stopped", "only A stopped");
  assert.deepEqual([...p.aborted], ["A"]);
  assert.equal((await p.ticket()).status, "running");
  await assert.rejects(p.update({ status: "done" }), apiError(409, "ticket_busy"));
  assert.equal((await p.result(a.run)).text, undefined);
  await assert.rejects(p.result(b.run), apiError(404, "ticket_not_found"));
  await p.checkProjection();
  p.release("B");
  await waitFor(async () => (await p.ticket()).status === "review", "B reports after A stopped");
  assert.equal((await p.result(b.run)).text, "B report");
  const expected = [
    [1, a.conversationId, "stopped", "Worker A"],
    [2, b.conversationId, "review", "Worker B"],
  ];
  assert.deepEqual(await p.results(), expected.toReversed());
  await p.checkProjection();
  assert.deepEqual(
    p.events.filter((e) => e.type === "run.started").map((e) => [e.run, e.conversationId]),
    [
      [1, a.conversationId],
      [2, b.conversationId],
    ],
  );
  assert.deepEqual(
    p.events
      .filter((e) => e.type === "run.ended")
      .map((e) => [e.run, e.conversationId, e.data.outcome]),
    expected.map(([run, conversationId, outcome]) => [run, conversationId, outcome]),
  );
});

test("the SDK merges concurrent to-do checks, and SSE keeps Worker progress until requirements change", async (t) => {
  const p = await parallelTicket(t, 2);
  const brief = await p.update({
    todos: [{ text: "Review" }, { text: "Verify" }],
  });
  const [a, b] = await Promise.all([p.dispatch("A"), p.dispatch("B")]);
  await waitFor(() => p.entered.size === 2, "both reviewing the brief");
  await Promise.all([p.update({ check: ["t1"] }), p.update({ check: ["t2"] })]);
  const checked = await p.ticket();
  assert.equal(checked.specVersion, brief.specVersion);
  assert.equal("progress" in checked, false);
  assert.deepEqual(
    checked.workers
      .map((worker) => [worker.conversationId, worker.n, worker.title])
      .sort((x, y) => Number(x[0]) - Number(y[0])),
    [
      [a.conversationId, a.run, "Worker A"],
      [b.conversationId, b.run, "Worker B"],
    ].sort((x, y) => Number(x[0]) - Number(y[0])),
  );
  const checkedSummary = (await p.client.getProjectState(p.projectId)).tickets[0];
  assert.deepEqual(
    checkedSummary?.workerProgress,
    [
      { conversationId: a.conversationId, run: a.run, title: "Worker A" },
      { conversationId: b.conversationId, run: b.run, title: "Worker B" },
    ].sort((x, y) => x.conversationId - y.conversationId),
  );
  assert.deepEqual(
    checked.todos.map((todo) => todo.done),
    [true, true],
  );
  await assert.rejects(
    p.update({ todos: brief.todos, expectedRevision: brief.revision }),
    apiError(409, "conflict"),
  );
  await assert.rejects(p.update({ todos: brief.todos }), apiError(400, "invalid_request"));
  const correction = await p.update({ uncheck: ["t1"] });
  assert.deepEqual(
    correction.todos.map((todo) => todo.done),
    [false, true],
  );
  await p.checkProjection();
  p.release("A");
  p.release("B");
  await waitFor(async () => (await p.ticket()).status === "review", "both reports");
  const revised = await p.update({ body: "Use the new sample." });
  assert.equal(revised.specVersion, brief.specVersion + 1);
  assert.equal("progress" in revised, false);
  const revisedSummary = (await p.client.getProjectState(p.projectId)).tickets[0];
  assert.equal(revisedSummary?.workerProgress, undefined);
  assert.equal(revised.workers.at(-1)?.reportSpecVersion, brief.specVersion);
  for (const { run } of [a, b]) assert.equal((await p.result(run)).specVersion, brief.specVersion);
  await p.checkProjection();
});

test("HTTP whole-Ticket stop cancels active, queued and service work while done reports ticket_busy", async (t) => {
  const p = await parallelTicket(t, 1);
  const a = await p.dispatch("launch service");
  const owner = { kind: "ticket", ticketId: p.ticketId, conversationId: a.conversationId } as const;
  const task = async () => (await p.client.readTask(p.projectId, owner, "task-1")).task;
  await waitFor(
    async () => (await p.ticket()).status === "review" && (await task()).status === "running",
    "A delivered a persistent service",
  );
  await assert.rejects(
    p.update({
      status: "done",
      expectedRevision: (await p.ticket()).revision,
      acceptance: { runs: [a.run], conclusion: "pass" },
    }),
    apiError(409, "ticket_busy"),
  );
  const b = await p.dispatch("B");
  await waitFor(() => p.entered.has("B"), "B active");
  const c = await p.dispatch("C");
  await waitFor(
    () =>
      p.events.some(
        (e) => e.type === "run.queued" && e.run === c.run && e.conversationId === c.conversationId,
      ),
    "C queued behind B",
  );
  const before = await p.ticket();
  assert.equal(before.activeTasks, 1);
  assert.equal(before.workers.at(-1)?.n, c.run);
  assert.deepEqual(
    before.workers.map((w) => w.status),
    ["review", "running", "running"],
  );
  const stop = { status: "stopped", allWorkers: true } as const;
  await assert.rejects(
    p.update({ ...stop, conversationId: c.conversationId, run: c.run }),
    apiError(400, "invalid_request"),
  );
  await assert.rejects(
    p.update({ ...stop, expectedRevision: before.revision - 1 }),
    apiError(409, "conflict"),
  );
  const stopping = await p.update({ ...stop, expectedRevision: before.revision });
  assert.equal(stopping.status, "stopping");
  assert.deepEqual(
    stopping.workers.map((w) => w.status),
    ["review", "stopping", "stopped"],
  );
  await waitFor(async () => (await p.ticket()).status === "stopped", "all work stopped");
  const stopped = await p.ticket();
  assert.equal(stopped.activeTasks, 0);
  assert.deepEqual(
    stopped.workers.map((w) => w.status),
    ["review", "stopped", "stopped"],
  );
  assert.deepEqual([...p.aborted], ["B"]);
  assert.equal(p.entered.has("C"), false);
  assert.equal((await task()).status, "cancelled");
  assert.deepEqual(await p.update(stop), stopped);
  assert.equal((await p.result(a.run)).text, "Service ready.");
  const expected = [
    [3, c.conversationId, "stopped", "Worker C"],
    [2, b.conversationId, "stopped", "Worker B"],
    [1, a.conversationId, "review", "Worker launch service"],
  ];
  assert.deepEqual(await p.results(), expected);
  await p.checkProjection();
  const ended = p.events
    .filter((e) => e.type === "run.ended")
    .sort((x, y) => (y.run ?? 0) - (x.run ?? 0));
  assert.deepEqual(
    ended.map((e) => [e.run, e.conversationId, e.data.outcome]),
    expected.map(([run, conversationId, outcome]) => [run, conversationId, outcome]),
  );
});

test("HTTP acceptance adopts chosen runs, projects through SSE and keeps history across reopen", async (t) => {
  const p = await parallelTicket(t, 2);
  const a = await p.dispatch("A");
  const b = await p.dispatch("B");
  await waitFor(() => p.entered.size === 2, "both Workers active");
  assert.deepEqual([a.run, b.run], [1, 2]);
  const active = await p.ticket();
  const chosen = { runs: [a.run], conclusion: "pass" };
  await assert.rejects(
    p.update({ status: "done", expectedRevision: active.revision - 1, acceptance: chosen }),
    apiError(409, "conflict"),
  );
  await assert.rejects(
    p.update({ status: "done", expectedRevision: active.revision, acceptance: chosen }),
    apiError(409, "ticket_busy"),
  );
  assert.equal((await p.ticket()).acceptance, undefined);
  p.release("A");
  p.release("B");
  await waitFor(async () => (await p.ticket()).status === "review", "both reports");
  const ready = await p.ticket();
  await assert.rejects(
    p.update({ status: "done", expectedRevision: ready.revision, acceptance: chosen }),
    apiError(400, "invalid_request"),
  );
  await p.client.sendRouterMessage(p.projectId, { text: `Review run ${a.run}` });
  await waitFor(async () => (await p.result(a.run)).accepted === true, "Router accepted A");
  await assert.rejects(
    p.update({
      status: "done",
      expectedRevision: (await p.ticket()).revision,
      acceptance: { runs: [b.run] },
    }),
    apiError(400, "invalid_request"),
  );
  const first = await p.update({
    status: "done",
    expectedRevision: (await p.ticket()).revision,
    acceptance: chosen,
  });
  const firstAcceptance = first.acceptance;
  assert.ok(firstAcceptance);
  assert.equal(firstAcceptance.by, "user");
  assert.equal(firstAcceptance.specVersion, first.specVersion);
  assert.deepEqual(firstAcceptance.runs, [a.run]);
  assert.equal(firstAcceptance.conclusion, "pass");
  const summary = async () => (await p.client.getProjectState(p.projectId)).tickets[0];
  assert.deepEqual((await summary())?.acceptance, firstAcceptance);
  await p.checkProjection();
  const draft = await p.update({ status: "draft", expectedRevision: first.revision });
  assert.equal(draft.status, "draft");
  assert.equal(draft.workers.length, 2);
  assert.equal((await summary())?.acceptance, undefined);
  await p.checkProjection();
  const c = await p.dispatch("C");
  await waitFor(() => p.entered.has("C"), "reopened Worker active");
  assert.equal((await summary())?.acceptance, undefined);
  assert.equal((await p.ticket()).acceptance, undefined);
  await p.checkProjection();
  p.release("C");
  await waitFor(async () => (await p.ticket()).status === "review", "reopened report");
  const secondChoice = { runs: [c.run], conclusion: "pass" };
  await p.client.sendRouterMessage(p.projectId, { text: `Review run ${c.run}` });
  await waitFor(async () => (await p.result(c.run)).accepted === true, "Router accepted C");
  const reopened = await p.ticket();
  await assert.rejects(
    p.update({ status: "done", expectedRevision: first.revision, acceptance: secondChoice }),
    apiError(409, "conflict"),
  );
  assert.deepEqual(await p.ticket(), reopened);
  const second = await p.update({
    status: "done",
    expectedRevision: (await p.ticket()).revision,
    acceptance: secondChoice,
  });
  const secondAcceptance = second.acceptance;
  assert.ok(secondAcceptance);
  assert.deepEqual([first.status, second.status], ["done", "done"]);
  assert.ok(secondAcceptance.revision > firstAcceptance.revision);
  assert.deepEqual(secondAcceptance.runs, [c.run]);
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
