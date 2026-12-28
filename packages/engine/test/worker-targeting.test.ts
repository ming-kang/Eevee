import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  type AgentRef,
  annotationBlock,
  type ProjectId,
  type TicketId,
  ticketTitle,
  WorkerId,
} from "@eevee/protocol";
import type { ConversationStreamEvent, EeveeClient } from "@eevee/protocol/client";
import {
  apiError,
  createRouterWork,
  lastMessage,
  messageText,
  ticketMutation,
  waitFor,
  withTestEngine,
} from "./helpers.ts";

test("Ticket annotations address the Router, preserve the reference on retry and never dispatch a Worker", async () => {
  const inputs: string[] = [];
  await withTestEngine(
    async ({ client, dir, engine }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir], title: "Board" });
      using work = await createRouterWork(engine, id);
      const ticket = await work.create({ content: '# Change "direction"\n' });
      const title = ticketTitle(ticket.content);
      const annotation = {
        source: {
          kind: "ticket" as const,
          ticketId: ticket.id,
          title,
        },
        excerpt: title,
        feedback: "Keep the first draft.",
      };
      const message = {
        annotations: [annotation],
        requestId: "send-ticket-to-router",
      };
      const sent = await client.sendRouterMessage(id, message);
      await waitFor(() => inputs.length === 1, "Router saw the Ticket reference");
      assert.equal(inputs[0], annotationBlock(message.annotations));
      const replay = await client.sendRouterMessage(id, message);
      assert.equal(replay.submissionId, sent.submissionId);
      assert.equal(replay.deduplicated, true);
      await assert.rejects(
        client.sendRouterMessage(id, {
          ...message,
          annotations: [{ ...annotation, feedback: "Revise." }],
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

function owner(ticketId: TicketId, workerId: WorkerId): AgentRef {
  return { kind: "worker", ticketId, workerId };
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
    const page = await client.listAgentEntries(projectId, owner(ticketId, workerId), {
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
        const ticket = await work.create({ content: `# ${title}\n` });
        const { workerId } = await work.send(
          ticket.id,
          { kind: "start", profile: "Balanced", title },
          title,
        );
        await waitFor(
          async () =>
            (await client.getTicket(project.id, ticket.id)).ticket.workers[0]?.reply !== undefined,
          `reply for ${title}`,
        );
        return [project.id, ticket.id, workerId] as const;
      };
      const a = await dispatch("Only in Alice");
      const b = await dispatch("Only in Bob");
      assert.equal(a[2], b[2]);
      const page = await client.listAgentEntries(a[0], owner(a[1], a[2]), { limit: 1 });
      assert.ok(page.nextCursor);
      await assert.rejects(
        client.listAgentEntries(b[0], owner(b[1], b[2]), { limit: 1, cursor: page.nextCursor }),
        apiError(400, "invalid_request"),
      );
      const text = await readAllEntries(client, ...b);
      assert.match(text, /Only in Bob/);
      assert.doesNotMatch(text, /Only in Alice/);
      assert.deepEqual(await client.getWorkerTicket(a[0], a[2]), { ticketId: a[1] });
      let closedRevision = 0;
      await waitFor(async () => {
        try {
          const current = await client.getTicket(a[0], a[1]);
          closedRevision = (
            await client.closeTicket(a[0], a[1], ticketMutation(current.ticket.revision))
          ).ticket.revision;
          return true;
        } catch (error) {
          if (error && typeof error === "object" && "status" in error && error.status === 409)
            return false;
          throw error;
        }
      }, "ticket A closes before delete");
      await client.deleteTicket(a[0], a[1], ticketMutation(closedRevision));
      await assert.rejects(client.getWorkerTicket(a[0], a[2]), apiError(404));
      assert.deepEqual(await client.getWorkerTicket(b[0], b[2]), { ticketId: b[1] });
    },
    { responseFactory: () => fauxAssistantMessage("Done.") },
  );
});

test("Router Worker start/send preserve bindings, streams, cursors, tasks, and close ownership", async () => {
  const holdA = Promise.withResolvers<void>();
  let holdingA = false;
  const responseFactory: FauxResponseFactory = async (context) => {
    const last = lastMessage(context);
    const text = last === undefined ? "" : messageText(last);
    if (text.startsWith("[Worker ")) return fauxAssistantMessage("Router acknowledged.");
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
            async: true,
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
      const ticketId = (await work.create({ content: `# A B A\n` })).id;
      const aAbort = new AbortController();
      const bAbort = new AbortController();
      const cAbort = new AbortController();
      const aEvents: ConversationStreamEvent[] = [];
      const bEvents: ConversationStreamEvent[] = [];
      const cEvents: ConversationStreamEvent[] = [];
      const loops: Promise<void>[] = [];
      try {
        const a1 = await work.send(
          ticketId,
          { kind: "start", profile: "Balanced", title: "Alpha" },
          "Alpha delivery",
        );
        const aId = a1.workerId;
        const firstWorker = async () =>
          (await client.getTicket(projectId, ticketId)).ticket.workers[0];
        await waitFor(
          async () => (await firstWorker())?.reply !== undefined,
          "Alpha delivery report",
        );
        assert.equal(
          (await client.getWorkerResult(projectId, ticketId, aId)).text,
          "Alpha delivery report",
        );
        const alphaPending = await firstWorker();
        assert.equal(alphaPending?.activity, "idle");
        assert.equal(alphaPending.reply?.summary, "Alpha delivery report");
        const followUp = await work.send(
          ticketId,
          { kind: "send", workerId: aId },
          "Alpha second pass",
        );
        assert.equal(followUp.workerId, aId);
        await waitFor(async () => {
          const current = await firstWorker();
          return (
            current?.activity === "idle" &&
            current.reply?.entryId !== alphaPending.reply?.entryId &&
            (await client.getWorkerResult(projectId, ticketId, aId)).text ===
              "Alpha delivery report"
          );
        }, "Alpha replied after follow-up on the same Worker");
        const closedAlpha = await client.closeWorker(projectId, ticketId, aId);
        assert.equal(closedAlpha.ticket.workers.find((w) => w.id === aId)?.activity, "closed");
        assert.equal(
          (await client.getWorkerResult(projectId, ticketId, aId)).text,
          "Alpha delivery report",
        );

        loops.push(
          (async () => {
            for await (const event of client.streamAgent(projectId, owner(ticketId, aId), {
              signal: aAbort.signal,
            })) {
              aEvents.push(event);
            }
          })(),
        );
        await waitFor(() => aEvents.some((event) => event.type === "snapshot"), "A snapshot");

        const b2 = await work.send(
          ticketId,
          { kind: "start", profile: "Balanced", title: "Beta" },
          "Beta delivery",
        );
        const bId = b2.workerId;
        assert.notEqual(aId, bId);
        await waitFor(
          async () =>
            (await client.getTicket(projectId, ticketId)).ticket.workers.find((w) => w.id === bId)
              ?.reply !== undefined,
          "Beta delivery report",
        );
        assert.equal(
          (await client.getWorkerResult(projectId, ticketId, bId)).text,
          "Beta delivery report",
        );
        loops.push(
          (async () => {
            for await (const event of client.streamAgent(projectId, owner(ticketId, bId), {
              signal: bAbort.signal,
            })) {
              bEvents.push(event);
            }
          })(),
        );
        await waitFor(() => bEvents.some((event) => event.type === "snapshot"), "B snapshot");

        const a3 = await work.send(
          ticketId,
          { kind: "start", profile: "Balanced", title: "Alpha follow-up" },
          "A3 task",
        );
        const cId = a3.workerId;
        assert.notEqual(cId, aId);
        assert.notEqual(cId, bId);
        await waitFor(
          async () =>
            (await client.getTicket(projectId, ticketId)).ticket.workers.find((w) => w.id === cId)
              ?.reply !== undefined,
          "A3 completion",
        );
        const current = (await client.getTicket(projectId, ticketId)).ticket;
        assert.equal((await client.getWorkerResult(projectId, ticketId, cId)).text, "A3 report");
        assert.deepEqual(
          current.workers.map((worker) => [worker.id, worker.title]),
          [
            [aId, "Alpha"],
            [bId, "Beta"],
            [cId, "Alpha follow-up"],
          ],
        );
        await assert.rejects(
          work.send(ticketId, { kind: "send", workerId: WorkerId.from(999999) }, "missing Worker"),
          { code: "ticket_not_found" },
        );

        const aEntries = await readAllEntries(client, projectId, ticketId, aId);
        const bEntries = await readAllEntries(client, projectId, ticketId, bId);
        const cEntries = await readAllEntries(client, projectId, ticketId, cId);
        assert.match(aEntries, /Alpha delivery/);
        assert.doesNotMatch(aEntries, /Beta delivery|A3 task/);
        assert.match(bEntries, /Beta delivery/);
        assert.doesNotMatch(bEntries, /Alpha delivery|A3 task/);
        assert.match(cEntries, /A3 task|A3 report/);
        assert.doesNotMatch(cEntries, /Alpha delivery|Beta delivery/);
        const aFirstPage = await client.listAgentEntries(projectId, owner(ticketId, aId), {
          order: "ascending",
          limit: 1,
        });
        assert.ok(aFirstPage.nextCursor);
        await assert.rejects(
          client.listAgentEntries(projectId, owner(ticketId, bId), {
            order: "ascending",
            limit: 1,
            cursor: aFirstPage.nextCursor,
          }),
          apiError(400),
        );

        loops.push(
          (async () => {
            for await (const event of client.streamAgent(projectId, owner(ticketId, cId), {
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

        const otherTicketId = (await work.create({ content: `# Other\n` })).id;
        await assert.rejects(
          client.listAgentEntries(projectId, owner(otherTicketId, aId)),
          apiError(404, "ticket_not_found"),
        );
        await assert.rejects(
          work.send(otherTicketId, { kind: "send", workerId: aId }, "wrong Ticket"),
          { code: "ticket_not_found" },
        );
        await assert.rejects(
          async () => {
            for await (const _event of client.streamAgent(projectId, owner(otherTicketId, aId))) {
            }
          },
          apiError(404, "ticket_not_found"),
        );

        const aOwner = owner(ticketId, cId);
        const bOwner = owner(ticketId, bId);
        const [task] = (await client.listTasks(projectId, aOwner, { limit: 100 })).tasks;
        assert.ok(task);
        await assert.rejects(client.listTasks(projectId, owner(otherTicketId, cId)), apiError(404));
        await assert.rejects(
          client.readTask(projectId, owner(otherTicketId, cId), task.id),
          apiError(404),
        );
        assert.equal((await client.listTasks(projectId, bOwner)).tasks.length, 0);
        await waitFor(
          async () =>
            (await client.readTask(projectId, aOwner, task.id)).output.text.includes(
              "worker-a-task",
            ),
          "A3 background task output persisted",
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

        const a4 = await work.send(
          ticketId,
          { kind: "start", profile: "Balanced", title: "Stopped Alpha" },
          "hold A",
        );
        const dId = a4.workerId;
        assert.notEqual(dId, aId);
        await waitFor(() => holdingA, "A held for stop ownership");
        try {
          await assert.rejects(
            client.closeWorker(projectId, otherTicketId, dId),
            apiError(404, "ticket_not_found"),
          );
          const closing = await client.closeWorker(projectId, ticketId, dId);
          const closingWorker = closing.ticket.workers.find((w) => w.id === dId);
          assert.equal(closing.ticket.closedAt, undefined);
          assert.equal(typeof closingWorker?.closedAt, "number");
          assert.equal(closingWorker?.activity, "closed");
        } finally {
          holdA.resolve();
        }
        await waitFor(async () => {
          const { ticket } = await client.getTicket(projectId, ticketId);
          return (
            ticket.workers.find((w) => w.id === dId)?.activity === "closed" &&
            ticket.workers.find((w) => w.id === bId)?.reply !== undefined
          );
        }, "targeted Worker closed without affecting B's open idle state");
        const closed = (await client.getTicket(projectId, ticketId)).ticket;
        assert.equal(closed.workers.at(-1)?.id, dId);
        const retry = await client.closeWorker(projectId, ticketId, dId);
        const closures = (ticket: typeof closed) =>
          ticket.workers.map(({ id, closedAt }) => ({ id, closedAt }));
        assert.deepEqual(closures(retry.ticket), closures(closed));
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
