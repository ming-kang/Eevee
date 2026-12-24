import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { formatEeveeRef, parseEeveeRef, type UpdateTicketRequest, WorkerId } from "@eevee/protocol";
import { WorkerBindingDoc } from "../src/docs.ts";
import { routerDeliveryViewInTx } from "../src/router-tickets.ts";
import { requireTicketInTx } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  routerUpdateTicket,
  saveReport,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("WorkerId reverse lookup validates membership, rejects cross-Ticket operations and retires on delete", async (t) => {
  const toolResults: { text: string; error: boolean }[] = [];
  let ticketBId = "";
  let workerAId = WorkerId.from(1);
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text === "Cross-ticket report.") {
        return reply(
          [
            call("report", {
              action: "describe",
              ticketId: ticketBId,
              workerId: workerAId,
              description: "Wrong ticket.",
            }),
            call("report", {
              action: "read",
              ticketId: ticketBId,
              workerId: workerAId,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult" && text.startsWith("Ticket t-")) return reply("Noted.");
      if (last?.role === "toolResult") {
        for (const message of ctx.messages.slice(-2)) {
          if (message.role === "toolResult")
            toolResults.push({ text: messageText(message), error: !!message.isError });
        }
        return reply("Noted.");
      }
      return reply(`Report for ${text}`);
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  const a = await startTicket(project, { title: "Alpha", prompt: "Work A." });
  const b = await startTicket(project, { title: "Beta", prompt: "Work B." });
  await waitFor(() => isProjectQuiet(project), "both reports");
  ticketBId = b.id;
  workerAId = a.workerId;

  assert.notEqual(a.workerId, b.workerId);
  assert.equal(a.worker.dispatchNo, 1);
  assert.equal(b.worker.dispatchNo, 1);
  assert.equal(WorkerId.from(workerConversationId(a.workerId)), a.workerId);
  assert.equal(await project.tickets.workerTicket(a.workerId), a.id);
  assert.equal(await project.tickets.workerTicket(b.workerId), b.id);
  assert.deepEqual(
    parseEeveeRef(formatEeveeRef({ kind: "worker", workerId: a.workerId, view: "report" })),
    {
      kind: "worker",
      workerId: a.workerId,
      view: "report",
    },
  );

  await saveReport(project, a.id, a.workerId);
  await saveReport(project, b.id, b.workerId, "Beta verified.");
  await assert.rejects(
    routerUpdateTicket(project, b.id, {
      status: "done",
      expectedRevision: (await project.tickets.get(b.id)).revision,
      acceptance: { reportWorkers: [a.workerId] },
    }),
    /not a Worker on/,
  );
  await assert.rejects(
    routerUpdateTicket(project, b.id, {
      status: "done",
      expectedRevision: (await project.tickets.get(b.id)).revision,
      acceptance: {
        reportWorkers: [b.workerId],
        artifacts: [{ title: "Cross", workerId: a.workerId }],
      },
    }),
    { code: "invalid_request", message: /Link findings only to cited evidence/ },
  );
  await assert.rejects(project.tickets.result(b.id, a.workerId), { code: "ticket_not_found" });
  await assert.rejects(project.tickets.entries(b.id, a.workerId, {}, 10), {
    code: "ticket_not_found",
  });
  await assert.rejects(project.tickets.watch(b.id, a.workerId), { code: "ticket_not_found" });
  await assert.rejects(
    project.tickets.observe(b.id, a.workerId, { advance: () => {}, end: () => {} }),
    { code: "ticket_not_found" },
  );
  await assert.rejects(project.tickets.stop(b.id, { status: "stopped", workerId: a.workerId }), {
    code: "ticket_not_found",
  });
  await assert.rejects(
    project.backgroundTasks.list({ kind: "ticket", ticketId: b.id, workerId: a.workerId }),
    { code: "ticket_not_found" },
  );
  await assert.rejects(project.tickets.workerTicket(WorkerId.from(ROOT_CONVERSATION_ID)), {
    code: "ticket_not_found",
  });

  await project.router.send("Cross-ticket report.");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.deepEqual(
    toolResults.map((item) => item.error),
    [true, true],
  );
  const savedA = await project.tickets.result(a.id, a.workerId);
  assert.equal(savedA.outcome, "review");
  assert.equal(savedA.description, "Verified.");
  assert.ok(!("accepted" in savedA));
  assert.deepEqual(
    (await project.tickets.results(b.id, { reportsOnly: true })).results.map((row) => row.workerId),
    [b.workerId],
  );

  const stopped = await project.tickets.stop(b.id, { status: "stopped", allWorkers: true });
  assert.equal(stopped.status, "stopped");
  await project.tickets.delete(b.id);
  await assert.rejects(project.tickets.workerTicket(b.workerId), { code: "ticket_not_found" });
  assert.equal(
    await project.harness.snapshot(WorkerBindingDoc, b.workerId, BACKGROUND_CONTEXT),
    undefined,
  );
  assert.equal(await project.tickets.workerTicket(a.workerId), a.id);
});

test("out-of-order completion preserves dispatchNo ordering, exact Worker attribution and same-revision replay compares real artifact fields", async (t) => {
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const f = await openTestProject({
    setup: async (dir) => {
      await mkdir(join(dir, "one"), { recursive: true });
      await mkdir(join(dir, "two"), { recursive: true });
      await writeFile(join(dir, "one", "report.md"), "one\n");
      await writeFile(join(dir, "two", "report.md"), "two\n");
    },
    config: (dir) => ({
      workspaces: [join(dir, "one"), join(dir, "two")],
      limits: { maxActiveWorkers: 2 },
    }),
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last?.role === "user" ? messageText(last) : "";
      const label = text.split("\n").at(-1) ?? "";
      const gate = gates.get(label);
      if (gate) {
        await gate.promise;
        return reply(`Evidence from ${label}.`);
      }
      return reply("Noted.");
    }),
  });
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    await f.close();
  });
  const { project } = f;
  const { id } = await routerCreateTicket(project, { title: "Parallel audit" });
  for (const label of ["First", "Second"]) gates.set(label, Promise.withResolvers<void>());
  const first = await routerSendTicket(project, id, { kind: "start", title: "First" }, "First");
  const second = await routerSendTicket(project, id, { kind: "start", title: "Second" }, "Second");
  gates.get("Second")?.resolve();
  await waitFor(
    async () => (await project.tickets.results(id)).results.length === 1,
    "Second first",
  );
  gates.get("First")?.resolve();
  await waitFor(() => isProjectQuiet(project), "First second");

  const page = await project.tickets.results(id);
  assert.deepEqual(
    page.results.map((row) => [row.dispatchNo, row.workerId, row.preview]),
    [
      [2, second.workerId, "Evidence from Second."],
      [1, first.workerId, "Evidence from First."],
    ],
  );
  await saveReport(project, id, first.workerId, "First evidence.");
  await saveReport(project, id, second.workerId, "Second evidence.");

  const current = await project.tickets.get(id);
  const acceptance = {
    reportWorkers: [first.workerId, second.workerId],
    conclusion: "Both verified.",
    artifacts: [
      { title: "One report", path: "report.md", line: 1, workerId: first.workerId },
      {
        title: "Two report",
        path: join(f.dir, "two", "report.md"),
        line: 1,
        workerId: second.workerId,
      },
    ],
  };
  const done = await routerUpdateTicket(project, id, {
    status: "done",
    expectedRevision: current.revision,
    acceptance,
  });
  assert.equal(done.status, "done");
  assert.deepEqual(done.acceptance?.reportWorkers, [first.workerId, second.workerId]);
  assert.deepEqual(
    done.acceptance?.artifacts?.map((item) => [item.workspace, item.workerId]),
    [
      [join(f.dir, "one"), first.workerId],
      [join(f.dir, "two"), second.workerId],
    ],
  );

  const replay = await routerUpdateTicket(project, id, {
    status: "done",
    expectedRevision: current.revision,
    acceptance: {
      conclusion: "Both verified.",
      reportWorkers: [first.workerId, second.workerId],
      artifacts: [
        { workerId: first.workerId, line: 1, path: "report.md", title: "One report" },
        {
          title: "Two report",
          path: join(f.dir, "two", "report.md"),
          line: 1,
          workerId: second.workerId,
        },
      ],
    },
  });
  assert.deepEqual(replay, done);

  const [oneItem, twoItem] = acceptance.artifacts;
  assert.ok(oneItem && twoItem);
  const conflicting: UpdateTicketRequest[] = [
    {
      status: "done",
      expectedRevision: current.revision,
      acceptance: { ...acceptance, conclusion: "Different conclusion." },
    },
    {
      status: "done",
      expectedRevision: current.revision,
      acceptance: { ...acceptance, reportWorkers: [second.workerId, first.workerId] },
    },
    {
      status: "done",
      expectedRevision: current.revision,
      acceptance: {
        ...acceptance,
        artifacts: [{ ...oneItem, line: 2 }, twoItem],
      },
    },
    {
      status: "done",
      expectedRevision: current.revision,
      acceptance: {
        ...acceptance,
        artifacts: [{ ...oneItem, detail: "Changed" }, twoItem],
      },
    },
    {
      status: "done",
      expectedRevision: current.revision,
      acceptance: {
        ...acceptance,
        artifacts: [{ ...oneItem, workerId: second.workerId }, twoItem],
      },
    },
    {
      status: "done",
      expectedRevision: current.revision,
      acceptance: {
        ...acceptance,
        artifacts: [{ ...oneItem, path: join(f.dir, "two", "report.md") }, twoItem],
      },
    },
  ];
  for (const request of conflicting) {
    await assert.rejects(routerUpdateTicket(project, id, request), {
      code: "revision_conflict",
    });
  }
  await routerUpdateTicket(project, id, {
    status: "draft",
    expectedRevision: done.revision,
  });
  await routerUpdateTicket(project, id, { body: "Re-audit with new spec." });
  const third = await routerSendTicket(project, id, { kind: "start", title: "Third" }, "Noted.");
  await waitFor(() => isProjectQuiet(project), "third report");
  await saveReport(project, id, third.workerId);
  const reopened = await project.tickets.get(id);
  await assert.rejects(
    routerUpdateTicket(project, id, {
      status: "done",
      expectedRevision: reopened.revision,
      acceptance: {
        reportWorkers: [third.workerId],
        artifacts: [
          { title: "Dup", path: "report.md", workerId: third.workerId },
          {
            workerId: third.workerId,
            path: join(f.dir, "one", "report.md"),
            title: "Dup",
          },
        ],
      },
    }),
    /Duplicate delivery item/,
  );
  await assert.rejects(
    routerUpdateTicket(project, id, {
      status: "done",
      expectedRevision: reopened.revision,
      acceptance: { reportWorkers: [third.workerId, first.workerId] },
    }),
    /recheck/i,
  );
  const secondAcceptance = await routerUpdateTicket(project, id, {
    status: "done",
    expectedRevision: reopened.revision,
    acceptance: { reportWorkers: [third.workerId, first.workerId], rechecked: true },
  });
  assert.notEqual(secondAcceptance.revision, done.revision);
  assert.deepEqual(secondAcceptance.acceptance?.reportWorkers, [third.workerId, first.workerId]);

  const historical = await project.harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, id);
    return routerDeliveryViewInTx(tx, ticket, done.revision, 1);
  }, BACKGROUND_CONTEXT);
  assert.ok(historical.includes(`eevee:${id}/delivery/${done.revision}/item/1`));
  assert.ok(historical.includes("superseded, history only"));
  assert.ok(historical.includes("Evidence from First."));
  assert.ok(!historical.includes("Evidence from Second."));
  const stored = await project.tickets.get(id);
  assert.equal(stored.acceptance?.revision, secondAcceptance.revision);
  assert.equal((await project.tickets.acceptances(id)).acceptances.length, 2);
  const oldDelivery = (await project.tickets.acceptances(id)).acceptances.find(
    (entry) => entry.revision === done.revision,
  );
  assert.deepEqual(oldDelivery?.artifacts?.[0], done.acceptance?.artifacts?.[0]);
  assert.equal(
    formatEeveeRef({ kind: "ticket", ticketId: id, revision: done.revision, item: 1 }),
    `eevee:${id}/delivery/${done.revision}/item/1`,
  );
});
