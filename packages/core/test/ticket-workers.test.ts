import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxProvider, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { WorkerTarget } from "@eevee/protocol";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  nextRouterDispatch,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  routerUpdateTicket,
  saveReport,
  waitFor,
} from "./project-fixture.ts";

test("one Ticket can dispatch A, then B, then a fresh follow-up after restart without borrowing either context", async (t) => {
  const prompts: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Noted.");
      prompts.push(ctx.messages.map(messageText).join("\n"));
      return reply(`Report ${prompts.length}`);
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  const { id } = await routerCreateTicket(project, { title: "One job" });
  const targetA = { kind: "start", title: "Copy review" } as const;
  const initialPrompt = "Review the copy. First instructions.";
  const dispatch = nextRouterDispatch();
  const send = () => routerSendTicket(project, id, targetA, initialPrompt, dispatch);
  const [a, retry] = await Promise.all([send(), send()]);
  assert.equal(a.workerId, retry.workerId);
  assert.equal(a.dispatchNo, 1);
  await waitFor(() => isProjectQuiet(project), "A1");
  await saveReport(project, id, a.workerId, "Copy review");
  const b = await routerSendTicket(
    project,
    id,
    { kind: "start", title: "Mobile check" },
    "Check mobile",
  );
  await waitFor(() => isProjectQuiet(project), "B2");
  await saveReport(project, id, b.workerId, "Mobile check");
  assert.equal(b.dispatchNo, 2);
  assert.notEqual(a.workerId, b.workerId);
  assert.equal(prompts[1]?.match(/Check mobile/g)?.length, 1);
  assert.ok(prompts[1]?.includes(`${a.workerId}/report Copy review`));
  assert.doesNotMatch(prompts[1] ?? "", /First instructions|Review the copy/);
  const reopened = await f.restart();
  const replay = await routerSendTicket(reopened, id, targetA, initialPrompt, dispatch);
  assert.equal(replay.workerId, a.workerId);
  assert.equal(replay.dispatchNo, 1);
  assert.equal(replay.ticket.workers.at(-1)?.dispatchNo, 2);
  await assert.rejects(
    routerSendTicket(reopened, id, { kind: "send", workerId: b.workerId }, initialPrompt, dispatch),
    { code: "idempotency_mismatch" },
  );
  const beforeLateMessage = await reopened.tickets.get(id);
  const late = await routerSendTicket(
    reopened,
    id,
    { kind: "send", workerId: a.workerId },
    "One more pass.",
  );
  assert.equal(late.workerId, a.workerId);
  assert.equal(late.dispatchNo, 1);
  assert.equal(late.reported, true);
  assert.deepEqual(late.ticket, beforeLateMessage);
  assert.equal(prompts.length, 2);
  const followUp = await routerSendTicket(
    reopened,
    id,
    { kind: "start", title: "Final audit" },
    "Final check.",
  );
  await waitFor(() => isProjectQuiet(reopened), "fresh follow-up");
  assert.equal(followUp.dispatchNo, 3);
  assert.notEqual(followUp.workerId, a.workerId);
  assert.notEqual(followUp.workerId, b.workerId);
  assert.match(prompts[2] ?? "", /Final check\./);
  assert.ok(prompts[2]?.includes(`${a.workerId}/report Copy review`));
  assert.ok(prompts[2]?.includes(`${b.workerId}/report Mobile check`));
  assert.doesNotMatch(prompts[2] ?? "", /First instructions\.|Check mobile/);
  assert.deepEqual(
    (await reopened.tickets.get(id)).workers.map((w) => [w.id, w.dispatchNo]),
    [
      [a.workerId, 1],
      [b.workerId, 2],
      [followUp.workerId, 3],
    ],
  );
  const other = await routerCreateTicket(reopened, { title: "Other" });
  await assert.rejects(reopened.tickets.entries(other.id, a.workerId, {}, 10), {
    code: "ticket_not_found",
  });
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
  const { id } = await routerCreateTicket(project, { title: "Reopen" });
  const a = await routerSendTicket(
    project,
    id,
    { kind: "start", title: "Initial pass" },
    "Private A input.",
  );
  await waitFor(() => isProjectQuiet(project), "first report");
  await saveReport(project, id, a.workerId);
  const question = await project.questions.create({
    ticketId: id,
    items: [{ question: "Review A?" }],
  });
  f.config.update((c) => ({ ...c, limits: { ...c.limits, maxActiveWorkers: 0 } }));
  await project.configApplied();
  const target = { kind: "start", title: "Second Worker" } as const;
  const dispatch = nextRouterDispatch();
  const b = await routerSendTicket(project, id, target, "First input.", dispatch);
  const appended = await routerSendTicket(
    project,
    id,
    { kind: "send", workerId: b.workerId },
    "Second input.",
  );
  assert.equal(appended.dispatchNo, 2);
  await routerUpdateTicket(project, id, { body: "Updated while waiting." });
  await waitFor(
    async () =>
      (await project.tickets.events(id)).events.some(
        (event) => event.type === "run.queued" && event.workerId === b.workerId,
      ),
    "queued B",
  );
  assert.equal(inputs.length, 0);
  const reopened = await f.restart(() => {
    f.config.update((c) => ({ ...c, limits: { ...c.limits, maxActiveWorkers: 1 } }));
  });
  const retried = await routerSendTicket(reopened, id, target, "First input.", dispatch);
  assert.equal(retried.dispatchNo, 2);
  assert.equal(retried.workerId, b.workerId);
  await waitFor(() => isProjectQuiet(reopened), "recovered B");
  assert.equal(inputs.length, 1);
  assert.ok(inputs[0]?.includes(`${a.workerId}/report`));
  assert.match(inputs[0] ?? "", /Updated while waiting[\s\S]*First input[\s\S]*Second input/);
  assert.doesNotMatch(inputs[0] ?? "", /First Worker|Private A/);
  assert.equal(
    (await reopened.questions.list()).find((i) => i.id === question.id)?.status,
    "pending",
  );
  const result = await reopened.tickets.result(id, b.workerId);
  assert.equal(result.workerId, b.workerId);
  assert.equal(result.specVersion, 2);
  assert.equal((await reopened.tickets.result(id, a.workerId)).workerId, a.workerId);
  assert.equal((await reopened.tickets.get(id)).workers.length, 2);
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
      modelProfiles: {
        profiles: [
          {
            id: "Balanced",
            description: "Images",
            model: { provider: faux.provider.id, modelId: "faux-1" },
          },
          {
            id: "writer",
            description: "Text",
            model: { provider: faux.provider.id, modelId: "plain" },
          },
        ],
      },
    },
    responses: fauxResponses(() => reply("Okay.")),
  });
  t.after(() => f.close());
  const project = f.project;
  const { id } = await routerCreateTicket(project, { title: "Check the layout" });
  const a = await routerSendTicket(
    project,
    id,
    { kind: "start", title: "Read the text", profile: "writer" },
    "Read.",
  );
  assert.equal(a.ticket.workers.at(-1)?.model?.modelId, "plain");
  const b = await routerSendTicket(
    project,
    id,
    { kind: "start", title: "Read the diagram" },
    "Read the diagram.",
  );
  assert.equal(b.ticket.workers.at(-1)?.model?.modelId, "faux-1");
  const writer = { kind: "send", workerId: a.workerId } as const;
  const writerFollowUp = await routerSendTicket(project, id, writer, "One more pass.");
  assert.equal(writerFollowUp.dispatchNo, a.dispatchNo);
  assert.equal(
    writerFollowUp.ticket.workers.find((worker) => worker.id === a.workerId)?.model?.modelId,
    "plain",
  );
  await routerUpdateTicket(project, id, { profile: "writer" });
  const reviewerFollowUp = await routerSendTicket(
    project,
    id,
    { kind: "send", workerId: b.workerId },
    "Inspect the diagram.",
  );
  assert.equal(reviewerFollowUp.dispatchNo, b.dispatchNo);
  assert.equal(
    reviewerFollowUp.ticket.workers.find((worker) => worker.id === b.workerId)?.model?.modelId,
    "faux-1",
  );
  f.config.update((config) => ({ ...config, limits: { ...config.limits, maxActiveWorkers: 2 } }));
  await f.project.configApplied();
  await waitFor(() => isProjectQuiet(f.project), "both Workers finished");
});

test("new Worker titles and history are validated, bound in receipts and preserved after a late message", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Done.")),
  });
  t.after(() => f.close());
  const project = f.project;
  const { tickets } = project;
  const { id } = await routerCreateTicket(project, { title: "Identity" });
  const invalid = (value: Record<string, unknown>) => value as unknown as WorkerTarget;
  for (const target of [
    invalid({ kind: "start" }),
    invalid({ kind: "start", title: "   " }),
    invalid({ kind: "start", title: "x".repeat(121) }),
    invalid({ kind: "start", title: "Valid", assignment: "Audit" }),
    invalid({ kind: "start", title: "Valid", history: "all" }),
  ]) {
    await assert.rejects(routerSendTicket(project, id, target, "Work."), {
      code: "invalid_request",
    });
  }
  assert.deepEqual((await tickets.get(id)).workers, []);
  const dispatch = nextRouterDispatch();
  const target = { kind: "start", title: "  Focused audit  ", history: "own" } as const;
  const prompt = "Review the code. Review.";
  const sent = await routerSendTicket(project, id, target, prompt, dispatch);
  const worker = sent.ticket.workers[0];
  assert.ok(worker);
  assert.equal(worker.title, "Focused audit");
  assert.equal(worker.history, "own");
  const { events } = await tickets.events(id);
  const started = events.find(
    (event) =>
      event.type === "ticket.status" &&
      event.dispatchNo === sent.dispatchNo &&
      event.workerId === sent.workerId,
  );
  assert.ok(started?.type === "ticket.status");
  assert.equal(started.data.workerTitle, "Focused audit");
  await waitFor(() => isProjectQuiet(f.project), "focused audit");
  await saveReport(project, id, sent.workerId);
  const replay = await routerSendTicket(
    project,
    id,
    { kind: "start", title: "Focused audit", history: "own" },
    prompt,
    dispatch,
  );
  assert.equal(replay.workerId, sent.workerId);
  assert.equal(replay.dispatchNo, sent.dispatchNo);
  await assert.rejects(
    routerSendTicket(
      project,
      id,
      { kind: "start", title: "Other audit", history: "own" },
      prompt,
      dispatch,
    ),
    { code: "idempotency_mismatch" },
  );
  await assert.rejects(
    routerSendTicket(
      project,
      id,
      { kind: "start", title: "Focused audit", history: "ticket" },
      prompt,
      dispatch,
    ),
    { code: "idempotency_mismatch" },
  );
  const longestTitle = "🧪".repeat(120);
  const second = await routerSendTicket(
    project,
    id,
    { kind: "start", title: ` ${longestTitle} ` },
    "Docs.",
  );
  assert.equal(second.ticket.workers[1]?.title, longestTitle);
  assert.equal(second.ticket.workers[1]?.history, "ticket");
  await waitFor(() => isProjectQuiet(f.project), "second worker");
  const beforeLateMessage = await tickets.get(id);
  const late = await routerSendTicket(
    project,
    id,
    { kind: "send", workerId: sent.workerId },
    "Continue.",
  );
  assert.equal(late.workerId, sent.workerId);
  assert.equal(late.dispatchNo, sent.dispatchNo);
  assert.equal(late.reported, true);
  assert.deepEqual(late.ticket, beforeLateMessage);
  assert.equal((await tickets.results(id)).results.length, 2);
});
