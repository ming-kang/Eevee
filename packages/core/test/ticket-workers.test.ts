import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import type { WorkerTarget } from "@eevee/protocol";
import { openProject } from "../src/index.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  waitFor,
} from "./project-fixture.ts";

test("one Ticket can dispatch A, then B, then resume A after restart without borrowing B's context", async (t) => {
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();
  const prompts: string[] = [];
  const f = await openTestProject({
    storage,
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
  const newA = { kind: "new", title: "Copy review", assignment: "Review the copy" } as const;
  const options = { request: { requestId: "a-1", fingerprint: "same" } };
  const send = () =>
    project.tickets.send(id, newA, "First instructions.", BACKGROUND_CONTEXT, options);
  const [a, retry] = await Promise.all([send(), send()]);
  assert.equal(a.conversationId, retry.conversationId);
  assert.equal(a.run, 1);
  await waitFor(() => isProjectQuiet(project), "A1");
  const b = await project.tickets.send(
    id,
    { kind: "new", title: "Mobile check", assignment: "Check mobile" },
    "Check mobile",
  );
  await waitFor(() => isProjectQuiet(project), "B2");
  assert.equal(b.run, 2);
  assert.notEqual(a.conversationId, b.conversationId);
  assert.match(prompts[0] ?? "", /Review the copy/);
  assert.equal(prompts[1]?.match(/Check mobile/g)?.length, 1);
  assert.doesNotMatch(prompts[1] ?? "", /First instructions|Report 1|Review the copy/);
  await project.close();
  const reopened = await openProject(storage, {
    projectId: "reopened",
    config: f.config,
    models: () => f.models,
  });
  t.after(() => reopened.close());
  const replay = await reopened.tickets.send(
    id,
    newA,
    "First instructions.",
    BACKGROUND_CONTEXT,
    options,
  );
  assert.equal(replay.conversationId, a.conversationId);
  assert.equal(replay.run, 1);
  assert.equal(replay.ticket.run?.n, 2);
  await assert.rejects(
    reopened.tickets.send(
      id,
      { kind: "continue", conversationId: b.conversationId },
      "First instructions.",
      BACKGROUND_CONTEXT,
      options,
    ),
    { code: "idempotency_mismatch" },
  );
  const again = await reopened.tickets.send(
    id,
    { kind: "continue", conversationId: a.conversationId },
    "One more pass.",
  );
  await waitFor(() => isProjectQuiet(reopened), "A3");
  assert.equal(again.run, 3);
  assert.equal(again.conversationId, a.conversationId);
  assert.match(prompts[2] ?? "", /First instructions/);
  assert.doesNotMatch(prompts[2] ?? "", /Report 2|Check mobile/);
  assert.deepEqual(
    (await reopened.tickets.get(id)).workers.map((w) => [w.conversationId, w.n]),
    [
      [a.conversationId, 3],
      [b.conversationId, 2],
    ],
  );
  assert.deepEqual(
    (await reopened.tickets.results(id)).results.map((r) => [r.conversationId, r.run]),
    [
      [a.conversationId, 3],
      [b.conversationId, 2],
      [a.conversationId, 1],
    ],
  );
  const other = await reopened.tickets.create({ title: "Other" });
  await assert.rejects(reopened.tickets.entries(other.id, a.conversationId, {}, 10), {
    code: "ticket_not_found",
  });
  await assert.rejects(
    reopened.tickets.send(
      other.id,
      { kind: "continue", conversationId: a.conversationId },
      "Wrong Ticket.",
    ),
    { code: "ticket_not_found" },
  );
  assert.deepEqual((await reopened.tickets.get(other.id)).workers, []);
});

test("a Worker can resume alongside a peer without sharing progress or accepting a stale stop", async (t) => {
  const gate = Promise.withResolvers<void>();
  let held = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Write."))
        return reply([fauxToolCall("ticket", { action: "update", progress: "Only A" })], {
          stopReason: "toolUse",
        });
      if (text.endsWith("Wait.")) {
        held = true;
        await gate.promise;
      }
      return reply("Done.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const { tickets } = f.project;
  const { id } = await tickets.create({ title: "Concurrent" });
  const a = await tickets.send(
    id,
    { kind: "new", title: "Writer", assignment: "Writer" },
    "Write.",
  );
  await waitFor(() => isProjectQuiet(f.project), "writer");
  const b = await tickets.send(
    id,
    { kind: "new", title: "Reviewer", assignment: "Reviewer" },
    "Wait.",
  );
  await waitFor(() => held, "reviewer");
  assert.equal(b.ticket.workers[0]?.progress, "Only A");
  assert.equal(b.ticket.workers[1]?.progress, undefined);
  const again = await tickets.send(
    id,
    { kind: "continue", conversationId: a.conversationId },
    "Finish.",
  );
  assert.equal(again.ticket.workers[0]?.progress, undefined);
  await assert.rejects(
    tickets.update(id, { status: "stopped", conversationId: a.conversationId, run: a.run }),
    { code: "ticket_busy" },
  );
  await waitFor(
    async () => (await tickets.results(id)).results.some((r) => r.run === again.run),
    "writer resumed",
  );
  assert.equal((await tickets.get(id)).status, "running");
  await tickets.update(id, { status: "stopped", conversationId: b.conversationId, run: b.run });
  gate.resolve();
  await waitFor(() => isProjectQuiet(f.project), "reviewer stopped");
  assert.equal((await tickets.result(id, 2)).outcome, "stopped");
  assert.equal((await tickets.get(id)).status, "review");
  assert.equal((await tickets.get(id)).workers.length, 2);
});

test("a queued second Worker keeps its assignment, messages, run and receipt across restart", async (t) => {
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();
  const inputs: string[] = [];
  const f = await openTestProject({
    storage,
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
    { kind: "new", title: "Initial pass", assignment: "First Worker" },
    "Private A input.",
  );
  await waitFor(() => isProjectQuiet(project), "first report");
  const review = await project.inbox.create({ kind: "review", ticketId: id, summary: "Review A" });
  f.config.update((c) => ({ ...c, limits: { ...c.limits, maxActiveWorkers: 0 } }));
  await project.configApplied();
  const target = { kind: "new", title: "Second Worker", assignment: "Second Worker" } as const;
  const opts = { request: { requestId: "queued", fingerprint: "input" } };
  const b = await project.tickets.send(id, target, "First input.", BACKGROUND_CONTEXT, opts);
  const appended = await project.tickets.send(
    id,
    { kind: "continue", conversationId: b.conversationId },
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
  await project.close();
  f.config.update((c) => ({ ...c, limits: { ...c.limits, maxActiveWorkers: 1 } }));
  const reopened = await openProject(storage, {
    projectId: "test-project",
    config: f.config,
    models: () => f.models,
  });
  t.after(() => reopened.close());
  const retried = await reopened.tickets.send(id, target, "First input.", BACKGROUND_CONTEXT, opts);
  assert.equal(retried.run, 2);
  assert.equal(retried.conversationId, b.conversationId);
  await waitFor(() => isProjectQuiet(reopened), "recovered B");
  assert.equal(inputs.length, 1);
  assert.match(
    inputs[0] ?? "",
    /Second Worker[\s\S]*Updated while waiting[\s\S]*First input[\s\S]*Second input/,
  );
  assert.doesNotMatch(inputs[0] ?? "", /First Worker|Private A/);
  assert.equal((await reopened.inbox.list()).find((i) => i.id === review.id)?.status, "pending");
  const result = await reopened.tickets.result(id, 2);
  assert.equal(result.conversationId, b.conversationId);
  assert.equal(result.specVersion, 2);
  assert.equal((await reopened.tickets.result(id, 1)).conversationId, a.conversationId);
  assert.equal((await reopened.tickets.get(id)).workers.length, 2);
});

test("resuming always uses the chosen Worker's own model and image support", async (t) => {
  const faux = fauxProvider({
    models: [
      { id: "faux-1", input: ["text", "image"] },
      { id: "plain", input: ["text"] },
    ],
  });
  const f = await openTestProject({
    faux,
    config: {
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
    { kind: "new", title: "Read the text", assignment: "Read the text", profile: "writer" },
    "Read.",
  );
  await waitFor(() => isProjectQuiet(f.project), "writer ready");
  const image = { type: "image", mimeType: "image/png", data: "QQ==" } as const;
  const b = await tickets.send(
    id,
    { kind: "new", title: "Read the diagram", assignment: "Read the diagram" },
    [image],
  );
  await waitFor(() => isProjectQuiet(f.project), "reviewer ready");
  assert.equal(b.ticket.run?.model?.modelId, "faux-1");
  const writer = { kind: "continue", conversationId: a.conversationId } as const;
  await assert.rejects(tickets.send(id, writer, [image]), { code: "invalid_message" });
  assert.equal((await tickets.get(id)).run?.n, 2);
  const a3 = await tickets.send(id, writer, "One more pass.");
  assert.equal(a3.ticket.run?.model?.modelId, "plain");
  await waitFor(() => isProjectQuiet(f.project), "writer resumed");
  await tickets.update(id, { profile: "writer" });
  const b4 = await tickets.send(id, { kind: "continue", conversationId: b.conversationId }, [
    image,
  ]);
  assert.equal(b4.ticket.run?.model?.modelId, "faux-1");
  await waitFor(() => isProjectQuiet(f.project), "reviewer resumed");
});

test("new Worker titles and history are validated, bound in receipts and preserved across resume", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Done.")),
  });
  t.after(() => f.close());
  const { tickets } = f.project;
  const { id } = await tickets.create({ title: "Identity" });
  const invalid = (value: Record<string, unknown>) => value as unknown as WorkerTarget;
  for (const target of [
    invalid({ kind: "new", assignment: "Audit" }),
    invalid({ kind: "new", title: "   ", assignment: "Audit" }),
    invalid({ kind: "new", title: "x".repeat(121), assignment: "Audit" }),
    invalid({ kind: "new", title: "Valid" }),
    invalid({ kind: "new", title: "Valid", assignment: "Audit", history: "all" }),
  ]) {
    await assert.rejects(tickets.send(id, target, "Work."), { code: "invalid_message" });
  }
  assert.deepEqual((await tickets.get(id)).workers, []);
  const request = { request: { requestId: "identity-1", fingerprint: "same" } };
  const target = {
    kind: "new",
    title: "  Focused audit  ",
    assignment: "  Review the code  ",
    history: "own",
  } as const;
  const sent = await tickets.send(id, target, "Review.", BACKGROUND_CONTEXT, request);
  const worker = sent.ticket.workers[0];
  assert.ok(worker);
  assert.equal(worker.title, "Focused audit");
  assert.equal(worker.assignment, "Review the code");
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
    { kind: "new", title: "Focused audit", assignment: "Review the code", history: "own" },
    "Review.",
    BACKGROUND_CONTEXT,
    request,
  );
  assert.equal(replay.conversationId, sent.conversationId);
  assert.equal(replay.run, sent.run);
  await assert.rejects(
    tickets.send(
      id,
      { kind: "new", title: "Other audit", assignment: "Review the code", history: "own" },
      "Review.",
      BACKGROUND_CONTEXT,
      request,
    ),
    { code: "idempotency_mismatch" },
  );
  await assert.rejects(
    tickets.send(
      id,
      { kind: "new", title: "Focused audit", assignment: "Review the code", history: "ticket" },
      "Review.",
      BACKGROUND_CONTEXT,
      request,
    ),
    { code: "idempotency_mismatch" },
  );
  const longestTitle = "🧪".repeat(120);
  const second = await tickets.send(
    id,
    { kind: "new", title: ` ${longestTitle} `, assignment: "Check docs" },
    "Docs.",
  );
  assert.equal(second.ticket.workers[1]?.title, longestTitle);
  assert.equal(second.ticket.workers[1]?.history, "ticket");
  await waitFor(() => isProjectQuiet(f.project), "second worker");
  const resumed = await tickets.send(
    id,
    { kind: "continue", conversationId: sent.conversationId },
    "Continue.",
  );
  assert.equal(resumed.ticket.workers[0]?.title, "Focused audit");
  assert.equal(resumed.ticket.workers[0]?.history, "own");
  await waitFor(() => isProjectQuiet(f.project), "resumed worker");
});

test("starting a new run clears that Worker's previous personal progress", async (t) => {
  const gate = Promise.withResolvers<void>();
  let held = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("First."))
        return reply([fauxToolCall("ticket", { action: "update", progress: "First pass." })], {
          stopReason: "toolUse",
        });
      if (last?.role === "toolResult" && last.toolName === "ticket") return reply("Delivered.");
      if (text.endsWith("Second.")) {
        held = true;
        await gate.promise;
        return reply("Resumed.");
      }
      return reply("Acknowledged.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const { id } = await p.tickets.create({ title: "Progress reset" });
  const first = await p.tickets.send(
    id,
    { kind: "new", title: "Worker A", assignment: "First." },
    "First.",
  );
  await waitFor(() => isProjectQuiet(p), "first pass");
  assert.equal((await p.tickets.get(id)).workers[0]?.progress, "First pass.");
  assert.equal(
    (await p.snapshot()).tickets.find((ticket) => ticket.id === id)?.workerProgress,
    undefined,
  );
  const resumed = await p.tickets.send(
    id,
    { kind: "continue", conversationId: first.conversationId },
    "Second.",
  );
  assert.equal(resumed.ticket.workers[0]?.progress, undefined);
  await waitFor(() => held, "resumed worker held");
  const active = (await p.snapshot()).tickets.find((ticket) => ticket.id === id);
  assert.deepEqual(active?.workerProgress, [
    { conversationId: first.conversationId, run: resumed.run, title: "Worker A" },
  ]);
  const { events } = await p.tickets.events(id);
  const reset = events.find(
    (event) =>
      event.type === "progress.set" &&
      event.run === resumed.run &&
      event.conversationId === first.conversationId,
  );
  assert.ok(reset?.type === "progress.set");
  assert.equal(reset.data.text, "");
  const dispatch = events.find(
    (event) =>
      event.type === "ticket.status" &&
      event.run === resumed.run &&
      event.conversationId === first.conversationId,
  );
  assert.ok(dispatch?.type === "ticket.status");
  assert.equal(dispatch.data.workerTitle, "Worker A");
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "second pass");
});
