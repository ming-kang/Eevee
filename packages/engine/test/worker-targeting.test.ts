import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  annotationBlock,
  isReport,
  type ProjectId,
  type TicketId,
  WorkerId,
} from "@eevee/protocol";
import type { ConversationStreamEvent, EeveeClient, TaskOwner } from "@eevee/protocol/client";
import {
  apiError,
  createRouterWork,
  lastMessage,
  messageText,
  waitFor,
  withTestEngine,
} from "./helpers.ts";
import { saveReportArgs } from "./report-workflow.ts";

test("Ticket annotations address the Router, preserve the reference on retry and never dispatch a Worker", async () => {
  const inputs: string[] = [];
  await withTestEngine(
    async ({ client, dir, engine }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir], title: "Board" });
      using work = await createRouterWork(engine, id);
      const ticket = await work.create({ title: 'Change "direction"' });
      const annotation = {
        source: {
          kind: "ticket" as const,
          ticketId: ticket.id,
          title: ticket.title,
          specVersion: ticket.specVersion,
        },
        excerpt: ticket.title,
        feedback: "Keep the first draft.",
      };
      const message = {
        text: annotationBlock([annotation]),
        requestId: "send-ticket-to-router",
      };
      const sent = await client.sendRouterMessage(id, message);
      await waitFor(() => inputs.length === 1, "Router saw the Ticket reference");
      assert.equal(inputs[0], message.text);
      const replay = await client.sendRouterMessage(id, message);
      assert.equal(replay.submissionId, sent.submissionId);
      assert.equal(replay.deduplicated, true);
      await assert.rejects(
        client.sendRouterMessage(id, {
          ...message,
          text: annotationBlock([{ ...annotation, feedback: "Revise." }]),
        }),
        apiError(422, "idempotency_mismatch"),
      );
      const oldRequest = { text: "Old Ticket composer", ticket: { ticketId: ticket.id } };
      await assert.rejects(
        client.sendRouterMessage(id, oldRequest),
        apiError(400, "invalid_request"),
      );
      assert.deepEqual((await client.getTicket(id, ticket.id)).ticket.workers, []);
      assert.equal(inputs.length, 1);
    },
    {
      responseFactory: (ctx) => {
        const last = lastMessage(ctx);
        if (last) inputs.push(messageText(last));
        return fauxAssistantMessage("Okay.");
      },
    },
  );
});

function owner(ticketId: TicketId, workerId: WorkerId): TaskOwner {
  return { kind: "ticket", ticketId, workerId };
}

function entriesTranscript(events: readonly ConversationStreamEvent[]): string {
  return events
    .flatMap((event) =>
      event.type === "snapshot" || event.type === "patch" ? event.view.entries : [],
    )
    .map((entry) => JSON.stringify(entry))
    .join("\n");
}

async function readAllEntries(
  client: EeveeClient,
  projectId: ProjectId,
  ticketId: TicketId,
  workerId: WorkerId,
): Promise<string> {
  const entries: unknown[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listWorkerEntries(projectId, ticketId, workerId, {
      order: "ascending",
      limit: 2,
      ...(cursor === undefined ? {} : { cursor }),
    });
    entries.push(...page.entries);
    assert.ok(page.entries.every((entry) => entry.conversationId === WorkerId.number(workerId)));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return JSON.stringify(entries);
}

test("identical Worker ids in two projects do not share cursors or messages", async () => {
  await withTestEngine(
    async ({ client, dir, engine }) => {
      const dispatch = async (title: string) => {
        const { project } = await client.createProject({ title, workspaces: [dir] });
        using work = await createRouterWork(engine, project.id);
        const ticket = await work.create({ title });
        const { workerId } = await work.send(ticket.id, { kind: "start", title }, title);
        await waitFor(
          async () => (await client.getTicket(project.id, ticket.id)).ticket.status === "review",
          `report for ${title}`,
        );
        return [project.id, ticket.id, workerId] as const;
      };
      const a = await dispatch("Only in Alice");
      const b = await dispatch("Only in Bob");
      assert.equal(a[2], b[2]);
      const page = await client.listWorkerEntries(...a, { limit: 1 });
      assert.ok(page.nextCursor);
      await assert.rejects(
        client.listWorkerEntries(...b, { limit: 1, cursor: page.nextCursor }),
        apiError(400, "invalid_request"),
      );
      const text = await readAllEntries(client, ...b);
      assert.match(text, /Only in Bob/);
      assert.doesNotMatch(text, /Only in Alice/);
      assert.deepEqual(await client.getWorkerTicket(a[0], a[2]), { ticketId: a[1] });
      await client.deleteTicket(a[0], a[1]);
      await assert.rejects(client.getWorkerTicket(a[0], a[2]), apiError(404));
      assert.deepEqual(await client.getWorkerTicket(b[0], b[2]), { ticketId: b[1] });
    },
    { responseFactory: () => fauxAssistantMessage("Done.") },
  );
});

test("Router Worker start/send preserve bindings, streams, cursors, tasks, and stop ownership", async () => {
  const holdA = Promise.withResolvers<void>();
  let holdingA = false;
  const saveCalls = new Map<WorkerId, ReturnType<typeof saveReportArgs>>();
  const responseFactory: FauxResponseFactory = async (context) => {
    const last = lastMessage(context);
    const text = last === undefined ? "" : messageText(last);
    if (text.startsWith("[Worker ")) return fauxAssistantMessage("Router acknowledged.");
    if (last?.role === "toolResult" && last.toolName === "report") {
      return fauxAssistantMessage("Report action recorded.");
    }
    if (last?.role === "user" && text.startsWith("Save report ")) {
      const workerId = WorkerId.parse(text.slice("Save report ".length));
      const args = saveCalls.get(workerId);
      assert.ok(args);
      return fauxAssistantMessage([fauxToolCall("report", args)], { stopReason: "toolUse" });
    }
    if (last?.role === "toolResult" && last.toolName === "bash") {
      return fauxAssistantMessage("A3 report");
    }
    if (text.endsWith("Alpha delivery") || text.endsWith("Alpha second pass"))
      return fauxAssistantMessage("Alpha delivery report");
    if (text.endsWith("Beta delivery")) return fauxAssistantMessage("Beta delivery report");
    if (
      last?.role === "user" &&
      text.startsWith("Background task task-") &&
      text.includes("completed")
    ) {
      return fauxAssistantMessage("A3 report");
    }
    if (last?.role === "user" && text.includes("A3 task")) {
      const nodeBin = JSON.stringify(process.execPath.replace(/\\/g, "/"));
      return fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: `${nodeBin} -e 'console.log("worker-a-task")'`,
            background: true,
          }),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (last?.role === "user" && text.includes("hold A")) {
      holdingA = true;
      await holdA.promise;
      return fauxAssistantMessage("", { stopReason: "aborted" });
    }
    return fauxAssistantMessage(`Unexpected input: ${last?.role}:${text}`);
  };

  await withTestEngine(
    async ({ client, dir, engine }) => {
      const projectId = (await client.createProject({ workspaces: [dir], title: "Workers" }))
        .project.id;
      using work = await createRouterWork(engine, projectId);
      const ticketId = (await work.create({ title: "A B A" })).id;
      const aAbort = new AbortController();
      const bAbort = new AbortController();
      const cAbort = new AbortController();
      const aEvents: ConversationStreamEvent[] = [];
      const bEvents: ConversationStreamEvent[] = [];
      const cEvents: ConversationStreamEvent[] = [];
      const loops: Promise<void>[] = [];
      try {
        const a1 = await work.send(ticketId, { kind: "start", title: "Alpha" }, "Alpha delivery");
        assert.equal(a1.dispatchNo, 1);
        const aId = a1.workerId;
        await waitFor(
          async () => (await client.getTicket(projectId, ticketId)).ticket.status === "review",
          "Alpha delivery report",
        );
        assert.equal(
          (await client.getTicketResult(projectId, ticketId, aId)).result.text,
          "Alpha delivery report",
        );
        const alphaPending = (await client.getTicket(projectId, ticketId)).ticket.workers[0];
        assert.equal(alphaPending?.status, "review");
        assert.equal(alphaPending?.replySummary, "Alpha delivery report");
        assert.equal(
          isReport((await client.getTicketResult(projectId, ticketId, aId)).result),
          false,
        );
        const followUp = await work.send(
          ticketId,
          { kind: "send", workerId: aId },
          "Alpha second pass",
        );
        assert.equal(followUp.reported, undefined);
        assert.equal(followUp.workerId, aId);
        assert.equal(followUp.dispatchNo, 1);
        await waitFor(async () => {
          const current = (await client.getTicket(projectId, ticketId)).ticket.workers[0];
          return (
            current?.status === "review" &&
            current.replySummary === "Alpha delivery report" &&
            (await client.getTicketResult(projectId, ticketId, aId)).result.text ===
              "Alpha delivery report"
          );
        }, "Alpha replied after follow-up");
        const alphaReply = (await client.getTicketResult(projectId, ticketId, aId)).result;
        saveCalls.set(aId, saveReportArgs(alphaReply, `Saved ${aId}`));
        await client.sendRouterMessage(projectId, { text: `Save report ${aId}` });
        await waitFor(
          async () =>
            (await client.getTicket(projectId, ticketId)).ticket.workers[0]?.status === "reported",
          "Alpha report saved",
        );
        assert.equal(
          isReport((await client.getTicketResult(projectId, ticketId, aId)).result),
          true,
        );

        loops.push(
          (async () => {
            for await (const event of client.streamWorker(projectId, ticketId, aId, {
              signal: aAbort.signal,
            })) {
              aEvents.push(event);
            }
          })(),
        );
        await waitFor(() => aEvents.some((event) => event.type === "snapshot"), "A snapshot");

        const b2 = await work.send(ticketId, { kind: "start", title: "Beta" }, "Beta delivery");
        const bId = b2.workerId;
        assert.equal(b2.dispatchNo, 2);
        assert.notEqual(aId, bId);
        await waitFor(
          async () => (await client.getTicket(projectId, ticketId)).ticket.status === "review",
          "Beta delivery report",
        );
        assert.equal(
          (await client.getTicketResult(projectId, ticketId, bId)).result.text,
          "Beta delivery report",
        );
        loops.push(
          (async () => {
            for await (const event of client.streamWorker(projectId, ticketId, bId, {
              signal: bAbort.signal,
            })) {
              bEvents.push(event);
            }
          })(),
        );
        await waitFor(() => bEvents.some((event) => event.type === "snapshot"), "B snapshot");

        const a3 = await work.send(
          ticketId,
          { kind: "start", title: "Alpha follow-up" },
          "A3 task",
        );
        assert.equal(a3.dispatchNo, 3);
        const cId = a3.workerId;
        assert.notEqual(cId, aId);
        assert.notEqual(cId, bId);
        await waitFor(
          async () => (await client.getTicket(projectId, ticketId)).ticket.status === "review",
          "A3 completion",
        );
        const current = (await client.getTicket(projectId, ticketId)).ticket;
        assert.equal(
          (await client.getTicketResult(projectId, ticketId, cId)).result.text,
          "A3 report",
        );
        assert.deepEqual(
          current.workers.map((worker) => [worker.id, worker.dispatchNo, worker.title]),
          [
            [aId, 1, "Alpha"],
            [bId, 2, "Beta"],
            [cId, 3, "Alpha follow-up"],
          ],
        );
        assert.equal(current.workers.at(-1)?.id, cId);
        assert.equal(current.workers.at(-1)?.dispatchNo, 3);
        const late = await work.send(
          ticketId,
          { kind: "send", workerId: aId },
          "Late note for Alpha",
        );
        assert.equal(late.reported, true);
        assert.equal(late.workerId, aId);
        assert.equal(late.dispatchNo, 1);

        await assert.rejects(
          work.send(ticketId, { kind: "send", workerId: WorkerId.from(999999) }, "missing Worker"),
          { code: "ticket_not_found" },
        );

        const aEntries = await readAllEntries(client, projectId, ticketId, aId);
        const bEntries = await readAllEntries(client, projectId, ticketId, bId);
        const cEntries = await readAllEntries(client, projectId, ticketId, cId);
        assert.match(aEntries, /Alpha delivery/);
        assert.doesNotMatch(aEntries, /Beta delivery|A3 task|Late note for Alpha/);
        assert.match(bEntries, /Beta delivery/);
        assert.doesNotMatch(bEntries, /Alpha delivery|A3 task/);
        assert.match(cEntries, /A3 task|A3 report/);
        assert.doesNotMatch(cEntries, /Alpha delivery|Beta delivery/);
        const aFirstPage = await client.listWorkerEntries(projectId, ticketId, aId, {
          order: "ascending",
          limit: 1,
        });
        assert.ok(aFirstPage.nextCursor);
        await assert.rejects(
          client.listWorkerEntries(projectId, ticketId, bId, {
            order: "ascending",
            limit: 1,
            cursor: aFirstPage.nextCursor,
          }),
          apiError(400),
        );

        loops.push(
          (async () => {
            for await (const event of client.streamWorker(projectId, ticketId, cId, {
              signal: cAbort.signal,
            })) {
              cEvents.push(event);
            }
          })(),
        );
        await waitFor(
          () => entriesTranscript(aEvents).includes("Alpha delivery report"),
          "A stream",
        );
        await waitFor(() => entriesTranscript(cEvents).includes("A3 report"), "C stream");
        const aTranscript = entriesTranscript(aEvents);
        const bTranscript = entriesTranscript(bEvents);
        const cTranscript = entriesTranscript(cEvents);
        assert.match(aTranscript, /Alpha delivery/);
        assert.doesNotMatch(aTranscript, /Beta delivery|A3 report/);
        assert.match(bTranscript, /Beta delivery report/);
        assert.doesNotMatch(bTranscript, /Alpha delivery|A3 report/);
        assert.match(cTranscript, /A3 report/);
        assert.doesNotMatch(cTranscript, /Alpha delivery|Beta delivery/);

        const otherTicketId = (await work.create({ title: "Other" })).id;
        await assert.rejects(
          client.listWorkerEntries(projectId, otherTicketId, aId),
          apiError(404, "ticket_not_found"),
        );
        await assert.rejects(
          work.send(otherTicketId, { kind: "send", workerId: aId }, "wrong Ticket"),
          { code: "ticket_not_found" },
        );
        await assert.rejects(
          async () => {
            for await (const _event of client.streamWorker(projectId, otherTicketId, aId)) {
            }
          },
          apiError(404, "ticket_not_found"),
        );

        const aOwner = owner(ticketId, cId);
        const bOwner = owner(ticketId, bId);
        const projectTasks = await client.listProjectTasks(projectId, { limit: 100 });
        const task = projectTasks.tasks.find((item) => item.workerId === cId);
        assert.ok(task);
        assert.equal(task.ticketId, ticketId);
        await assert.rejects(client.listTasks(projectId, owner(otherTicketId, cId)), apiError(404));
        await assert.rejects(
          client.readTask(projectId, owner(otherTicketId, cId), task.id),
          apiError(404),
        );
        assert.equal((await client.listTasks(projectId, bOwner)).tasks.length, 0);
        assert.match(
          (await client.readTask(projectId, aOwner, task.id)).output.text,
          /worker-a-task/,
        );
        await assert.rejects(
          client.readTask(projectId, bOwner, task.id),
          apiError(404, "task_not_found"),
        );
        await assert.rejects(
          client.killTask(projectId, bOwner, task.id),
          apiError(404, "task_not_found"),
        );
        await assert.rejects(
          async () => {
            for await (const _event of client.streamTask(projectId, bOwner, task.id)) {
            }
          },
          apiError(404, "task_not_found"),
        );

        const a4 = await work.send(ticketId, { kind: "start", title: "Stopped Alpha" }, "hold A");
        assert.equal(a4.dispatchNo, 4);
        const dId = a4.workerId;
        assert.notEqual(dId, aId);
        await waitFor(() => holdingA, "A held for stop ownership");
        try {
          await assert.rejects(
            client.stopTicket(projectId, otherTicketId, { status: "stopped", workerId: dId }),
            apiError(404, "ticket_not_found"),
          );
          await assert.rejects(
            client.stopTicket(projectId, ticketId, {
              status: "stopped",
              workerId: aId,
            }),
            apiError(409, "worker_not_running"),
          );
          assert.equal(
            (
              await client.stopTicket(projectId, ticketId, {
                status: "stopped",
                workerId: dId,
              })
            ).ticket.status,
            "stopping",
          );
        } finally {
          holdA.resolve();
        }
        await waitFor(async () => {
          const { ticket } = await client.getTicket(projectId, ticketId);
          return (
            ticket.status === "review" &&
            ticket.workers.find((w) => w.id === dId)?.status === "stopped" &&
            ticket.workers.find((w) => w.id === bId)?.status === "review"
          );
        }, "targeted Worker stopped without replacing B's review");
        const stopped = (await client.getTicket(projectId, ticketId)).ticket;
        assert.equal(stopped.workers.at(-1)?.dispatchNo, a4.dispatchNo);
        assert.equal(stopped.workers.at(-1)?.id, dId);
        const retry = await client.stopTicket(projectId, ticketId, {
          status: "stopped",
          workerId: dId,
        });
        assert.deepEqual(retry.ticket, stopped);
      } finally {
        holdA.resolve();
        aAbort.abort();
        bAbort.abort();
        cAbort.abort();
        await Promise.allSettled(loops);
      }
    },
    { responseFactory },
  );
});
