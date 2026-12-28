import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxProvider, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { WorkerTarget } from "@eevee/protocol";
import { AgentScheduleDoc } from "../src/docs.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  newRouterTask,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  waitFor,
} from "./project-fixture.ts";

test("one Ticket can dispatch A, then B, then a fresh Worker after restart receiving body conclusion links without peer transcripts", async (t) => {
  const prompts: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Noted.");
      if (
        text.includes("Review the copy.") ||
        text.includes("Check mobile") ||
        text.includes("Final check.")
      ) {
        prompts.push(ctx.messages.map(messageText).join("\n"));
      }
      return reply(`Report ${prompts.length}`);
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  const { id } = await routerCreateTicket(project, {
    content: "# One job\n\nBase requirement.\n\n## Conclusions\n",
  });
  const targetA = { kind: "start", profile: "Balanced", title: "Copy review" } as const;
  const initialPrompt = "Review the copy. First instructions.";
  const task = newRouterTask();
  const send = () => routerSendTicket(project, id, targetA, initialPrompt, task);
  const [a, retry] = await Promise.all([send(), send()]);
  assert.equal(a.workerId, retry.workerId);
  await waitFor(() => isProjectQuiet(project), "A reply");
  const aEntry = (await project.tickets.get(id)).workers[0]?.reply?.entryId;
  assert.ok(aEntry);
  await project.router.work.edit(id, {
    revision: (await project.tickets.get(id)).revision,
    edits: [
      {
        oldText: "## Conclusions\n",
        newText: `## Conclusions\n\n- [Copy review](eevee:${a.workerId}/m-${aEntry}) — copy findings\n`,
      },
    ],
  });
  const b = await routerSendTicket(
    project,
    id,
    { kind: "start", profile: "Balanced", title: "Mobile check" },
    "Check mobile",
  );
  await waitFor(() => isProjectQuiet(project), "B reply");
  assert.notEqual(a.workerId, b.workerId);
  assert.equal(prompts[1]?.match(/Check mobile/g)?.length, 1);
  assert.ok(prompts[1]?.includes(`eevee:${a.workerId}/m-${aEntry}`));
  assert.doesNotMatch(prompts[1] ?? "", /First instructions|Review the copy\./);
  const bEntry = (await project.tickets.get(id)).workers[1]?.reply?.entryId;
  assert.ok(bEntry);
  await project.router.work.edit(id, {
    revision: (await project.tickets.get(id)).revision,
    edits: [
      {
        oldText: "## Conclusions\n",
        newText: `## Conclusions\n\n- [Mobile](eevee:${b.workerId}/m-${bEntry}) — mobile findings\n`,
      },
    ],
  });
  const reopened = await f.restart();
  const replay = await routerSendTicket(reopened, id, targetA, initialPrompt, task);
  assert.equal(replay.workerId, a.workerId);
  assert.equal(replay.ticket.workers.length, 2);
  assert.equal(prompts.length, 2);
  const followUp = await routerSendTicket(
    reopened,
    id,
    { kind: "start", profile: "Balanced", title: "Final audit" },
    "Final check.",
  );
  await waitFor(() => isProjectQuiet(reopened), "fresh Worker");
  assert.notEqual(followUp.workerId, a.workerId);
  assert.notEqual(followUp.workerId, b.workerId);
  assert.match(prompts[2] ?? "", /Final check\./);
  assert.ok(prompts[2]?.includes(`eevee:${a.workerId}/m-${aEntry}`));
  assert.ok(prompts[2]?.includes(`eevee:${b.workerId}/m-${bEntry}`));
  assert.doesNotMatch(prompts[2] ?? "", /First instructions\.|Check mobile/);
  assert.deepEqual(
    (await reopened.tickets.get(id)).workers.map((w) => w.id),
    [a.workerId, b.workerId, followUp.workerId],
  );
  const other = await routerCreateTicket(reopened, { content: "# Other\n" });
  await assert.rejects(
    reopened.agents.entries({ kind: "worker", ticketId: other.id, workerId: a.workerId }, {}, 10),
    {
      code: "ticket_not_found",
    },
  );
});

test("a queued second Worker keeps its prompt, messages, run and receipt across restart", async (t) => {
  const inputs: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last).endsWith("Second input."))
        inputs.push(ctx.messages.map(messageText).join("\n"));
      return reply("Done.");
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  const { id } = await routerCreateTicket(project, { content: "# Reopen\n" });
  const a = await routerSendTicket(
    project,
    id,
    { kind: "start", profile: "Balanced", title: "Initial pass" },
    "Private A input.",
  );
  await waitFor(() => isProjectQuiet(project), "first reply");
  const question = await project.questions.create({
    ticketId: id,
    items: [{ question: "Review A?" }],
  });
  f.config.update((c) => ({ ...c, limits: { ...c.limits, maxActiveWorkers: 0 } }));
  await project.configApplied();
  const target = { kind: "start", profile: "Balanced", title: "Second Worker" } as const;
  const task = newRouterTask();
  const b = await routerSendTicket(project, id, target, "First input.", task);
  const appended = await routerSendTicket(
    project,
    id,
    { kind: "send", workerId: b.workerId },
    "Second input.",
  );
  assert.equal(appended.workerId, b.workerId);
  await project.router.work.edit(id, {
    revision: (await project.tickets.get(id)).revision,
    edits: [
      {
        oldText: "# Reopen",
        newText: "# Reopen\n\nUpdated while waiting.",
      },
    ],
  });
  await waitFor(
    async () =>
      ((await project.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items ?? []).some(
        (item) => item.conversationId === workerConversationId(b.workerId),
      ),
    "queued B",
  );
  assert.equal(inputs.length, 0);
  const reopened = await f.restart(() => {
    f.config.update((c) => ({ ...c, limits: { ...c.limits, maxActiveWorkers: 1 } }));
  });
  const retried = await routerSendTicket(reopened, id, target, "First input.", task);
  assert.equal(retried.workerId, b.workerId);
  await waitFor(() => isProjectQuiet(reopened), "recovered B");
  assert.equal(inputs.length, 1);
  assert.ok(inputs[0]?.includes("<ticket "));
  assert.match(inputs[0] ?? "", /Updated while waiting/);
  assert.match(inputs[0] ?? "", /First input\.[\s\S]*Second input/);
  assert.doesNotMatch(inputs[0] ?? "", /First Worker|Private A/);
  assert.equal(
    (await reopened.questions.list()).find((i) => i.id === question.id)?.status,
    "pending",
  );
  assert.deepEqual(
    (await reopened.tickets.get(id)).workers.map((w) => w.id),
    [a.workerId, b.workerId],
  );
  assert.ok((await reopened.tickets.get(id)).workers.every((w) => w.closedAt === undefined));
});

test("follow-ups to queued Workers always use the chosen Worker's own model", async (t) => {
  const faux = fauxProvider({
    models: [
      { id: "faux-1", input: ["text", "image"] },
      { id: "plain", input: ["text"] },
    ],
  });
  const f = await openTestProject({
    faux,
    config: {
      limits: { maxActiveWorkers: 0 },
      modelSlots: {
        router: { provider: faux.provider.id, modelId: "faux-1" },
        workers: {
          Balanced: { provider: faux.provider.id, modelId: "faux-1" },
          Quick: { provider: faux.provider.id, modelId: "plain" },
        },
      },
    },
    responses: fauxResponses(() => reply("Okay.")),
  });
  t.after(() => f.close());
  const project = f.project;
  const { id } = await routerCreateTicket(project, { content: "# Check the layout\n" });
  const a = await routerSendTicket(
    project,
    id,
    { kind: "start", title: "Read the text", profile: "Quick" },
    "Read.",
  );
  assert.equal(a.ticket.workers.at(-1)?.model?.modelId, "plain");
  const b = await routerSendTicket(
    project,
    id,
    { kind: "start", profile: "Balanced", title: "Read the diagram" },
    "Read the diagram.",
  );
  assert.equal(b.ticket.workers.at(-1)?.model?.modelId, "faux-1");
  const writer = { kind: "send", workerId: a.workerId } as const;
  const writerFollowUp = await routerSendTicket(project, id, writer, "One more pass.");
  assert.equal(writerFollowUp.workerId, a.workerId);
  assert.equal(
    writerFollowUp.ticket.workers.find((worker) => worker.id === a.workerId)?.model?.modelId,
    "plain",
  );
  const reviewerFollowUp = await routerSendTicket(
    project,
    id,
    { kind: "send", workerId: b.workerId },
    "Inspect the diagram.",
  );
  assert.equal(reviewerFollowUp.workerId, b.workerId);
  assert.equal(
    reviewerFollowUp.ticket.workers.find((worker) => worker.id === b.workerId)?.model?.modelId,
    "faux-1",
  );
  f.config.update((config) => ({ ...config, limits: { ...config.limits, maxActiveWorkers: 2 } }));
  await f.project.configApplied();
  await waitFor(() => isProjectQuiet(f.project), "both Workers finished");
});

test("new Worker titles are validated, bound in receipts and preserved after replay without history option", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Done.")),
  });
  t.after(() => f.close());
  const project = f.project;
  const { tickets } = project;
  const { id } = await routerCreateTicket(project, { content: "# Identity\n" });
  const invalid = (value: Record<string, unknown>) => value as unknown as WorkerTarget;
  for (const target of [
    invalid({ kind: "start", profile: "Balanced" }),
    invalid({ kind: "start", title: "No profile" }),
    invalid({ kind: "start", title: "Custom", profile: "Custom" }),
    invalid({ kind: "start", profile: "Balanced", title: "   " }),
    invalid({ kind: "start", profile: "Balanced", title: "x".repeat(121) }),
    invalid({ kind: "start", profile: "Balanced", title: "Valid", assignment: "Audit" }),
    invalid({ kind: "start", profile: "Balanced", title: "Valid", history: "own" }),
  ]) {
    await assert.rejects(routerSendTicket(project, id, target, "Work."), {
      code: "invalid_request",
    });
  }
  assert.deepEqual((await tickets.get(id)).workers, []);
  const task = newRouterTask();
  const target = { kind: "start", profile: "Balanced", title: "  Focused audit  " } as const;
  const prompt = "Review the code. Review.";
  const sent = await routerSendTicket(project, id, target, prompt, task);
  const worker = sent.ticket.workers[0];
  assert.ok(worker);
  assert.equal(worker.title, "Focused audit");
  assert.equal("history" in worker, false);
  assert.equal((await tickets.get(id)).workers.length, 1);
  assert.equal((await tickets.get(id)).workers[0]?.title, "Focused audit");
  await waitFor(() => isProjectQuiet(f.project), "focused audit");
  const replay = await routerSendTicket(
    project,
    id,
    { kind: "start", profile: "Balanced", title: "Focused audit" },
    prompt,
    task,
  );
  assert.equal(replay.workerId, sent.workerId);
  const longestTitle = "🧪".repeat(120);
  const second = await routerSendTicket(
    project,
    id,
    { kind: "start", profile: "Balanced", title: ` ${longestTitle} ` },
    "Docs.",
  );
  assert.equal(second.ticket.workers[1]?.title, longestTitle);
  assert.equal("history" in second.ticket.workers[1], false);
  await waitFor(() => isProjectQuiet(f.project), "second worker");
  assert.equal((await tickets.get(id)).workers.length, 2);
  assert.ok((await tickets.get(id)).workers.every((w) => w.closedAt === undefined));
});
