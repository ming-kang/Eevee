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
  type ProjectId,
  parseWithSchema,
  type TicketId,
  ticketActivity,
  WorkerId,
  type WorkerResult,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import {
  apiError,
  createRouterWork,
  lastMessage,
  messageText,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";
import { replyReference } from "./report-workflow.ts";

test("each Worker's result stays readable during later work and across restart", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const secondRunStarted = Promise.withResolvers<void>();
    const releaseSecondRun = Promise.withResolvers<void>();
    let saveAReply = "";
    let saveBReply = "";
    const responseFactory: FauxResponseFactory = async (context) => {
      const last = lastMessage(context);
      const text = last === undefined ? "" : messageText(last);
      if (text.startsWith("[Worker ")) return fauxAssistantMessage("Router acknowledged.");
      if (last?.role === "toolResult" && last.toolName === "report")
        return fauxAssistantMessage("Router recorded report action.");
      if (text === "Save A")
        return fauxAssistantMessage(
          [
            fauxToolCall("report", {
              action: "save",
              reply: saveAReply,
              description: "A delivery report",
            }),
          ],
          { stopReason: "toolUse" },
        );
      if (text === "Save B")
        return fauxAssistantMessage(
          [
            fauxToolCall("report", {
              action: "save",
              reply: saveBReply,
              description: "Saved B",
            }),
          ],
          { stopReason: "toolUse" },
        );
      if (text === "Describe A" || text === "Describe unsaved B")
        return fauxAssistantMessage(
          [
            fauxToolCall("report", {
              action: "describe",
              ticketId,
              workerId: text === "Describe A" ? firstWorker : secondWorker,
              description: "Verified A",
            }),
          ],
          { stopReason: "toolUse" },
        );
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
      return fauxAssistantMessage("Compaction summary.");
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
        ticketId = (await work.create({ title: "Two deliveries" })).id;
        const firstSend = await work.send(
          ticketId,
          { kind: "start", title: "Deliveries" },
          "deliver A",
        );
        firstWorker = firstSend.workerId;
        assert.equal(firstSend.ticket.workers[0]?.title, "Deliveries");
        await waitFor(
          async () =>
            ticketActivity((await client.getTicket(projectId, ticketId)).ticket) === "replied",
          "first report",
        );
        const { ticket: overview } = await client.getTicket(projectId, ticketId);
        const [repliedA] = overview.workers;
        assert.ok(repliedA?.reply);
        assert.equal(repliedA.id, firstWorker);
        assert.equal(repliedA.status, "replied");
        assert.equal(repliedA.reply.summary, "Report A");
        assert.equal(repliedA.reply.specVersion, overview.specVersion);
        assert.equal(repliedA.reply.description, undefined);
        assert.equal((await readFirstResult(client)).text, "Report A");
        saveAReply = replyReference(repliedA);
        await client.sendRouterMessage(projectId, { text: "Save A" });
        await waitFor(async () => {
          const { status, reply } = await readWorker(client, firstWorker);
          return status === "reported" && reply?.description === "A delivery report";
        }, "saved report");
        await client.sendRouterMessage(projectId, { text: "Describe A" });
        await waitFor(
          async () => (await readWorker(client, firstWorker)).reply?.description === "Verified A",
          "description",
        );
        firstResult = await readFirstResult(client);
        assert.deepEqual(firstResult, { text: "Report A", editedPaths: ["a.ts"] });

        secondWorker = (
          await work.send(ticketId, { kind: "start", title: "Second delivery" }, "deliver B")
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
          async () =>
            ticketActivity((await client.getTicket(projectId, ticketId)).ticket) === "replied",
          "second report",
        );
        const repliedB = await readWorker(client, secondWorker);
        assert.equal(repliedB.title, "Second delivery");
        assert.equal(repliedB.status, "replied");
        assert.equal(repliedB.reply?.description, undefined);
        assert.deepEqual(await client.getWorkerResult(projectId, ticketId, secondWorker), {
          text: "Report B",
          editedPaths: ["b.ts"],
        });
        assert.deepEqual(await readFirstResult(client), firstResult);
        await client.sendRouterMessage(projectId, { text: "Describe unsaved B" });
        await waitFor(async () => {
          const page = await client.listRouterEntries(projectId, {
            order: "descending",
            limit: 20,
          });
          return page.entries.some((entry) =>
            JSON.stringify(entry).includes(`No saved report for Worker ${secondWorker}`),
          );
        }, "describe rejected an unsaved report");
        assert.equal((await readWorker(client, secondWorker)).reply?.description, undefined);
        await assert.rejects(
          work.update(ticketId, {
            status: "done",
            acceptance: { reportWorkers: [firstWorker] },
          }),
          { code: "ticket_busy" },
        );
        saveBReply = replyReference(repliedB);
        await client.sendRouterMessage(projectId, { text: "Save B" });
        await waitFor(async () => {
          const { status, reply } = await readWorker(client, secondWorker);
          return status === "reported" && reply?.description === "Saved B";
        }, "Router saved B");
        const described = await client.listTicketEvents(projectId, ticketId, { limit: 100 });
        assert.ok(
          described.events.some(
            (event) =>
              event.type === "report.described" &&
              event.workerId === firstWorker &&
              event.data.saved === true &&
              event.data.description === "A delivery report",
          ),
        );
        assert.ok(
          described.events.some(
            (event) =>
              event.type === "report.described" &&
              event.workerId === firstWorker &&
              event.data.saved === false &&
              event.data.description === "Verified A",
          ),
        );
        const completed = await work.update(ticketId, {
          status: "done",
          acceptance: { reportWorkers: [secondWorker] },
        });
        assert.equal(completed.status, "done");
        assert.equal(completed.acceptances[0]?.by, "router");
        const otherTicketId = (await work.create({ title: "Other Ticket" })).id;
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
        assert.equal((await readWorker(client, firstWorker)).reply?.description, "Verified A");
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
    const ticketId = (await work.create({ title: "Validation" })).id;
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
