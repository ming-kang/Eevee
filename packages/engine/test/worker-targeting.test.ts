import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { SendTicketRequest } from "@eevee/protocol";
import {
  type ConversationStreamEvent,
  EeveeApiError,
  type EeveeClient,
  type TaskOwner,
} from "@eevee/protocol/client";
import { lastMessage, messageText, waitFor, withTestEngine } from "./helpers.ts";

function isApiError(status: number, code?: string): (error: unknown) => boolean {
  return (error) =>
    error instanceof EeveeApiError &&
    error.status === status &&
    (code === undefined || error.error.code === code);
}

test("Ticket-level messages address the Router, preserve the reference on retry and never dispatch a Worker", async () => {
  const inputs: string[] = [];
  await withTestEngine(
    async ({ client, dir }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir], title: "Board" });
      const { ticket } = await client.createTicket(id, { title: 'Change "direction"' });
      const message = {
        ticket: { ticketId: ticket.id },
        text: "Keep the first draft.",
        requestId: "send-ticket-to-router",
      };
      const sent = await client.sendRouterMessage(id, message);
      await waitFor(() => inputs.length === 1, "Router saw the Ticket reference");
      assert.equal(
        inputs[0],
        `<ticket id="${ticket.id}" title="Change &quot;direction&quot;"></ticket>\n\nKeep the first draft.`,
      );
      const replay = await client.sendRouterMessage(id, message);
      assert.equal(replay.submissionId, sent.submissionId);
      assert.equal(replay.deduplicated, true);
      await assert.rejects(
        client.sendRouterMessage(id, { ...message, ticket: { ticketId: "tk-aaaaaaaa" } }),
        isApiError(422, "idempotency_mismatch"),
      );
      await assert.rejects(
        client.sendRouterMessage(id, {
          ...message,
          requestId: "missing-ticket",
          ticket: { ticketId: "tk-aaaaaaaa" },
        }),
        isApiError(404, "ticket_not_found"),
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

function owner(ticketId: string, conversationId: number): TaskOwner {
  return { kind: "ticket", ticketId, conversationId };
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
  projectId: string,
  ticketId: string,
  conversationId: number,
): Promise<string> {
  const entries: unknown[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTicketRunEntries(projectId, ticketId, conversationId, {
      order: "ascending",
      limit: 2,
      ...(cursor === undefined ? {} : { cursor }),
    });
    entries.push(...page.entries);
    assert.ok(page.entries.every((entry) => entry.conversationId === conversationId));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return JSON.stringify(entries);
}

test("identical Worker ids in two projects do not share cursors, receipts or messages", async () => {
  await withTestEngine(
    async ({ client, dir }) => {
      const dispatch = async (title: string) => {
        const { project } = await client.createProject({ title, workspaces: [dir] });
        const { ticket } = await client.createTicket(project.id, { title });
        const { conversationId } = await client.sendTicket(project.id, ticket.id, {
          target: { kind: "start", title },
          content: title,
          requestId: "same-request",
        });
        await waitFor(
          async () => (await client.getTicket(project.id, ticket.id)).ticket.status === "review",
          `report for ${title}`,
        );
        return [project.id, ticket.id, conversationId] as const;
      };
      const a = await dispatch("Only in Alice");
      const b = await dispatch("Only in Bob");
      assert.equal(a[2], b[2]);
      const page = await client.listTicketRunEntries(...a, { limit: 1 });
      assert.ok(page.nextCursor);
      await assert.rejects(
        client.listTicketRunEntries(...b, { limit: 1, cursor: page.nextCursor }),
        isApiError(400, "invalid_query"),
      );
      const text = await readAllEntries(client, ...b);
      assert.match(text, /Only in Bob/);
      assert.doesNotMatch(text, /Only in Alice/);
    },
    { responseFactory: () => fauxAssistantMessage("Done.") },
  );
});

test("HTTP Worker start/send preserve bindings, retries, streams, cursors, tasks, and stop ownership", async () => {
  const holdA = Promise.withResolvers<void>();
  let holdingA = false;
  const responseFactory: FauxResponseFactory = async (context) => {
    const last = lastMessage(context);
    const text = last === undefined ? "" : messageText(last);
    if (text.startsWith("Ticket tk-")) return fauxAssistantMessage("Router acknowledged.");
    if (last?.role === "toolResult" && last.toolName === "bash") {
      return fauxAssistantMessage("A3 report");
    }
    if (text.endsWith("Alpha delivery")) return fauxAssistantMessage("Alpha delivery report");
    if (text.endsWith("Beta delivery")) return fauxAssistantMessage("Beta delivery report");
    if (last?.role === "user" && text.startsWith("Background task task-1 completed")) {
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
    async ({ client, dir }) => {
      const projectId = (await client.createProject({ workspaces: [dir], title: "Workers" }))
        .project.id;
      const ticketId = (await client.createTicket(projectId, { title: "A B A" })).ticket.id;
      const aInput: SendTicketRequest = {
        content: "Alpha delivery",
        target: { kind: "start", title: "Alpha" },
        requestId: "new-a-1",
      };
      const aAbort = new AbortController();
      const bAbort = new AbortController();
      const cAbort = new AbortController();
      const aEvents: ConversationStreamEvent[] = [];
      const bEvents: ConversationStreamEvent[] = [];
      const cEvents: ConversationStreamEvent[] = [];
      const loops: Promise<void>[] = [];
      try {
        const [a1, duplicate] = await Promise.all([
          client.sendTicket(projectId, ticketId, aInput),
          client.sendTicket(projectId, ticketId, aInput),
        ]);
        assert.equal(a1.run, 1);
        assert.equal(duplicate.run, 1);
        assert.equal(a1.conversationId, duplicate.conversationId);
        const aId = a1.conversationId;
        await waitFor(
          async () => (await client.getTicket(projectId, ticketId)).ticket.status === "review",
          "Alpha delivery report",
        );
        assert.equal(
          (await client.getTicketResult(projectId, ticketId, a1.run)).result.text,
          "Alpha delivery report",
        );

        loops.push(
          (async () => {
            for await (const event of client.streamTicketRun(projectId, ticketId, aId, {
              signal: aAbort.signal,
            })) {
              aEvents.push(event);
            }
          })(),
        );
        await waitFor(() => aEvents.some((event) => event.type === "snapshot"), "A snapshot");

        const b2 = await client.sendTicket(projectId, ticketId, {
          content: "Beta delivery",
          target: { kind: "start", title: "Beta" },
        });
        const bId = b2.conversationId;
        assert.equal(b2.run, 2);
        assert.notEqual(aId, bId);
        await waitFor(
          async () => (await client.getTicket(projectId, ticketId)).ticket.status === "review",
          "Beta delivery report",
        );
        assert.equal(
          (await client.getTicketResult(projectId, ticketId, b2.run)).result.text,
          "Beta delivery report",
        );
        loops.push(
          (async () => {
            for await (const event of client.streamTicketRun(projectId, ticketId, bId, {
              signal: bAbort.signal,
            })) {
              bEvents.push(event);
            }
          })(),
        );
        await waitFor(() => bEvents.some((event) => event.type === "snapshot"), "B snapshot");

        const a3 = await client.sendTicket(projectId, ticketId, {
          content: "A3 task",
          target: { kind: "start", title: "Alpha follow-up" },
        });
        assert.equal(a3.run, 3);
        const cId = a3.conversationId;
        assert.notEqual(cId, aId);
        assert.notEqual(cId, bId);
        await waitFor(
          async () => (await client.getTicket(projectId, ticketId)).ticket.status === "review",
          "A3 completion",
        );
        const current = (await client.getTicket(projectId, ticketId)).ticket;
        assert.equal(
          (await client.getTicketResult(projectId, ticketId, a3.run)).result.text,
          "A3 report",
        );
        assert.deepEqual(
          current.workers.map((worker) => [worker.conversationId, worker.n, worker.title]),
          [
            [aId, 1, "Alpha"],
            [bId, 2, "Beta"],
            [cId, 3, "Alpha follow-up"],
          ],
        );
        assert.equal(current.workers.at(-1)?.conversationId, cId);
        assert.equal(current.workers.at(-1)?.n, 3);
        const late = await client.sendTicket(projectId, ticketId, {
          content: "Late note for Alpha",
          target: { kind: "send", conversationId: aId },
        });
        assert.equal(late.reportId, "R-00001");
        assert.equal(late.conversationId, aId);
        assert.equal(late.run, 1);

        const replay = await client.sendTicket(projectId, ticketId, {
          ...aInput,
          target: { title: "Alpha", kind: "start" as const },
        });
        assert.equal(replay.conversationId, aId);
        assert.equal(replay.run, 1);
        assert.equal(replay.ticket.workers.at(-1)?.n, 3);
        await assert.rejects(
          client.sendTicket(projectId, ticketId, {
            ...aInput,
            target: { kind: "send", conversationId: bId },
          }),
          isApiError(422, "idempotency_mismatch"),
        );
        await assert.rejects(
          client.sendTicket(projectId, ticketId, {
            content: "missing Worker",
            target: { kind: "send", conversationId: 999999 },
          }),
          isApiError(404, "ticket_not_found"),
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
        const aFirstPage = await client.listTicketRunEntries(projectId, ticketId, aId, {
          order: "ascending",
          limit: 1,
        });
        assert.ok(aFirstPage.nextCursor);
        await assert.rejects(
          client.listTicketRunEntries(projectId, ticketId, bId, {
            order: "ascending",
            limit: 1,
            cursor: aFirstPage.nextCursor,
          }),
          isApiError(400),
        );

        loops.push(
          (async () => {
            for await (const event of client.streamTicketRun(projectId, ticketId, cId, {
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

        const otherTicketId = (await client.createTicket(projectId, { title: "Other" })).ticket.id;
        await assert.rejects(
          client.listTicketRunEntries(projectId, otherTicketId, aId),
          isApiError(404, "ticket_not_found"),
        );
        await assert.rejects(
          client.sendTicket(projectId, otherTicketId, {
            content: "wrong Ticket",
            target: { kind: "send", conversationId: aId },
          }),
          isApiError(404, "ticket_not_found"),
        );
        await assert.rejects(
          async () => {
            for await (const _event of client.streamTicketRun(projectId, otherTicketId, aId)) {
            }
          },
          isApiError(404, "ticket_not_found"),
        );

        const aOwner = owner(ticketId, cId);
        const bOwner = owner(ticketId, bId);
        await waitFor(async () => {
          const projectTasks = await client.listProjectTasks(projectId, { limit: 100 });
          return projectTasks.tasks.some(
            (task) => task.id === "task-1" && task.conversationId === cId,
          );
        }, "project task carries the follow-up Worker conversation");
        assert.equal((await client.listTasks(projectId, bOwner)).tasks.length, 0);
        assert.match(
          (await client.readTask(projectId, aOwner, "task-1")).output.text,
          /worker-a-task/,
        );
        await assert.rejects(
          client.readTask(projectId, bOwner, "task-1"),
          isApiError(404, "task_not_found"),
        );
        await assert.rejects(
          client.killTask(projectId, bOwner, "task-1"),
          isApiError(404, "task_not_found"),
        );
        await assert.rejects(
          async () => {
            for await (const _event of client.streamTask(projectId, bOwner, "task-1")) {
            }
          },
          isApiError(404, "task_not_found"),
        );

        const a4 = await client.sendTicket(projectId, ticketId, {
          content: "hold A",
          target: { kind: "start", title: "Stopped Alpha" },
        });
        assert.equal(a4.run, 4);
        const dId = a4.conversationId;
        assert.notEqual(dId, aId);
        await waitFor(() => holdingA, "A held for stop ownership");
        try {
          await assert.rejects(
            client.updateTicket(projectId, ticketId, {
              status: "stopped",
              conversationId: dId,
            } as never),
            isApiError(400, "invalid_request"),
          );
          await assert.rejects(
            client.updateTicket(projectId, ticketId, {
              status: "stopped",
              conversationId: dId,
              run: a3.run,
            }),
            isApiError(409, "ticket_busy"),
          );
          await assert.rejects(
            client.updateTicket(projectId, ticketId, {
              status: "stopped",
              conversationId: bId,
              run: b2.run,
            }),
            isApiError(409, "ticket_busy"),
          );
          assert.equal(
            (
              await client.updateTicket(projectId, ticketId, {
                status: "stopped",
                conversationId: dId,
                run: a4.run,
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
            ticket.workers.find((w) => w.conversationId === dId)?.status === "stopped" &&
            ticket.workers.find((w) => w.conversationId === bId)?.status === "review"
          );
        }, "targeted Worker stopped without replacing B's review");
        const stopped = (await client.getTicket(projectId, ticketId)).ticket;
        assert.equal(stopped.workers.at(-1)?.n, a4.run);
        assert.equal(stopped.workers.at(-1)?.conversationId, dId);
        const retry = await client.updateTicket(projectId, ticketId, {
          status: "stopped",
          conversationId: dId,
          run: a4.run,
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
