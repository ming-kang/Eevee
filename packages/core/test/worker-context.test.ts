import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  createModels,
  fauxProvider,
  getCurrentSystemPrompt,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { isCompactionEntry, parseCompaction, type TicketId } from "@eevee/protocol";
import { formatTicketBrief } from "../src/agent-input.ts";
import { RouterMessageEntry, WorkerRunDoc } from "../src/docs.ts";
import { resolveProjectLimits } from "../src/project-config.ts";
import { roleCompaction } from "../src/role-config.ts";
import { readStoredTicket } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  compactTicketWorker,
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  roots,
  routerCloseWorker,
  routerCreateTicket,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("a 32K Worker reads four files without summarizing each result, then compacts when full", async () => {
  const source = "export const example = 'workspace input';\n".repeat(310);
  const paths = ["a.ts", "b.ts", "c.ts", "d.ts"];
  let reads = 0;
  let summaries = 0;
  let extraContextRequested = false;
  const f = await openTestProject({
    faux: fauxProvider({ models: [{ id: "faux-1", contextWindow: 32_768 }] }),
    setup: async (_, workDir) => {
      await Promise.all(paths.map((path) => writeFile(join(workDir, path), source)));
    },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.startsWith("<compaction-request>")) {
        assert.doesNotMatch(
          ctx.messages.map(messageText).join("\n"),
          /Continue with extra context/,
        );
        summaries++;
        return reply("Early work was summarized.");
      }
      if (!getCurrentSystemPrompt(ctx.messages).includes("<worker-role>")) return reply("Noted.");
      if (last?.role === "toolResult" && last.toolName === "message_router") {
        extraContextRequested = true;
        return reply("Finished reading; need extra context.");
      }
      if (last?.role === "toolResult" && last.toolName === "read" && !last.isError) reads++;
      const path = paths[reads];
      if (path === undefined && last?.role === "toolResult" && last.toolName === "read")
        return reply([call("message_router", { message: "Ready for extra context?" })], {
          stopReason: "toolUse",
        });
      return path === undefined
        ? reply("Finished reading.")
        : reply([call("read", { path })], { stopReason: "toolUse" });
    }),
  });
  try {
    const { project } = f;
    const ticket = await startTicket(project, {
      title: "Read four files",
      prompt: "Inspect the files",
    });
    await waitFor(
      async () =>
        extraContextRequested &&
        (await project.tickets.result(ticket.id, ticket.workerId)).text ===
          "Finished reading; need extra context.",
      "all reads and normal reply after message_router",
    );
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    const worker = await project.harness.conversation(
      workerConversationId(ticket.workerId),
      BACKGROUND_CONTEXT,
    );
    assert.ok(worker);
    const compactions = async () => (await conversationEntries(worker)).filter(isCompactionEntry);
    assert.equal(reads, 4);
    assert.equal(summaries, 0);
    assert.equal((await compactions()).length, 0);
    await routerSendTicket(
      project,
      ticket.id,
      { kind: "send", workerId: ticket.workerId },
      `Continue with extra context: ${"x".repeat(60_000)}`,
    );
    await waitFor(() => isProjectQuiet(project), "threshold compaction and report");
    assert.equal(summaries, 1);
    const checkpoints = await compactions();
    assert.equal(checkpoints.length, 1);
    const handoff = checkpoints[0]?.model?.map(messageText).join("") ?? "";
    assert.match(handoff, /Early work was summarized\./);
    assert.equal(parseCompaction(handoff).files?.read, 4);
    assert.doesNotMatch(handoff, /<read-files>/);
    assert.equal((await project.tickets.get(ticket.id)).workers[0]?.activity, "idle");
    assert.equal((await project.tickets.get(ticket.id)).workers.length, 1);
  } finally {
    await f.close();
  }
});

test("roles share model watermarks, keep different recent history and respect Harness overrides", () => {
  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "standard", contextWindow: 128_000 }] });
  models.setProvider(faux.provider);
  const model = { provider: faux.provider.id, modelId: "standard" };
  const target = {
    models,
    config: {
      title: "Budget",
      workDir: "/work",
      workspaces: roots("/ws"),
      limits: resolveProjectLimits(),
    },
  };
  for (const role of ["router", "worker"] as const) {
    assert.deepEqual(roleCompaction(role, target, model), {
      reserveTokens: 19_200,
      keepRecentTokens: role === "router" ? 2_176 : 0,
      backgroundTokens: 6_400,
    });
    assert.equal(roleCompaction(role, target, undefined), null);
    assert.equal(
      roleCompaction(role, { ...target, settingsCompaction: { backgroundTokens: 0 } }, model),
      undefined,
    );
  }
});

for (const variant of ["missing", "present", "oversized"] as const) {
  test(`a Worker continues from a lossy cached summary with its Ticket and to-dos in the same run (${variant})`, async () => {
    let brief = "";
    let continued: string[] = [];
    let continuedLast = "";
    let paused = false;
    const f = await openTestProject({
      project: { settings: { compaction: { keepRecentTokens: 12, backgroundTokens: 0 } } },
      responses: fauxResponses((ctx) => {
        const last = lastNonSystem(ctx);
        const text = last ? messageText(last) : "";
        if (text.startsWith("<compaction-request>")) {
          return reply(
            variant === "present" ? `Earlier work finished.\n\n${brief}` : "Earlier work finished.",
          );
        }
        if (!getCurrentSystemPrompt(ctx.messages).includes("<worker-role>")) return reply("Noted.");
        if (last?.role === "toolResult" && last.toolName === "message_router") {
          paused = true;
          return reply("Paused for direction.");
        }
        if (text.endsWith("Continue here")) {
          continued = ctx.messages.filter((m) => m.role === "user").map(messageText);
          continuedLast = last ? messageText(last) : "";
        }
        if (text.endsWith("Inspect this")) {
          return reply(
            [
              { type: "text", text: "Completed the initial investigation. ".repeat(5) },
              call("message_router", { message: "Ready for next step?" }),
            ],
            { stopReason: "toolUse" },
          );
        }
        return reply("OK");
      }),
    });
    try {
      const { project } = f;
      const t = await routerCreateTicket(project, {
        content:
          variant === "oversized"
            ? `# Compatibility\n\noversized-private-marker${"x".repeat(20_000)}`
            : "# Compatibility\n\nPreserve the public API.\n\n- [ ] Verify the CLI",
      });
      brief = formatTicketBrief(t);
      const { workerId } = await routerSendTicket(
        project,
        t.id,
        { kind: "start", profile: "Balanced", title: "Compatibility" },
        "Inspect this",
      );
      await waitFor(
        async () => paused && (await project.tickets.get(t.id)).workers[0]?.activity === "idle",
        "Worker idle after normal reply following message_router",
      );
      await project.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(await compactTicketWorker(project, workerId), true);
      await routerSendTicket(project, t.id, { kind: "send", workerId }, "Continue here");
      await waitFor(() => isProjectQuiet(project), "continued after compact");
      assert.ok(continuedLast.endsWith("Continue here"));
      const summary = continued.find((s) => s.includes("Earlier work finished."));
      assert.equal(summary?.split(`<ticket id="${t.id}"`).length, 2);
      if (variant === "oversized") {
        assert.ok(!summary?.includes("x".repeat(5000)));
        assert.match(summary ?? "", /Outline/);
        assert.match(summary ?? "", /eevee:t-1\?revision=\d+&offset=\d+/);
      } else {
        assert.ok(summary?.includes("Preserve the public API."));
        assert.ok(summary?.includes("- [ ] Verify the CLI"));
      }
      assert.equal(continued.filter((m) => m.includes("<ticket ")).length, 1);
      const { items } = await project.agents.entries(
        { kind: "worker", ticketId: t.id, workerId },
        { order: "ascending" },
        50,
      );
      const routerEntries = items.filter((e) => e.kind === "eevee.router-message");
      assert.equal(routerEntries.length, 2);
      assert.ok(
        routerEntries[1]?.model?.some((message) => messageText(message).includes("Continue here")),
      );
      assert.equal((await project.tickets.get(t.id)).workers.length, 1);
    } finally {
      await f.close();
    }
  });
}

for (const native of [false, true]) {
  test(`a Worker checkpoint carries its Ticket and attributed directions across ${native ? "overflow" : "direct compaction"}`, async () => {
    let ticketId: TicketId;
    let overflow = native;
    let instruction = "";
    const requests: string[][] = [];
    const initialReply = "Completed initial investigation. ".repeat(5).trim();
    const oldReply = "Recorded old direction. ".repeat(5).trim();
    const recentReply = "Recorded recent direction. ".repeat(5).trim();
    const f = await openTestProject({
      project: {
        settings: {
          compaction: { keepRecentTokens: 12, backgroundTokens: 0 },
          retry: { enabled: false },
        },
      },
      responses: fauxResponses((ctx) => {
        const last = lastNonSystem(ctx);
        const text = last ? messageText(last) : "";
        if (text.startsWith("<compaction-request>")) {
          instruction = text;
          return reply("Summary without details.");
        }
        if (text === "Delegate it") {
          return reply(
            [
              call("worker", {
                action: "start",
                profile: "Balanced",
                ticketId,
                title: "API",
                prompt: "Check Windows paths.",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (!getCurrentSystemPrompt(ctx.messages).includes("<worker-role>")) return reply("Noted.");
        if (text.includes("Continue now")) {
          if (overflow) {
            overflow = false;
            return reply("", {
              stopReason: "error",
              errorMessage: "prompt is too long: maximum context length exceeded",
            });
          }
          requests.push(
            ctx.messages
              .filter((m) => m.role === "user" || m.role === "toolResult")
              .map(messageText),
          );
          return reply([call("read", { path: `eevee:${ticketId}` })], { stopReason: "toolUse" });
        }
        if (text.endsWith("Check Windows paths.")) return reply(initialReply);
        if (text.endsWith("Old direction.")) return reply(oldReply);
        if (text.endsWith("Preserve legacy flags.")) return reply(recentReply);
        if (
          last?.role === "toolResult" &&
          last.toolName === "read" &&
          ctx.messages.some((message) => messageText(message).endsWith("Continue now"))
        ) {
          requests.push(
            ctx.messages
              .filter((m) => m.role === "user" || m.role === "toolResult")
              .map(messageText),
          );
        }
        return reply("Completed initial investigation. ".repeat(5));
      }),
    });
    try {
      const { project } = f;
      const ticket = await routerCreateTicket(project, { content: "# API\n\nOld draft text.\n" });
      ticketId = ticket.id;
      await project.router.send("Delegate it");
      await waitFor(
        async () => (await project.tickets.get(ticketId)).workers.length === 1,
        "Worker started",
      );
      const [worker] = (await project.tickets.get(ticketId)).workers;
      assert.ok(worker);
      await waitFor(
        async () => (await project.tickets.result(ticketId, worker.id)).text === initialReply,
        "initial assignment reply",
      );
      const target = { kind: "send", workerId: worker.id } as const;
      await routerSendTicket(project, ticketId, target, "Old direction.");
      await waitFor(
        async () => (await project.tickets.result(ticketId, worker.id)).text === oldReply,
        "old direction processed",
      );
      await routerSendTicket(project, ticketId, target, "Preserve legacy flags.");
      await waitFor(
        async () => (await project.tickets.result(ticketId, worker.id)).text === recentReply,
        "recent direction processed",
      );
      if (!native) assert.equal(await compactTicketWorker(project, target.workerId), true);
      const currentTicket = await readStoredTicket(project.harness, ticketId, BACKGROUND_CONTEXT);
      await project.router.work.edit(ticketId, {
        revision: currentTicket.revision,
        edits: [
          {
            oldText: "Old draft text.",
            newText: "Current API requirement.\n\n- [ ] Check compatibility",
          },
        ],
      });
      await routerSendTicket(project, ticketId, target, "Continue now");
      await waitFor(() => isProjectQuiet(project), "continued after lossy summary");
      assert.equal(requests.length, 2);
      assert.match(instruction, /resume the assignment without repeating work/);
      assert.match(instruction, /language of the assignment/);
      assert.match(instruction, /latest scope and constraints.*guidance changed/);
      assert.match(instruction, /key decisions.*reasons and sources/);
      assert.match(instruction, /what the evidence established or ruled out/);
      assert.match(instruction, /uncertainty.*evidence is missing or clipped/);
      assert.match(instruction, /Eevee adds ticket, assignment, directions separately/);
      assert.match(instruction, /still running or awaiting verification/);
      assert.match(instruction, /Rewrite any earlier summary in light of the conversation/);
      assert.doesNotMatch(instruction, /pick up the conversation naturally/);
      const { items } = await project.agents.entries(
        { kind: "worker", ticketId, workerId: worker.id },
        { order: "ascending" },
        50,
      );
      const [initial, old, recent] = items.filter((entry) => RouterMessageEntry.is(entry));
      assert.ok(initial && old && recent);
      for (const users of requests) {
        const checkpoint = users.find((s) => s.includes("Summary without details."));
        assert.ok(checkpoint);
        assert.match(checkpoint, native ? /Current API requirement\./ : /Old draft text\./);
        assert.ok(checkpoint.includes(`<assignment>\n[Router #${initial.id}]`));
        assert.match(checkpoint, /Check Windows paths\.\n<\/assignment>/);
        assert.equal(users.join("\n").split("Check Windows paths.").length, 2);
        assert.ok(
          checkpoint.includes(
            `<directions>\n[Router #${old.id}]\nOld direction.\n\n[Router #${recent.id}]\nPreserve legacy flags.\n</directions>`,
          ),
        );
        assert.doesNotMatch(checkpoint, /Continue now/);
        const continueText = users.find((text) => text.endsWith("Continue now"));
        assert.ok(continueText !== undefined);
        assert.doesNotMatch(continueText, /\[Ticket updated\]/);
        assert.equal(users.join("\n").split("Preserve legacy flags.").length, 2);
      }
      assert.deepEqual(
        (await project.tickets.get(ticketId)).workers.map(({ id }) => id),
        [target.workerId],
      );
    } finally {
      await f.close();
    }
  });
}

test("a Router model change updates its budget and leaves a finished Worker's budget intact", async () => {
  const faux = fauxProvider({
    models: [
      { id: "faux-1", contextWindow: 1_048_576 },
      { id: "small", contextWindow: 128_000 },
    ],
  });
  const f = await openTestProject({
    faux,
    responses: fauxResponses(() => reply("OK")),
  });
  try {
    const { project, config } = f;
    const t = await startTicket(project, { title: "Limits", prompt: "Inspect" });
    await waitFor(() => isProjectQuiet(project), "Worker reply");
    await routerCloseWorker(project, t.workerId);
    const worker = await project.harness.conversation(
      workerConversationId(t.workerId),
      BACKGROUND_CONTEXT,
    );
    assert.ok(worker);
    const policy = async () => (await worker.agent(BACKGROUND_CONTEXT)).compaction;
    const expected = { reserveTokens: 648_576, backgroundTokens: 50_000, keepRecentTokens: 0 };
    const routerBudget = { ...expected, keepRecentTokens: 8_000 };
    assert.deepEqual(await policy(), expected);
    assert.deepEqual((await project.root.agent(BACKGROUND_CONTEXT)).compaction, routerBudget);
    config.update((current) => ({
      ...current,
      modelSlots: { router: { provider: faux.provider.id, modelId: "small" } },
    }));
    await project.configApplied();
    assert.deepEqual((await project.root.agent(BACKGROUND_CONTEXT)).compaction, {
      reserveTokens: 19_200,
      backgroundTokens: 6_400,
      keepRecentTokens: 2_176,
    });
    assert.deepEqual(await policy(), expected);
  } finally {
    await f.close();
  }
});

test("the original Assignment survives a full directions budget without scanning the older gap", async (t) => {
  const fixture = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 12, backgroundTokens: 0 } } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("<compaction-request>")) return reply("Work paused.");
      if (!getCurrentSystemPrompt(ctx.messages).includes("<worker-role>")) return reply("Noted.");
      if (text.endsWith("Finish now.")) return reply("Finished.");
      const match = /Direction (\d):/.exec(text);
      if (match) return reply(`Acknowledged direction ${match[1]}.`);
      if (text.endsWith("Latest guidance.")) return reply("Acknowledged latest.");
      return reply("Initial work paused.");
    }),
  });
  t.after(() => fixture.close());
  const { project } = fixture;
  const { id, workerId } = await startTicket(project, {
    title: "Scoped audit",
    prompt: `Original grant: inspect only. ${"📚".repeat(5000)} End of grant.`,
  });
  const conversationId = workerConversationId(workerId);
  await waitFor(
    async () =>
      (await project.tickets.result(id, workerId)).text === "Initial work paused." &&
      (await project.tickets.get(id)).workers[0]?.activity === "idle",
    "initial work replied",
  );
  await project.harness.commit(async (tx) => {
    for (let i = 0; i < 150; i++) await tx.appendEntry(conversationId, { kind: "test.gap" });
  }, BACKGROUND_CONTEXT);
  for (let i = 1; i <= 6; i++) {
    await routerSendTicket(
      project,
      id,
      { kind: "send", workerId },
      `${i === 5 ? "[Assignment]\n" : ""}Direction ${i}: ${"x".repeat(3500)}`,
    );
    await waitFor(
      async () =>
        (await project.tickets.result(id, workerId)).text === `Acknowledged direction ${i}.`,
      `direction ${i} processed`,
    );
  }
  const scans = t.mock.method(MemoryStorage.prototype, "scanEntries");
  assert.equal(await compactTicketWorker(project, workerId), true);
  const pages = () =>
    scans.mock.calls.filter(
      ({ arguments: [query] }) =>
        query.conversationId === conversationId &&
        query.order === "descending" &&
        query.maxEntryId !== undefined,
    );
  assert.equal(pages().length, 0);
  await routerSendTicket(project, id, { kind: "send", workerId }, "Latest guidance.");
  await waitFor(
    async () => (await project.tickets.result(id, workerId)).text === "Acknowledged latest.",
    "latest guidance processed",
  );
  assert.equal(await compactTicketWorker(project, workerId), true);
  const olderPages = pages();
  scans.mock.restore();
  await routerSendTicket(project, id, { kind: "send", workerId }, "Finish now.");
  await waitFor(() => isProjectQuiet(project), "Worker report");
  const worker = await project.harness.conversation(conversationId, BACKGROUND_CONTEXT);
  assert.ok(worker);
  const items = await conversationEntries(worker);
  const sources = items.filter((entry) => RouterMessageEntry.is(entry));
  const checkpoints = items.filter(isCompactionEntry);
  assert.equal(checkpoints.length, 2);
  const [first, second] = checkpoints;
  assert.ok(first?.head && second);
  assert.deepEqual(
    olderPages.map(({ arguments: [query] }) => query.maxEntryId),
    [first.head - 1],
  );
  const summary = first.model?.map(messageText).join("") ?? "";
  const followUp = second.model?.map(messageText).join("") ?? "";
  assert.equal(followUp.split("Original grant:").length, 2);
  assert.ok(followUp.includes(`[Router #${sources.at(-2)?.id}]\nLatest guidance.`));
  assert.equal(followUp.split("Direction 5:").length, 2);
  assert.doesNotMatch(followUp, /Finish now/);
  assert.match(summary, /Work paused\./);

  assert.equal(summary.split("Original grant:").length, 2);
  const assignment = summary.match(/<assignment>\n([\s\S]*?)\n<\/assignment>/)?.[1];
  assert.ok(assignment);
  assert.ok(assignment.includes(`[Router #${sources[0]?.id}]`));
  assert.ok(
    assignment.includes(`history(action="read", from=${sources[0]?.id}, to=${sources[0]?.id})`),
  );
  assert.match(assignment, /latest Router guidance takes precedence/);
  assert.doesNotMatch(assignment, /<ticket|Direction/);
  assert.ok(assignment.isWellFormed());
  assert.match(assignment, /End of grant\.$/);
  assert.equal(sources.length, 9);
  const run = await project.harness.snapshot(WorkerRunDoc, conversationId, BACKGROUND_CONTEXT);
  assert.equal(run?.assignmentEntryId, sources[0]?.id);
  assert.match(summary, /Earlier messages are omitted\./);
  assert.doesNotMatch(summary, /Direction 1:/);
  assert.doesNotMatch(summary, /Finish now/);
  for (const [i, source] of sources.slice(0, 6).entries()) {
    if (i >= 2)
      assert.ok(
        summary.includes(
          `[Router #${source.id}]\n${i === 5 ? "[Assignment]\n" : ""}Direction ${i}:`,
        ),
      );
  }
});

test("a full directions budget never recovers a pre-reset Assignment, even after another compaction", async (t) => {
  const fixture = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 12, backgroundTokens: 0 } } },
    responses: fauxResponses(() => reply("Done.")),
  });
  t.after(() => fixture.close());
  const { project } = fixture;
  const { workerId } = await startTicket(project, { title: "Audit", prompt: "Original grant." });
  await waitFor(() => isProjectQuiet(project), "Worker report");
  const worker = await project.harness.conversation(
    workerConversationId(workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(worker);
  await worker.reset(undefined, BACKGROUND_CONTEXT);
  for (let pass = 1; pass <= 2; pass++) {
    await project.harness.commit(async (tx) => {
      for (let i = 1; i <= 6; i++) {
        await tx.appendEntry(RouterMessageEntry, worker.id, {
          data: { text: `Direction ${pass}.${i}: ${"x".repeat(3500)}` },
          model: [
            {
              role: "user",
              content: `[Router]\nDirection ${pass}.${i}: ${"x".repeat(3500)}`,
              timestamp: Date.now(),
            },
          ],
        });
      }
    }, BACKGROUND_CONTEXT);
    assert.equal(await compactTicketWorker(project, workerId), true);
    const summary: string =
      (await conversationEntries(worker))
        .findLast(isCompactionEntry)
        ?.model?.map(messageText)
        .join("") ?? "";
    assert.match(summary, /Earlier messages are omitted/);
    assert.ok(summary.includes(`Direction ${pass}.5:`));
    assert.doesNotMatch(summary, /<assignment>|Original grant/);
  }
});
