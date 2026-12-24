import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  fauxProvider,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import type { Harness, TaskId, ToolExecutionApi } from "@earendil-works/pi-durable";
import { INDEPENDENT_CHECK_NOTE, TicketId, validateWithSchema } from "@eevee/protocol";
import { ProjectIndexDoc, TicketIndexDoc, WorkQueueDoc } from "../src/docs.ts";
import { createRouterTicketTool } from "../src/extensions/router-ticket.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  waitFor,
} from "./project-fixture.ts";

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function directToolApi(harness: Harness, taskId: number): ToolExecutionApi {
  return {
    taskId: taskId as TaskId,
    callId: `test-call-${taskId}`,
    commit: harness.commit.bind(harness),
    snapshot: harness.snapshot.bind(harness),
  } as unknown as ToolExecutionApi;
}

test("model ticket create starts a batch of Workers atomically with shared body and normal defaults", async (t) => {
  const bodyMarker = "BODY_SENTINEL shared requirements";
  const promptA = "Investigate the parser only. PROMPT_A_SENTINEL";
  const promptB = "Check numeric edge cases. PROMPT_B_SENTINEL";
  const promptC = "Review error messages. PROMPT_C_SENTINEL";
  const initialPrompts: Record<string, string> = {};
  let ticketToolText = "";
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
  const f = await openTestProject({
    faux,
    config: {
      modelProfiles: {
        profiles: [
          {
            id: "Balanced",
            description: "Everyday work",
            model: { provider: faux.provider.id, modelId: "faux-1" },
          },
          {
            id: "Deep",
            description: "Deep work",
            model: { provider: faux.provider.id, modelId: "faux-2" },
          },
        ],
      },
    },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text === "Create batch.") {
        return reply(
          [
            call("ticket", {
              action: "create",
              title: "Shared build",
              body: `${bodyMarker}\n\nLong shared detail that must come from the Ticket brief.`,
              profile: "Balanced",
              assignments: [
                { title: "Parser pass", prompt: promptA },
                { title: "Numeric check", prompt: promptB, profile: "Deep", history: "own" },
                { title: "Copy review", prompt: promptC },
              ],
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult" && last.toolName === "ticket" && !ticketToolText) {
        ticketToolText = text;
        return reply("Batch created.");
      }
      for (const [key, prompt] of [
        ["A", promptA],
        ["B", promptB],
        ["C", promptC],
      ] as const) {
        const match = ctx.messages
          .filter((m) => m.role === "user")
          .map(messageText)
          .find((m) => m.endsWith(prompt));
        if (match && !initialPrompts[key]) {
          initialPrompts[key] = match;
          return reply(`Finished ${key}.`);
        }
      }
      return reply("Acknowledged.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;

  await p.router.send("Create batch.");
  await waitFor(() => isProjectQuiet(p), "batch workers finished");

  assert.match(ticketToolText, /^Created t-\d+ \| \[running\]/);
  const ticketId = TicketId.parse(ticketToolText.match(/t-\d+/)?.[0]);
  const ticket = await p.tickets.get(ticketId);
  assert.equal(ticket.status, "review");
  assert.equal(ticket.workers.length, 3);
  assert.deepEqual(
    ticket.workers.map((worker) => worker.dispatchNo),
    [1, 2, 3],
  );
  const [workerA, workerB, workerC] = ticket.workers;
  assert.ok(workerA && workerB && workerC);
  assert.notEqual(workerA.id, workerB.id);
  assert.notEqual(workerB.id, workerC.id);
  assert.notEqual(workerA.id, workerC.id);
  for (const worker of ticket.workers) assert.match(ticketToolText, new RegExp(worker.id));
  assert.deepEqual(
    ticket.workers.map((worker) => [
      worker.title,
      worker.profile,
      worker.model?.modelId,
      worker.history,
    ]),
    [
      ["Parser pass", "Balanced", "faux-1", "ticket"],
      ["Numeric check", "Deep", "faux-2", "own"],
      ["Copy review", "Balanced", "faux-1", "ticket"],
    ],
  );

  const a = initialPrompts.A;
  const b = initialPrompts.B;
  const c = initialPrompts.C;
  assert.ok(a && b && c);
  const promptTexts: string[] = [a, b, c];
  for (const initial of promptTexts) {
    assert.equal(occurrences(initial, bodyMarker), 1);
    assert.equal(
      occurrences(initial, "Long shared detail that must come from the Ticket brief."),
      1,
    );
  }
  assert.ok(
    promptTexts[0]?.includes(promptA) &&
      !promptTexts[0]?.includes(promptB) &&
      !promptTexts[0]?.includes(promptC),
  );
  assert.ok(
    promptTexts[1]?.includes(promptB) &&
      !promptTexts[1]?.includes(promptA) &&
      !promptTexts[1]?.includes(promptC),
  );
  assert.ok(
    promptTexts[2]?.includes(promptC) &&
      !promptTexts[2]?.includes(promptA) &&
      !promptTexts[2]?.includes(promptB),
  );
  assert.ok(!promptTexts[0]?.includes(INDEPENDENT_CHECK_NOTE));
  assert.ok(promptTexts[1]?.includes(INDEPENDENT_CHECK_NOTE));
  assert.ok(!promptTexts[2]?.includes(INDEPENDENT_CHECK_NOTE));
});

test("draft-only model ticket create stays a draft and normal worker start works afterwards", async (t) => {
  let createText = "";
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text === "Make draft.")
        return reply([call("ticket", { action: "create", title: "Draft first" })], {
          stopReason: "toolUse",
        });
      if (last?.role === "toolResult" && text.startsWith("Created draft") && !createText) {
        createText = text;
        const ticketId = TicketId.parse(text.match(/t-\d+/)?.[0]);
        return reply(
          [
            call("worker", {
              action: "start",
              ticketId,
              title: "Later worker",
              profile: "Balanced",
              prompt: "Later assignment.",
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult" && text.startsWith("Started Worker"))
        return reply("Worker started.");
      if (text.endsWith("Later assignment.")) return reply("Later worker done.");
      return reply("Acknowledged.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;

  await p.router.send("Make draft.");
  await waitFor(() => isProjectQuiet(p), "draft worker finished");

  assert.match(createText, /^Created draft /);
  const tickets = await p.tickets.list();
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0]?.workers.length, 1);
  assert.equal(tickets[0]?.workers[0]?.title, "Later worker");
  assert.equal(tickets[0]?.workers[0]?.history, "ticket");

  const tool = createRouterTicketTool({
    create: p.router.work.create,
    update: p.router.work.update,
  });
  assert.equal(tool.replay, "safe");
  const result = await tool.execute(
    { action: "create", title: "Programmatic draft" },
    directToolApi(p.harness, 700_001),
    BACKGROUND_CONTEXT,
  );
  assert.equal(result.isError, undefined);
  assert.ok(tool.structuredOutputSchema);
  assert.ok(
    validateWithSchema(
      tool.structuredOutputSchema as Parameters<typeof validateWithSchema>[0],
      result.structuredOutput,
    ).ok,
  );
  const structured = result.structuredOutput as {
    ticketId: string;
    revision: number;
    workerIds: string[];
  };
  assert.deepEqual(structured.workerIds, []);
  const draft = await p.tickets.get(TicketId.parse(structured.ticketId));
  assert.equal(draft.status, "draft");
  assert.equal(draft.revision, structured.revision);
  assert.deepEqual(draft.workers, []);
});

test("invalid batches fail without creating a Ticket, consuming serials, or queuing work", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  const tool = createRouterTicketTool({
    create: p.router.work.create,
    update: p.router.work.update,
  });
  const api = directToolApi(p.harness, 710_000);

  const cases: Record<string, unknown>[] = [
    {
      action: "create",
      title: "Schema bad",
      assignments: [
        { title: "First", prompt: "Valid prompt." },
        { title: "Second", prompt: "" },
      ],
    },
    {
      action: "create",
      title: "Blank prompt",
      assignments: [
        { title: "First", prompt: "Valid prompt." },
        { title: "Second", prompt: "   " },
      ],
    },
    {
      action: "create",
      title: "Unknown profile mid-batch",
      profile: "Balanced",
      assignments: [
        { title: "First", prompt: "Valid prompt." },
        { title: "Second", prompt: "Another valid prompt.", profile: "NoSuchProfile" },
      ],
    },
    {
      action: "create",
      title: "Mixed fields",
      check: [],
      assignments: [{ title: "First", prompt: "Valid prompt." }],
    },
  ];

  for (const [index, args] of cases.entries()) {
    const result = await tool.execute(
      args as Parameters<typeof tool.execute>[0],
      { ...api, taskId: (710_100 + index) as TaskId },
      BACKGROUND_CONTEXT,
    );
    assert.equal(result.isError, true, `case ${index} should be an error result`);
  }

  assert.deepEqual(await p.tickets.list(), []);
  assert.equal((await p.harness.snapshot(TicketIndexDoc, BACKGROUND_CONTEXT))?.lastTicket, 0);
  assert.deepEqual(
    (await p.harness.snapshot(WorkQueueDoc, BACKGROUND_CONTEXT))?.ticketIds ?? [],
    [],
  );
  assert.equal(
    (await p.harness.snapshot(ProjectIndexDoc, BACKGROUND_CONTEXT))?.nextTicketQueueSeq,
    undefined,
  );
});

test("replaying the same tool task concurrently or after restart never duplicates creations", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const args = {
    action: "create" as const,
    title: "Atomic batch",
    body: "Shared goal.",
    assignments: [
      { title: "Alpha", prompt: "Alpha assignment.", profile: "Balanced" },
      { title: "Beta", prompt: "Beta assignment.", history: "own" as const, profile: "Balanced" },
    ],
  };
  const makeTool = (project: typeof f.project) =>
    createRouterTicketTool({
      create: project.router.work.create,
      update: project.router.work.update,
    });

  const tool = makeTool(f.project);
  const api = directToolApi(f.project.harness, 720_000);
  const [first, concurrentReplay] = await Promise.all([
    tool.execute(args, api, BACKGROUND_CONTEXT),
    tool.execute(args, api, BACKGROUND_CONTEXT),
  ]);
  assert.equal(first.isError, undefined);
  assert.deepEqual(first.structuredOutput, concurrentReplay.structuredOutput);
  const receipt = first.structuredOutput as {
    ticketId: string;
    revision: number;
    workerIds: string[];
  };
  assert.equal(receipt.workerIds.length, 2);

  const reopened = await f.restart();
  const replayTool = makeTool(reopened);
  const afterCrash = await replayTool.execute(
    args,
    directToolApi(reopened.harness, 720_000),
    BACKGROUND_CONTEXT,
  );
  assert.equal(afterCrash.isError, undefined);
  assert.deepEqual(afterCrash.structuredOutput, first.structuredOutput);

  const stored = await reopened.tickets.get(TicketId.parse(receipt.ticketId));
  assert.equal(stored.revision, receipt.revision);
  assert.deepEqual(
    stored.workers.map((worker) => worker.id),
    receipt.workerIds,
  );
  assert.equal(stored.workers.length, 2);
  assert.equal(stored.status, "running");
  assert.equal((await reopened.tickets.list()).length, 1);

  const mismatch = await replayTool.execute(
    { ...args, body: "Changed goal." },
    directToolApi(reopened.harness, 720_000),
    BACKGROUND_CONTEXT,
  );
  assert.equal(mismatch.isError, true);
  assert.match(JSON.stringify(mismatch.output), /already used/);
  assert.equal((await reopened.tickets.list()).length, 1);

  const draftArgs = { action: "create" as const, title: "Replayed draft" };
  const draftApi = directToolApi(reopened.harness, 720_001);
  const draftOne = await replayTool.execute(draftArgs, draftApi, BACKGROUND_CONTEXT);
  const draftTwo = await replayTool.execute(draftArgs, draftApi, BACKGROUND_CONTEXT);
  assert.deepEqual(draftOne.structuredOutput, draftTwo.structuredOutput);
  assert.equal((await reopened.tickets.list()).length, 2);
  assert.equal(
    (await reopened.harness.snapshot(TicketIndexDoc, BACKGROUND_CONTEXT))?.lastTicket,
    2,
  );
  await routerSendTicket(
    reopened,
    stored.id,
    { kind: "start", title: "Later", profile: "Balanced" },
    "Later work.",
  );
  f.config.update((config) => ({ ...config, modelProfiles: { profiles: [] } }));
  const replay = await replayTool.execute(
    args,
    directToolApi(reopened.harness, 720_000),
    BACKGROUND_CONTEXT,
  );
  assert.equal(replay.isError, undefined, JSON.stringify(replay.output));
  assert.deepEqual((replay.structuredOutput as typeof receipt).workerIds, receipt.workerIds);
  assert.equal((await reopened.tickets.get(stored.id)).workers.length, 3);
});
