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
  ApiErrorSchema,
  parseWithSchema,
  type TicketResultResponse,
  TicketResultsResponseSchema,
} from "@eevee/protocol";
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
      if (text === "Describe A")
        return fauxAssistantMessage(
          [
            fauxToolCall("ticket", {
              action: "update",
              section: "report",
              ticketId,
              reportId: "R-00001",
              description: "Verified A",
            }),
          ],
          { stopReason: "toolUse" },
        );
      if (text === "Reject A" || text === "Accept B") {
        const accepted = text === "Accept B";
        return fauxAssistantMessage(
          [
            fauxToolCall("ticket", {
              action: "review",
              ticketId,
              reportId: accepted ? "R-00002" : "R-00001",
              accepted,
              description: accepted ? "Accepted B" : "Rejected A",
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
          target: { kind: "start", title: "Deliveries" },
        });
        assert.equal(firstSend.ticket.workers[0]?.title, "Deliveries");
        await waitFor(
          async () =>
            (await client.getTicket(projectId, ticketId)).ticket.report?.text === "Report A",
          "first report",
        );
        const { ticket: overview } = await client.getTicketOverview(projectId, ticketId);
        assert.equal(overview.report, undefined);
        assert.equal(overview.workers[0]?.conversationId, firstSend.conversationId);
        assert.equal((await readFirstResult(client)).result.text, "Report A");
        await client.sendRouterMessage(projectId, { text: "Describe A" });
        await waitFor(
          async () => (await readFirstResult(client)).result.description === "Verified A",
          "description",
        );
        firstResult = await readFirstResult(client);
        assert.equal(firstResult.result.text, "Report A");
        assert.equal(firstResult.result.workerTitle, "Deliveries");
        assert.deepEqual(firstResult.result.editedPaths, ["a.ts"]);
        await client.sendRouterMessage(projectId, { text: "Reject A" });
        await waitFor(
          async () => (await readFirstResult(client)).result.accepted === false,
          "Router rejected A",
        );
        await client.sendRouterMessage(projectId, { text: "Describe A" });
        await waitFor(
          async () => (await readFirstResult(client)).result.description === "Verified A",
          "description after review",
        );
        assert.equal((await readFirstResult(client)).result.accepted, false);

        await client.sendTicket(projectId, ticketId, {
          content: "deliver B",
          target: { kind: "start", title: "Second delivery" },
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
        assert.equal(latestPage.results[0]?.workerTitle, "Second delivery");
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
        const secondResult = (await client.getTicketResult(projectId, ticketId, 2)).result;
        assert.equal(secondResult.text, "Report B");
        assert.equal(secondResult.workerTitle, "Second delivery");
        assert.deepEqual((await readFirstResult(client)).result.editedPaths, ["a.ts"]);
        await client.sendRouterMessage(projectId, { text: "Accept B" });
        await waitFor(
          async () =>
            (await client.getTicketResult(projectId, ticketId, 2)).result.accepted === true,
          "Router accepted B",
        );
        const described = await client.listTicketEvents(projectId, ticketId, { limit: 100 });
        assert.ok(
          described.events.some(
            (event) => event.type === "report.described" && event.data.accepted === false,
          ),
        );
        assert.ok(
          described.events.some(
            (event) => event.type === "report.described" && event.data.accepted === true,
          ),
        );
        const reviewed = await client.getTicket(projectId, ticketId);
        await assert.rejects(
          client.updateTicket(projectId, ticketId, {
            status: "done",
            expectedRevision: reviewed.ticket.revision,
            acceptance: { runs: [1] },
          }),
          (error: unknown) =>
            error instanceof EeveeApiError &&
            error.status === 400 &&
            error.error.code === "invalid_request",
        );
        const completed = await client.updateTicket(projectId, ticketId, {
          status: "done",
          expectedRevision: reviewed.ticket.revision,
          acceptance: { runs: [2] },
        });
        assert.equal(completed.ticket.status, "done");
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
        firstResult = await readFirstResult(client);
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
        const page = await client.listTicketResults(projectId, ticketId, {
          reportsOnly: true,
          before: 2,
        });
        assert.equal(page.results[0]?.description, "Verified A");
        assert.equal(page.results[0]?.reportId, "R-00001");
      },
      { dir, dataDir: home, responseFactory },
    );
  });
});

test("Ticket result reportsOnly filters before paging while keeping Worker titles", async () => {
  const responseFactory: FauxResponseFactory = (context) => {
    const last = lastMessage(context);
    const text = last?.role === "user" ? messageText(last) : "";
    if (text.includes("fail 3")) {
      return fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "fixture failure",
      });
    }
    if (text.includes("deliver 1")) return fauxAssistantMessage("Report 1");
    if (text.includes("deliver 2")) return fauxAssistantMessage("Report 2");
    return fauxAssistantMessage("Router acknowledged.");
  };
  await withTestEngine(
    async ({ client, url, dir }) => {
      const projectId = (await client.createProject({ workspaces: [dir], title: "Reports" }))
        .project.id;
      const ticketId = (await client.createTicket(projectId, { title: "Filtering" })).ticket.id;
      await client.sendTicket(projectId, ticketId, {
        content: "deliver 1",
        target: { kind: "start", title: "  Deliveries  " },
      });
      await waitFor(
        async () =>
          (await client.getTicket(projectId, ticketId)).ticket.report?.text === "Report 1",
        "first report",
      );
      assert.equal(
        (await client.getTicket(projectId, ticketId)).ticket.workers[0]?.title,
        "Deliveries",
      );
      await client.sendTicket(projectId, ticketId, {
        content: "deliver 2",
        target: { kind: "start", title: "Deliveries" },
      });
      await waitFor(
        async () =>
          (await client.getTicket(projectId, ticketId)).ticket.report?.text === "Report 2",
        "second report",
      );
      await client.sendTicket(projectId, ticketId, {
        content: "fail 3",
        target: { kind: "start", title: "Deliveries" },
      });
      await waitFor(
        async () =>
          (await client.getTicket(projectId, ticketId)).ticket.workers.find(
            (worker) => worker.n === 3,
          )?.status === "failed",
        "failed third run",
      );

      const all = await client.listTicketResults(projectId, ticketId);
      assert.deepEqual(
        all.results.map((result) => [result.run, result.outcome, result.workerTitle]),
        [
          [3, "failed", "Deliveries"],
          [2, "review", "Deliveries"],
          [1, "review", "Deliveries"],
        ],
      );
      assert.equal(all.more, false);

      const newest = await client.listTicketResults(projectId, ticketId, { limit: 1 });
      assert.deepEqual(
        newest.results.map((result) => result.run),
        [3],
      );
      assert.equal(newest.more, true);

      const firstReportPage = await client.listTicketResults(projectId, ticketId, {
        reportsOnly: true,
        limit: 1,
      });
      assert.deepEqual(
        firstReportPage.results.map((result) => result.run),
        [2],
      );
      assert.equal(firstReportPage.more, true);

      const olderReportPage = await client.listTicketResults(projectId, ticketId, {
        reportsOnly: true,
        before: 2,
        limit: 1,
      });
      assert.deepEqual(
        olderReportPage.results.map((result) => result.run),
        [1],
      );
      assert.equal(olderReportPage.more, false);

      const allReports = await client.listTicketResults(projectId, ticketId, {
        reportsOnly: true,
        limit: 2,
      });
      assert.deepEqual(
        allReports.results.map((result) => result.run),
        [2, 1],
      );
      assert.equal(allReports.more, false);

      const reportsFalse = await client.listTicketResults(projectId, ticketId, {
        reportsOnly: false,
        limit: 1,
      });
      assert.deepEqual(
        reportsFalse.results.map((result) => result.run),
        [3],
      );
      assert.equal(reportsFalse.more, true);

      const raw = await fetch(
        `${url}/api/projects/${projectId}/tickets/${ticketId}/results?reportsOnly=true&limit=1`,
      );
      assert.equal(raw.status, 200);
      const parsed = parseWithSchema(TicketResultsResponseSchema, await raw.json());
      assert.deepEqual(
        parsed.results.map((result) => result.run),
        [2],
      );
      assert.equal(parsed.more, true);

      const failed = (await client.getTicketResult(projectId, ticketId, 3)).result;
      assert.equal(failed.outcome, "failed");
      assert.equal(failed.workerTitle, "Deliveries");
      assert.equal(failed.text, undefined);
      const reported = (await client.getTicketResult(projectId, ticketId, 1)).result;
      assert.equal(reported.text, "Report 1");
      assert.equal(reported.workerTitle, "Deliveries");
    },
    { responseFactory },
  );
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
    for (const value of ["", "1", "yes", "TRUE", "true "]) {
      const response = await fetch(`${base}?reportsOnly=${encodeURIComponent(value)}`);
      assert.equal(response.status, 400, `reportsOnly=${value}`);
      assert.equal(parseWithSchema(ApiErrorSchema, await response.json()).code, "invalid_query");
    }
    const send = `${url}/api/projects/${projectId}/tickets/${ticketId}/send`;
    for (const target of [
      { kind: "start" },
      { kind: "start", title: "" },
      { kind: "start", title: "   " },
      { kind: "start", title: "x".repeat(121) },
      { kind: "start", title: "Work", assignment: "Removed" },
      { kind: "new", title: "Work", assignment: "Removed" },
      { kind: "continue", conversationId: 1 },
      { kind: "send", conversationId: 0 },
    ]) {
      const response = await fetch(send, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "work", target }),
      });
      assert.equal(response.status, 400, JSON.stringify(target));
      assert.equal(parseWithSchema(ApiErrorSchema, await response.json()).code, "invalid_request");
    }
    assert.deepEqual((await client.getTicket(projectId, ticketId)).ticket.workers, []);
    for (const body of [
      { progress: "Overall" },
      { description: "Not public" },
      { accepted: true },
    ]) {
      const response = await fetch(`${url}/api/projects/${projectId}/tickets/${ticketId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(parseWithSchema(ApiErrorSchema, await response.json()).code, "invalid_request");
    }
    const valid = await fetch(`${base}?before=1&limit=100`);
    assert.equal(valid.status, 200);
    const reportsValid = await fetch(`${base}?reportsOnly=true&before=1&limit=100`);
    assert.equal(reportsValid.status, 200);
    const acceptancesBase = `${url}/api/projects/${projectId}/tickets/${ticketId}/acceptances`;
    const acceptancesQuery = await fetch(`${acceptancesBase}?reportsOnly=invalid`);
    assert.equal(acceptancesQuery.status, 200);
    assert.deepEqual(await acceptancesQuery.json(), { acceptances: [], more: false });
    await assert.rejects(
      client.getTicketResult(projectId, ticketId, 99),
      (error: unknown) => error instanceof EeveeApiError && error.status === 404,
    );
  });
});
