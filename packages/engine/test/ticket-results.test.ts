import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { ApiErrorSchema, parseWithSchema, type TicketResultResponse } from "@eevee/protocol";
import { EeveeApiError, type EeveeClient } from "@eevee/protocol/client";
import { lastMessage, messageText, waitFor, withTempDir, withTestEngine } from "./helpers.ts";

test("Ticket results keep each run addressable during later work, after compaction, and across restart", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const secondRunStarted = Promise.withResolvers<void>();
    const releaseSecondRun = Promise.withResolvers<void>();
    const responseFactory: FauxResponseFactory = async (context) => {
      const last = lastMessage(context);
      const text = last === undefined ? "" : messageText(last);
      if (text.startsWith("Ticket tk-")) return fauxAssistantMessage("Router acknowledged.");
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

    let projectId = "";
    let ticketId = "";
    let firstResult: TicketResultResponse | undefined;
    const readFirstResult = (client: EeveeClient) => client.getTicketResult(projectId, ticketId, 1);

    await withTestEngine(
      async ({ client }) => {
        projectId = (await client.createProject({ workspaces: [workspace], title: "History" }))
          .project.id;
        ticketId = (await client.createTicket(projectId, { title: "Two deliveries" })).ticket.id;
        assert.deepEqual(await client.listTicketResults(projectId, ticketId), {
          results: [],
          more: false,
        });

        const firstSend = await client.sendTicket(projectId, ticketId, {
          content: "deliver A",
          target: { kind: "new", assignment: "Deliver reports" },
        });
        await waitFor(
          async () =>
            (await client.getTicket(projectId, ticketId)).ticket.report?.text === "Report A",
          "first report",
        );
        firstResult = await readFirstResult(client);
        assert.equal(firstResult.result.text, "Report A");
        assert.deepEqual(firstResult.result.editedPaths, ["a.ts"]);

        await client.sendTicket(projectId, ticketId, {
          content: "deliver B",
          target: { kind: "continue", conversationId: firstSend.conversationId },
        });
        await secondRunStarted.promise;
        try {
          const duringSecondRun = await client.listTicketResults(projectId, ticketId);
          assert.deepEqual(
            duringSecondRun.results.map((result) => result.run),
            [1],
          );
          assert.equal((await readFirstResult(client)).result.text, "Report A");
        } finally {
          releaseSecondRun.resolve();
        }

        await waitFor(
          async () =>
            (await client.getTicket(projectId, ticketId)).ticket.report?.text === "Report B",
          "second report",
        );
        const latestPage = await client.listTicketResults(projectId, ticketId, { limit: 1 });
        assert.deepEqual(
          latestPage.results.map((result) => result.run),
          [2],
        );
        assert.equal(latestPage.more, true);
        assert.equal("text" in (latestPage.results[0] ?? {}), false);
        assert.equal("editedPaths" in (latestPage.results[0] ?? {}), false);
        const olderPage = await client.listTicketResults(projectId, ticketId, {
          before: 2,
          limit: 1,
        });
        assert.deepEqual(
          olderPage.results.map((result) => result.run),
          [1],
        );
        assert.equal(olderPage.more, false);
        assert.deepEqual(await client.listTicketResults(projectId, ticketId, { before: 1 }), {
          results: [],
          more: false,
        });
        assert.equal(
          (await client.getTicketResult(projectId, ticketId, 2)).result.text,
          "Report B",
        );
        assert.deepEqual((await readFirstResult(client)).result.editedPaths, ["a.ts"]);
        const otherTicketId = (await client.createTicket(projectId, { title: "Other Ticket" }))
          .ticket.id;
        await assert.rejects(
          client.getTicketResult(projectId, otherTicketId, 1),
          (error: unknown) => error instanceof EeveeApiError && error.status === 404,
        );

        assert.equal(
          (await client.compactTicket(projectId, ticketId, firstSend.conversationId)).compacted,
          true,
        );
        assert.equal((await readFirstResult(client)).result.text, "Report A");
      },
      { dir, dataDir: home, responseFactory },
    );

    assert.ok(firstResult);
    await withTestEngine(
      async ({ client }) => {
        const restored = await readFirstResult(client);
        assert.equal(restored.result.text, "Report A");
        assert.deepEqual(restored.result.editedPaths, ["a.ts"]);
        assert.deepEqual(restored, firstResult);
      },
      { dir, dataDir: home, responseFactory },
    );
  });
});

test("Ticket result HTTP queries and run paths reject invalid numbers", async () => {
  await withTestEngine(async ({ client, url, dir }) => {
    const projectId = (await client.createProject({ workspaces: [dir] })).project.id;
    const ticketId = (await client.createTicket(projectId, { title: "Validation" })).ticket.id;
    const base = `${url}/api/projects/${projectId}/tickets/${ticketId}/results`;

    for (const [parameter, values] of Object.entries({
      before: ["", "0", "-1", "01", "1.5", "abc", "9007199254740992"],
      limit: ["", "0", "-1", "01", "1.5", "abc", "101", "9007199254740992"],
    })) {
      for (const value of values) {
        const response = await fetch(`${base}?${parameter}=${encodeURIComponent(value)}`);
        assert.equal(response.status, 400, `${parameter}=${value}`);
        assert.equal(parseWithSchema(ApiErrorSchema, await response.json()).code, "invalid_query");
      }
    }

    const invalidIds = ["0", "-1", "01", "1.5", "abc", "9007199254740992"];
    for (const run of invalidIds) {
      const response = await fetch(`${base}/${run}`);
      assert.equal(response.status, 400, `run=${run}`);
      assert.equal(parseWithSchema(ApiErrorSchema, await response.json()).code, "invalid_query");
    }
    const valid = await fetch(`${base}?before=1&limit=100`);
    assert.equal(valid.status, 200);
    await assert.rejects(
      client.getTicketResult(projectId, ticketId, 99),
      (error: unknown) => error instanceof EeveeApiError && error.status === 404,
    );
  });
});
