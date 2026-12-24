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
  isReport,
  type ProjectId,
  parseWithSchema,
  type TicketId,
  type TicketResultResponse,
  TicketResultsResponseSchema,
  WorkerId,
} from "@eevee/protocol";
import { EeveeApiError, type EeveeClient } from "@eevee/protocol/client";
import {
  createRouterWork,
  lastMessage,
  messageText,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";
import { replyReference, saveReportArgs } from "./report-workflow.ts";

test("Ticket results keep each run addressable during later work, after compaction, and across restart", async () => {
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
    let firstResult: TicketResultResponse | undefined;
    const readFirstResult = (client: EeveeClient) =>
      client.getTicketResult(projectId, ticketId, firstWorker);

    await withTestEngine(
      async ({ client, engine }) => {
        projectId = (await client.createProject({ workspaces: [workspace], title: "History" }))
          .project.id;
        using work = await createRouterWork(engine, projectId);
        ticketId = (await work.create({ title: "Two deliveries" })).id;
        assert.deepEqual(await client.listTicketResults(projectId, ticketId), {
          results: [],
          more: false,
        });

        const firstSend = await work.send(
          ticketId,
          { kind: "start", title: "Deliveries" },
          "deliver A",
        );
        firstWorker = firstSend.workerId;
        assert.equal(firstSend.ticket.workers[0]?.title, "Deliveries");
        await waitFor(
          async () => (await client.getTicket(projectId, ticketId)).ticket.status === "review",
          "first report",
        );
        const { ticket: overview } = await client.getTicket(projectId, ticketId);
        assert.equal(overview.workers[0]?.id, firstWorker);
        assert.equal(overview.workers[0]?.status, "review");
        assert.equal(overview.workers[0]?.replySummary, "Report A");
        assert.equal(overview.workers[0]?.replySpecVersion, overview.specVersion);
        const rawA = (await readFirstResult(client)).result;
        assert.equal(rawA.text, "Report A");
        assert.equal(rawA.description, undefined);
        assert.equal(isReport(rawA), false);
        saveAReply = replyReference(rawA);
        await client.sendRouterMessage(projectId, { text: "Save A" });
        await waitFor(
          async () =>
            (await client.getTicket(projectId, ticketId)).ticket.workers[0]?.status ===
              "reported" &&
            (await readFirstResult(client)).result.description === "A delivery report",
          "saved report",
        );
        await client.sendRouterMessage(projectId, { text: "Describe A" });
        await waitFor(
          async () => (await readFirstResult(client)).result.description === "Verified A",
          "description",
        );
        firstResult = await readFirstResult(client);
        assert.equal(firstResult.result.text, "Report A");
        assert.equal(firstResult.result.workerTitle, "Deliveries");
        assert.equal(firstResult.result.outcome, "review");
        assert.equal(isReport(firstResult.result), true);
        assert.deepEqual(firstResult.result.editedPaths, ["a.ts"]);

        secondWorker = (
          await work.send(ticketId, { kind: "start", title: "Second delivery" }, "deliver B")
        ).workerId;
        await secondRunStarted.promise;
        try {
          const duringSecondRun = await client.listTicketResults(projectId, ticketId);
          assert.deepEqual(
            duringSecondRun.results.map((result) => result.dispatchNo),
            [1],
          );
          assert.equal((await readFirstResult(client)).result.text, "Report A");
        } finally {
          releaseSecondRun.resolve();
        }

        await waitFor(
          async () => (await client.getTicket(projectId, ticketId)).ticket.status === "review",
          "second report",
        );
        const latestPage = await client.listTicketResults(projectId, ticketId, { limit: 1 });
        assert.deepEqual(
          latestPage.results.map((result) => result.dispatchNo),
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
          olderPage.results.map((result) => result.dispatchNo),
          [1],
        );
        assert.equal(olderPage.more, false);
        assert.deepEqual(await client.listTicketResults(projectId, ticketId, { before: 1 }), {
          results: [],
          more: false,
        });
        const secondResult = (await client.getTicketResult(projectId, ticketId, secondWorker))
          .result;
        assert.equal(secondResult.text, "Report B");
        assert.equal(secondResult.workerTitle, "Second delivery");
        assert.deepEqual((await readFirstResult(client)).result.editedPaths, ["a.ts"]);
        assert.equal(secondResult.outcome, "review");
        assert.equal(secondResult.description, undefined);
        assert.equal(isReport(secondResult), false);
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
        assert.equal(
          (await client.getTicketResult(projectId, ticketId, secondWorker)).result.description,
          undefined,
        );
        await assert.rejects(
          work.update(ticketId, {
            status: "done",
            expectedRevision: (await client.getTicket(projectId, ticketId)).ticket.revision,
            acceptance: { reportWorkers: [firstWorker] },
          }),
          { code: "ticket_busy" },
        );
        saveBReply = replyReference(secondResult);
        await client.sendRouterMessage(projectId, { text: "Save B" });
        await waitFor(async () => {
          const current = await client.getTicket(projectId, ticketId);
          return (
            current.ticket.workers.find((worker) => worker.id === secondWorker)?.status ===
              "reported" &&
            (await client.getTicketResult(projectId, ticketId, secondWorker)).result.description ===
              "Saved B"
          );
        }, "Router saved B");
        assert.equal(
          isReport((await client.getTicketResult(projectId, ticketId, secondWorker)).result),
          true,
        );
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
        const reviewed = await client.getTicket(projectId, ticketId);
        const completed = await work.update(ticketId, {
          status: "done",
          expectedRevision: reviewed.ticket.revision,
          acceptance: { reportWorkers: [secondWorker] },
        });
        assert.equal(completed.status, "done");
        assert.equal(completed.acceptance?.by, "router");
        const otherTicketId = (await work.create({ title: "Other Ticket" })).id;
        await assert.rejects(
          client.getTicketResult(projectId, otherTicketId, firstWorker),
          (error: unknown) => error instanceof EeveeApiError && error.status === 404,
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
        assert.equal(page.results[0]?.workerId, firstWorker);
        assert.deepEqual(await client.getWorkerTicket(projectId, firstWorker), { ticketId });
      },
      { dir, dataDir: home, responseFactory },
    );
  });
});

test("Ticket result reportsOnly filters before paging while keeping Worker titles", async () => {
  const saveCalls = new Map<WorkerId, ReturnType<typeof saveReportArgs>>();
  const responseFactory: FauxResponseFactory = (context) => {
    const last = lastMessage(context);
    const text = last?.role === "user" ? messageText(last) : "";
    if (text.startsWith("Save report ")) {
      const workerId = WorkerId.parse(text.slice("Save report ".length));
      const args = saveCalls.get(workerId);
      assert.ok(args);
      return fauxAssistantMessage([fauxToolCall("report", args)], { stopReason: "toolUse" });
    }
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
    async ({ client, url, dir, engine }) => {
      const projectId = (await client.createProject({ workspaces: [dir], title: "Reports" }))
        .project.id;
      using work = await createRouterWork(engine, projectId);
      const ticketId = (await work.create({ title: "Filtering" })).id;
      const first = await work.send(
        ticketId,
        { kind: "start", title: "  Deliveries  " },
        "deliver 1",
      );
      await waitFor(
        async () =>
          (await client.getTicket(projectId, ticketId)).ticket.workers[0]?.status === "review",
        "first report",
      );
      assert.equal(
        (await client.getTicket(projectId, ticketId)).ticket.workers[0]?.title,
        "Deliveries",
      );
      const second = await work.send(ticketId, { kind: "start", title: "Deliveries" }, "deliver 2");
      await waitFor(
        async () =>
          (await client.getTicket(projectId, ticketId)).ticket.workers[1]?.status === "review",
        "second report",
      );
      const third = await work.send(ticketId, { kind: "start", title: "Deliveries" }, "fail 3");
      await waitFor(
        async () =>
          (await client.getTicket(projectId, ticketId)).ticket.workers.find(
            (worker) => worker.dispatchNo === 3,
          )?.status === "failed",
        "failed third run",
      );

      const all = await client.listTicketResults(projectId, ticketId);
      assert.deepEqual(
        all.results.map((result) => [result.dispatchNo, result.outcome, result.workerTitle]),
        [
          [3, "failed", "Deliveries"],
          [2, "review", "Deliveries"],
          [1, "review", "Deliveries"],
        ],
      );
      assert.equal(all.more, false);
      assert.ok(all.results.every((result) => !isReport(result)));
      assert.deepEqual(await client.listTicketResults(projectId, ticketId, { reportsOnly: true }), {
        results: [],
        more: false,
      });

      const newest = await client.listTicketResults(projectId, ticketId, { limit: 1 });
      assert.deepEqual(
        newest.results.map((result) => result.dispatchNo),
        [3],
      );
      assert.equal(newest.more, true);

      for (const workerId of [first.workerId, second.workerId]) {
        const { result } = await client.getTicketResult(projectId, ticketId, workerId);
        saveCalls.set(workerId, saveReportArgs(result, `Saved delivery ${result.dispatchNo}`));
        await client.sendRouterMessage(projectId, { text: `Save report ${workerId}` });
        await waitFor(
          async () =>
            (await client.getTicket(projectId, ticketId)).ticket.workers.find(
              (worker) => worker.id === workerId,
            )?.status === "reported",
          `report saved for ${workerId}`,
        );
      }

      const firstReportPage = await client.listTicketResults(projectId, ticketId, {
        reportsOnly: true,
        limit: 1,
      });
      assert.deepEqual(
        firstReportPage.results.map((result) => result.dispatchNo),
        [2],
      );
      assert.equal(firstReportPage.more, true);

      const olderReportPage = await client.listTicketResults(projectId, ticketId, {
        reportsOnly: true,
        before: 2,
        limit: 1,
      });
      assert.deepEqual(
        olderReportPage.results.map((result) => result.dispatchNo),
        [1],
      );
      assert.equal(olderReportPage.more, false);

      const allReports = await client.listTicketResults(projectId, ticketId, {
        reportsOnly: true,
        limit: 2,
      });
      assert.deepEqual(
        allReports.results.map((result) => result.dispatchNo),
        [2, 1],
      );
      assert.equal(allReports.more, false);

      const reportsFalse = await client.listTicketResults(projectId, ticketId, {
        reportsOnly: false,
        limit: 1,
      });
      assert.deepEqual(
        reportsFalse.results.map((result) => result.dispatchNo),
        [3],
      );
      assert.equal(reportsFalse.more, true);

      const raw = await fetch(
        `${url}${API_PREFIX}/projects/${projectId}/tickets/${ticketId}/results?reportsOnly=true&limit=1`,
      );
      assert.equal(raw.status, 200);
      const parsed = parseWithSchema(TicketResultsResponseSchema, await raw.json());
      assert.deepEqual(
        parsed.results.map((result) => result.dispatchNo),
        [2],
      );
      assert.equal(parsed.more, true);

      const failed = (await client.getTicketResult(projectId, ticketId, third.workerId)).result;
      assert.equal(failed.outcome, "failed");
      assert.equal(failed.workerTitle, "Deliveries");
      assert.equal(failed.text, undefined);
      const reported = (await client.getTicketResult(projectId, ticketId, first.workerId)).result;
      assert.equal(reported.text, "Report 1");
      assert.equal(reported.workerTitle, "Deliveries");
    },
    { responseFactory },
  );
});

test("Ticket result HTTP queries and Worker paths reject invalid parameters", async () => {
  await withTestEngine(async ({ client, url, dir, engine }) => {
    const projectId = (await client.createProject({ workspaces: [dir] })).project.id;
    using work = await createRouterWork(engine, projectId);
    const ticketId = (await work.create({ title: "Validation" })).id;
    const ticketPath = `${url}${API_PREFIX}/projects/${projectId}/tickets/${ticketId}`;
    const base = `${ticketPath}/results`;

    for (const [parameter, values] of Object.entries({
      before: ["", "0", "-1", "01", "1.5", "abc", "9007199254740992"],
      limit: ["", "0", "-1", "01", "1.5", "abc", "101", "9007199254740992"],
    })) {
      for (const value of values) {
        const response = await fetch(`${base}?${parameter}=${encodeURIComponent(value)}`);
        assert.equal(response.status, 400, `${parameter}=${value}`);
        assert.equal(
          parseWithSchema(ApiErrorSchema, await response.json()).code,
          "invalid_request",
        );
      }
    }

    const invalidIds = ["1", "w-0", "w--1", "w-01", "w-1.5", "w-abc", "w-9007199254740992", "t-1"];
    for (const workerId of invalidIds) {
      const response = await fetch(`${ticketPath}/workers/${workerId}/result`);
      assert.equal(response.status, 400, `workerId=${workerId}`);
      assert.equal(parseWithSchema(ApiErrorSchema, await response.json()).code, "invalid_request");
    }
    for (const value of ["", "1", "yes", "TRUE", "true "]) {
      const response = await fetch(`${base}?reportsOnly=${encodeURIComponent(value)}`);
      assert.equal(response.status, 400, `reportsOnly=${value}`);
      assert.equal(parseWithSchema(ApiErrorSchema, await response.json()).code, "invalid_request");
    }
    const valid = await fetch(`${base}?before=1&limit=100`);
    assert.equal(valid.status, 200);
    const reportsValid = await fetch(`${base}?reportsOnly=true&before=1&limit=100`);
    assert.equal(reportsValid.status, 200);
    const acceptancesBase = `${ticketPath}/acceptances`;
    const acceptancesQuery = await fetch(`${acceptancesBase}?reportsOnly=invalid`);
    assert.equal(acceptancesQuery.status, 200);
    assert.deepEqual(await acceptancesQuery.json(), { acceptances: [], more: false });
    await assert.rejects(
      client.getTicketResult(projectId, ticketId, WorkerId.from(99)),
      (error: unknown) => error instanceof EeveeApiError && error.status === 404,
    );
  });
});
