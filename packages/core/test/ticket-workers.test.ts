import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxProvider, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { WorkerTarget } from "@eevee/protocol";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  waitFor,
} from "./project-fixture.ts";

test("one Ticket can dispatch A, then B, then a fresh follow-up after restart without borrowing either context", async (t) => {
  const prompts: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("Ticket tk-")) return reply("Noted.");
      prompts.push(ctx.messages.map(messageText).join("\n"));
      return reply(`Report ${prompts.length}`);
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  const { id } = await project.tickets.create({ title: "One job" });
  const targetA = { kind: "start", title: "Copy review" } as const;
  const initialPrompt = "Review the copy. First instructions.";
  const options = { request: { requestId: "a-1", fingerprint: "same" } };
  const send = () => project.tickets.send(id, targetA, initialPrompt, BACKGROUND_CONTEXT, options);
  const [a, retry] = await Promise.all([send(), send()]);
  assert.equal(a.conversationId, retry.conversationId);
  assert.equal(a.run, 1);
  await waitFor(() => isProjectQuiet(project), "A1");
  const b = await project.tickets.send(
    id,
    { kind: "start", title: "Mobile check" },
    "Check mobile",
  );
  await waitFor(() => isProjectQuiet(project), "B2");
  assert.equal(b.run, 2);
  assert.notEqual(a.conversationId, b.conversationId);
  assert.equal(prompts[1]?.match(/Check mobile/g)?.length, 1);
  assert.match(prompts[1] ?? "", /R-00001 Copy review/);
  assert.doesNotMatch(prompts[1] ?? "", /First instructions|Review the copy/);
  const reopened = await f.restart();
  const replay = await reopened.tickets.send(
    id,
    targetA,
    initialPrompt,
    BACKGROUND_CONTEXT,
    options,
  );
  assert.equal(replay.conversationId, a.conversationId);
  assert.equal(replay.run, 1);
  assert.equal(replay.ticket.workers.at(-1)?.n, 2);
  await assert.rejects(
    reopened.tickets.send(
      id,
      { kind: "send", conversationId: b.conversationId },
      initialPrompt,
      BACKGROUND_CONTEXT,
      options,
    ),
    { code: "idempotency_mismatch" },
  );
  const beforeLateMessage = await reopened.tickets.get(id);
  const late = await reopened.tickets.send(
    id,
    { kind: "send", conversationId: a.conversationId },
    "One more pass.",
  );
  assert.equal(late.conversationId, a.conversationId);
  assert.equal(late.run, 1);
  assert.equal(late.reportId, "R-00001");
  assert.deepEqual(late.ticket, beforeLateMessage);
  assert.equal(prompts.length, 2);
  const followUp = await reopened.tickets.send(
    id,
    { kind: "start", title: "Final audit" },
    "Final check.",
  );
  await waitFor(() => isProjectQuiet(reopened), "fresh follow-up");
  assert.equal(followUp.run, 3);
  assert.notEqual(followUp.conversationId, a.conversationId);
  assert.notEqual(followUp.conversationId, b.conversationId);
  assert.match(prompts[2] ?? "", /Final check\./);
  assert.match(prompts[2] ?? "", /R-00001 Copy review/);
  assert.match(prompts[2] ?? "", /R-00002 Mobile check/);
  assert.doesNotMatch(prompts[2] ?? "", /First instructions\.|Check mobile/);
  assert.deepEqual(
    (await reopened.tickets.get(id)).workers.map((w) => [w.conversationId, w.n]),
    [
      [a.conversationId, 1],
      [b.conversationId, 2],
      [followUp.conversationId, 3],
    ],
  );
  const other = await reopened.tickets.create({ title: "Other" });
  await assert.rejects(reopened.tickets.entries(other.id, a.conversationId, {}, 10), {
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
  const { id } = await project.tickets.create({ title: "Reopen" });
  const a = await project.tickets.send(
    id,
    { kind: "start", title: "Initial pass" },
    "Private A input.",
  );
  await waitFor(() => isProjectQuiet(project), "first report");
  const review = await project.inbox.create({ kind: "review", ticketId: id, summary: "Review A" });
  f.config.update((c) => ({ ...c, limits: { ...c.limits, maxActiveWorkers: 0 } }));
  await project.configApplied();
  const target = { kind: "start", title: "Second Worker" } as const;
  const opts = { request: { requestId: "queued", fingerprint: "input" } };
  const b = await project.tickets.send(id, target, "First input.", BACKGROUND_CONTEXT, opts);
  const appended = await project.tickets.send(
    id,
    { kind: "send", conversationId: b.conversationId },
    "Second input.",
  );
  assert.equal(appended.run, 2);
  await project.tickets.update(id, { body: "Updated while waiting." });
  await waitFor(
    async () =>
      (await project.tickets.events(id)).events.some(
        (event) => event.type === "run.queued" && event.conversationId === b.conversationId,
      ),
    "queued B",
  );
  assert.equal(inputs.length, 0);
  const reopened = await f.restart(() => {
    f.config.update((c) => ({ ...c, limits: { ...c.limits, maxActiveWorkers: 1 } }));
  });
  const retried = await reopened.tickets.send(id, target, "First input.", BACKGROUND_CONTEXT, opts);
  assert.equal(retried.run, 2);
  assert.equal(retried.conversationId, b.conversationId);
  await waitFor(() => isProjectQuiet(reopened), "recovered B");
  assert.equal(inputs.length, 1);
  assert.match(inputs[0] ?? "", /R-00001/);
  assert.match(inputs[0] ?? "", /Updated while waiting[\s\S]*First input[\s\S]*Second input/);
  assert.doesNotMatch(inputs[0] ?? "", /First Worker|Private A/);
  assert.equal((await reopened.inbox.list()).find((i) => i.id === review.id)?.status, "pending");
  const result = await reopened.tickets.result(id, 2);
  assert.equal(result.conversationId, b.conversationId);
  assert.equal(result.specVersion, 2);
  assert.equal((await reopened.tickets.result(id, 1)).conversationId, a.conversationId);
  assert.equal((await reopened.tickets.get(id)).workers.length, 2);
});

test("follow-ups to queued Workers always use the chosen Worker's own model and image support", async (t) => {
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
  const { tickets } = f.project;
  const { id } = await tickets.create({ title: "Check the layout" });
  const a = await tickets.send(
    id,
    { kind: "start", title: "Read the text", profile: "writer" },
    "Read.",
  );
  assert.equal(a.ticket.workers.at(-1)?.model?.modelId, "plain");
  const image = { type: "image", mimeType: "image/png", data: "QQ==" } as const;
  const b = await tickets.send(id, { kind: "start", title: "Read the diagram" }, [image]);
  assert.equal(b.ticket.workers.at(-1)?.model?.modelId, "faux-1");
  const writer = { kind: "send", conversationId: a.conversationId } as const;
  await assert.rejects(tickets.send(id, writer, [image]), { code: "invalid_message" });
  assert.equal((await tickets.get(id)).workers.at(-1)?.n, 2);
  const writerFollowUp = await tickets.send(id, writer, "One more pass.");
  assert.equal(writerFollowUp.run, a.run);
  assert.equal(
    writerFollowUp.ticket.workers.find((worker) => worker.conversationId === a.conversationId)
      ?.model?.modelId,
    "plain",
  );
  await tickets.update(id, { profile: "writer" });
  const reviewerFollowUp = await tickets.send(
    id,
    { kind: "send", conversationId: b.conversationId },
    [image],
  );
  assert.equal(reviewerFollowUp.run, b.run);
  assert.equal(
    reviewerFollowUp.ticket.workers.find((worker) => worker.conversationId === b.conversationId)
      ?.model?.modelId,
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
  const { tickets } = f.project;
  const { id } = await tickets.create({ title: "Identity" });
  const invalid = (value: Record<string, unknown>) => value as unknown as WorkerTarget;
  for (const target of [
    invalid({ kind: "start" }),
    invalid({ kind: "start", title: "   " }),
    invalid({ kind: "start", title: "x".repeat(121) }),
    invalid({ kind: "start", title: "Valid", assignment: "Audit" }),
    invalid({ kind: "start", title: "Valid", history: "all" }),
  ]) {
    await assert.rejects(tickets.send(id, target, "Work."), { code: "invalid_message" });
  }
  assert.deepEqual((await tickets.get(id)).workers, []);
  const request = { request: { requestId: "identity-1", fingerprint: "same" } };
  const target = { kind: "start", title: "  Focused audit  ", history: "own" } as const;
  const prompt = "Review the code. Review.";
  const sent = await tickets.send(id, target, prompt, BACKGROUND_CONTEXT, request);
  const worker = sent.ticket.workers[0];
  assert.ok(worker);
  assert.equal(worker.title, "Focused audit");
  assert.equal(worker.history, "own");
  const { events } = await tickets.events(id);
  const dispatch = events.find(
    (event) =>
      event.type === "ticket.status" &&
      event.run === sent.run &&
      event.conversationId === sent.conversationId,
  );
  assert.ok(dispatch?.type === "ticket.status");
  assert.equal(dispatch.data.workerTitle, "Focused audit");
  await waitFor(() => isProjectQuiet(f.project), "focused audit");
  const replay = await tickets.send(
    id,
    { kind: "start", title: "Focused audit", history: "own" },
    prompt,
    BACKGROUND_CONTEXT,
    request,
  );
  assert.equal(replay.conversationId, sent.conversationId);
  assert.equal(replay.run, sent.run);
  await assert.rejects(
    tickets.send(
      id,
      { kind: "start", title: "Other audit", history: "own" },
      prompt,
      BACKGROUND_CONTEXT,
      request,
    ),
    { code: "idempotency_mismatch" },
  );
  await assert.rejects(
    tickets.send(
      id,
      { kind: "start", title: "Focused audit", history: "ticket" },
      prompt,
      BACKGROUND_CONTEXT,
      request,
    ),
    { code: "idempotency_mismatch" },
  );
  const longestTitle = "🧪".repeat(120);
  const second = await tickets.send(id, { kind: "start", title: ` ${longestTitle} ` }, "Docs.");
  assert.equal(second.ticket.workers[1]?.title, longestTitle);
  assert.equal(second.ticket.workers[1]?.history, "ticket");
  await waitFor(() => isProjectQuiet(f.project), "second worker");
  const beforeLateMessage = await tickets.get(id);
  const late = await tickets.send(
    id,
    { kind: "send", conversationId: sent.conversationId },
    "Continue.",
  );
  assert.equal(late.conversationId, sent.conversationId);
  assert.equal(late.run, sent.run);
  assert.equal(late.reportId, "R-00001");
  assert.deepEqual(late.ticket, beforeLateMessage);
  assert.equal((await tickets.results(id)).results.length, 2);
});
