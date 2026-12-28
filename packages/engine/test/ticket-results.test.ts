import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  API_PREFIX,
  ApiErrorSchema,
  formatEeveeRef,
  type ProjectId,
  parseWithSchema,
  type TicketId,
  WorkerId,
  type WorkerResult,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import {
  apiError,
  createRouterWork,
  lastMessage,
  messageText,
  ticketMutation,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

test("each Worker's reply result stays readable during later work, after close, and across restart", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const secondRunStarted = Promise.withResolvers<void>();
    const releaseSecondRun = Promise.withResolvers<void>();
    let replyLinkA = "";
    const responseFactory: FauxResponseFactory = async (context) => {
      const last = lastMessage(context);
      const text = last === undefined ? "" : messageText(last);
      if (text.startsWith("[Worker ")) return fauxAssistantMessage("Router acknowledged.");
      if (last?.role === "toolResult" && last.toolName === "ticket")
        return fauxAssistantMessage("Router updated Ticket Markdown.");
      if (text === "Curate A") {
        assert.ok(replyLinkA);
        return fauxAssistantMessage(
          [
            fauxToolCall("ticket", {
              action: "edit",
              ticketId,
              revision: 1,
              edits: [
                {
                  oldText: "## Results",
                  newText: `## Results\n\n- [Delivery A](${replyLinkA}): Report A`,
                },
              ],
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult" && last.toolName === "write") {
        const requestedB = context.messages.some(
          (message) => message.role === "user" && messageText(message).includes("deliver B"),
        );
        return fauxAssistantMessage(requestedB ? "Report B" : "Report A");
      }
      if (last?.role === "user" && text.includes("deliver A")) {
        return fauxAssistantMessage([fauxToolCall("write", { path: "a.ts", content: "a" })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "user" && text.includes("deliver B")) {
        secondRunStarted.resolve();
        await releaseSecondRun.promise;
        return fauxAssistantMessage([fauxToolCall("write", { path: "b.ts", content: "b" })], {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage("Acknowledged.");
    };

    let projectId: ProjectId;
    let ticketId: TicketId;
    let firstWorker: WorkerId;
    let secondWorker: WorkerId;
    let firstResult: WorkerResult | undefined;
    const readFirstResult = (client: EeveeClient) =>
      client.getWorkerResult(projectId, ticketId, firstWorker);
    const readWorker = async (client: EeveeClient, workerId: WorkerId) => {
      const { ticket } = await client.getTicket(projectId, ticketId);
      const worker = ticket.workers.find(({ id }) => id === workerId);
      assert.ok(worker);
      return worker;
    };

    await withTestEngine(
      async ({ client, engine }) => {
        projectId = (await client.createProject({ workspaces: [workspace], title: "History" }))
          .project.id;
        using work = await createRouterWork(engine, projectId);
        ticketId = (await work.create({ content: "# Two deliveries\n\n## Results\n" })).id;
        const firstSend = await work.send(
          ticketId,
          { kind: "start", profile: "Balanced", title: "Deliveries" },
          "deliver A",
        );
        firstWorker = firstSend.workerId;
        assert.equal(firstSend.ticket.workers[0]?.title, "Deliveries");
        await waitFor(
          async () => (await readWorker(client, firstWorker)).reply !== undefined,
          "first reply",
        );
        const repliedA = await readWorker(client, firstWorker);
        assert.ok(repliedA.reply);
        assert.equal(repliedA.id, firstWorker);
        assert.equal(repliedA.activity, "idle");
        assert.equal(repliedA.closedAt, undefined);
        assert.equal(repliedA.reply.summary, "Report A");
        replyLinkA = formatEeveeRef({
          kind: "message",
          workerId: firstWorker,
          entryId: repliedA.reply.entryId,
        });
        await client.sendRouterMessage(projectId, { text: "Curate A" });
        await waitFor(
          async () =>
            (await client.getTicket(projectId, ticketId)).ticket.content.includes(replyLinkA),
          "curated result link in Markdown",
        );
        firstResult = await readFirstResult(client);
        assert.deepEqual(firstResult, { text: "Report A", editedPaths: ["a.ts"] });

        secondWorker = (
          await work.send(
            ticketId,
            { kind: "start", profile: "Balanced", title: "Second delivery" },
            "deliver B",
          )
        ).workerId;
        await secondRunStarted.promise;
        try {
          assert.deepEqual(await readFirstResult(client), firstResult);
          assert.deepEqual(await client.getWorkerResult(projectId, ticketId, secondWorker), {
            editedPaths: [],
          });
        } finally {
          releaseSecondRun.resolve();
        }

        await waitFor(
          async () => (await readWorker(client, secondWorker)).reply !== undefined,
          "second reply",
        );
        const repliedB = await readWorker(client, secondWorker);
        assert.equal(repliedB.title, "Second delivery");
        assert.equal(repliedB.activity, "idle");
        assert.deepEqual(await client.getWorkerResult(projectId, ticketId, secondWorker), {
          text: "Report B",
          editedPaths: ["b.ts"],
        });
        assert.deepEqual(await readFirstResult(client), firstResult);

        const closedA = await client.closeWorker(projectId, ticketId, firstWorker);
        const workerA = closedA.ticket.workers.find(({ id }) => id === firstWorker);
        assert.equal(workerA?.activity, "closed");
        assert.equal(typeof workerA?.closedAt, "number");
        assert.deepEqual(await readFirstResult(client), firstResult);

        const secondClosed = await client.closeWorker(projectId, ticketId, secondWorker);
        const closed = await client.closeTicket(
          projectId,
          ticketId,
          ticketMutation(secondClosed.ticket.revision),
        );
        assert.equal(typeof closed.ticket.closedAt, "number");
        assert.deepEqual(await client.getWorkerResult(projectId, ticketId, secondWorker), {
          text: "Report B",
          editedPaths: ["b.ts"],
        });
        const otherTicketId = (await work.create({ content: "# Other Ticket\n" })).id;
        await assert.rejects(
          client.getWorkerResult(projectId, otherTicketId, firstWorker),
          apiError(404, "ticket_not_found"),
        );
      },
      { dir, dataDir: home, responseFactory },
    );

    assert.ok(firstResult);
    await withTestEngine(
      async ({ client }) => {
        assert.deepEqual(await readFirstResult(client), firstResult);
        const restoredA = await readWorker(client, firstWorker);
        assert.equal(restoredA.activity, "closed");
        assert.equal(restoredA.reply?.summary, "Report A");
        const { ticket } = await client.getTicket(projectId, ticketId);
        assert.equal(typeof ticket.closedAt, "number");
        assert.match(ticket.content, /eevee:w-\d+\/m-\d+/);
        assert.deepEqual(await client.getWorkerTicket(projectId, firstWorker), { ticketId });
      },
      { dir, dataDir: home, responseFactory },
    );
  });
});

test("the Worker result endpoint rejects malformed IDs and reports unknown Workers", async () => {
  await withTestEngine(async ({ client, url, dir, engine }) => {
    const projectId = (await client.createProject({ workspaces: [dir] })).project.id;
    using work = await createRouterWork(engine, projectId);
    const ticketId = (await work.create({ content: `# Validation\n` })).id;
    const workers = `${url}${API_PREFIX}/projects/${projectId}/tickets/${ticketId}/workers`;
    const invalidIds = ["1", "w-0", "w--1", "w-01", "w-1.5", "w-abc", "w-9007199254740992", "t-1"];
    for (const workerId of invalidIds) {
      const response = await fetch(`${workers}/${workerId}/result`);
      assert.equal(response.status, 400, `workerId=${workerId}`);
      assert.equal(parseWithSchema(ApiErrorSchema, await response.json()).code, "invalid_request");
    }
    await assert.rejects(
      client.getWorkerResult(projectId, ticketId, WorkerId.from(99)),
      apiError(404, "ticket_not_found"),
    );
  });
});
