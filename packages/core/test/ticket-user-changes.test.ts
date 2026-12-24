import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { parseNoticeData, SPEC_CHANGED_NOTE } from "@eevee/protocol";
import { WorkerRunDoc, WorkQueueDoc } from "../src/docs.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  type ProjectFixture,
  routerCloseWorker,
  routerCreateTicket,
  routerEditTicket,
  routerSendTicket,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

const nodeCommand = (script: string) =>
  `${JSON.stringify(process.execPath.replaceAll("\\", "/"))} -e '${script}'`;

async function routerNotices(p: ProjectFixture["project"]) {
  const { items } = await p.root.entries(
    { order: "ascending" },
    200,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return items.flatMap((entry) => parseNoticeData(entry.data) ?? []);
}

async function ticketUpdates(p: ProjectFixture["project"]) {
  return (await routerNotices(p)).flatMap((n) => (n.type === "ticket_update" ? [n.body] : []));
}

test("a Ticket with a running background task cannot be deleted until the task stops", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      return last && messageText(last).endsWith("Start service.")
        ? reply(
            [call("bash", { command: nodeCommand("setTimeout(()=>{},30000)"), background: true })],
            { stopReason: "toolUse" },
          )
        : reply("Ready.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Service", prompt: "Start service." });
  await waitFor(async () => (await workerOf(p, id, workerId)).reply !== undefined, "reply");
  const owner = { kind: "ticket" as const, ticketId: id, workerId };
  const [task] = await p.backgroundTasks.list(owner, { status: "active" });
  assert.ok(task);
  await routerCloseWorker(p, workerId);
  await assert.rejects(p.tickets.delete(id), { code: "ticket_busy" });
  await p.backgroundTasks.kill(owner, task.id);
  await p.tickets.delete(id);
  const queue = await p.harness.snapshot(WorkQueueDoc, BACKGROUND_CONTEXT);
  assert.deepEqual(queue, { ticketIds: [], taskTicketIds: [] });
});

test("the Router hears when a task outlives its Worker's reply and then ends", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      return last && messageText(last).endsWith("Run tests.")
        ? reply(
            [
              call("bash", {
                command: nodeCommand("setTimeout(()=>process.exit(3),1500)"),
                background: true,
              }),
            ],
            { stopReason: "toolUse" },
          )
        : reply("Tests are still running.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Tests", prompt: "Run tests." });
  await waitFor(async () => (await workerOf(p, id, workerId)).reply !== undefined, "reply");
  assert.equal((await p.tickets.get(id)).activeTasks, 1);
  await waitFor(async () => (await ticketUpdates(p)).length === 1, "task end notice");
  assert.match(
    (await ticketUpdates(p))[0] ?? "",
    new RegExp(`from Worker ${workerId} on ${id} ended after its reply \\(failed, exit code 3\\)`),
  );
});

test("editing a Ticket neither interrupts a running Worker nor replaces its reply; the next send carries it", async (t) => {
  const gate = Promise.withResolvers<void>();
  let held = false;
  const inputs: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Router]")) inputs.push(text);
      if (text.endsWith("Work.")) {
        held = true;
        await gate.promise;
        return reply("Real result.");
      }
      return reply(text.endsWith("Next.") ? "Follow-up." : "Noted.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Plan\n\n- [ ] Step\n" });
  const { workerId } = await routerSendTicket(p, id, { kind: "start", title: "Doer" }, "Work.");
  await waitFor(() => held, "Worker running");
  await routerEditTicket(p, id, { oldText: "- [ ]", newText: "- [x]" });
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "reply settled");
  assert.equal((await p.tickets.result(id, workerId)).text, "Real result.");
  assert.equal(inputs.length, 1);
  await routerSendTicket(p, id, { kind: "send", workerId }, "Next.");
  await waitFor(() => isProjectQuiet(p), "follow-up settled");
  assert.equal(inputs.length, 2);
  assert.ok(inputs[1]?.includes(SPEC_CHANGED_NOTE) && inputs[1].includes("- [x] Step"));
});

test("the Router is told once about each user edit, reopen and delete, but not about its own", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Noted.")) });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Plan\n" });
  await routerEditTicket(p, id, { oldText: "Plan", newText: "Router plan" });
  await p.tickets.edit(id, { oldText: "Router plan", newText: "Router plan" });
  await waitFor(() => isProjectQuiet(p), "quiet");
  assert.deepEqual(await ticketUpdates(p), []);

  const steps = [
    {
      act: () => p.tickets.edit(id, { oldText: "Router plan", newText: "User plan" }),
      says: "edited",
    },
    { act: () => p.tickets.close(id), says: "closed" },
    { act: () => p.tickets.open(id), says: "reopened" },
    { act: () => p.tickets.delete(id), says: "deleted" },
  ];
  for (const [index, { act, says }] of steps.entries()) {
    await act();
    await waitFor(async () => (await ticketUpdates(p)).length === index + 1, says);
    assert.ok((await ticketUpdates(p))[index]?.startsWith(`User ${says} Ticket ${id}.`));
  }
});

test("an edit cannot empty a Ticket", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { id } = await routerCreateTicket(f.project, { content: "# Plan" });
  await assert.rejects(routerEditTicket(f.project, id, { oldText: "# Plan", newText: " \n" }), {
    code: "invalid_request",
  });
  assert.equal((await f.project.tickets.get(id)).content, "# Plan");
});

test("a closed running Worker stays in the work queue until its run and tasks have stopped", async (t) => {
  let running = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx, options) => {
      const last = lastNonSystem(ctx);
      if (last && messageText(last).endsWith("Go."))
        return reply(
          [call("bash", { command: nodeCommand("setTimeout(()=>{},30000)"), background: true })],
          { stopReason: "toolUse" },
        );
      if (last?.role !== "toolResult") return reply("Noted.");
      running = true;
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      return reply("Late.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Stop", prompt: "Go." });
  await waitFor(() => running, "run with a task");
  await routerCloseWorker(p, workerId);
  const queue = async () => p.harness.snapshot(WorkQueueDoc, BACKGROUND_CONTEXT);
  await waitFor(async () => (await queue())?.ticketIds.length === 0, "teardown finished");
  const run = await p.harness.snapshot(
    WorkerRunDoc,
    workerConversationId(workerId),
    BACKGROUND_CONTEXT,
  );
  assert.equal(run?.stopping, undefined);
  assert.equal((await p.tickets.get(id)).activeTasks, 0);
  await p.tickets.delete(id);
});
