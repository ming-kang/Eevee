import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { TaskManager } from "@eevee/agent";
import { WorkerRunDoc } from "../src/docs.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCloseWorker,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("force-closed running Worker with background tasks clears stopping and run without task notices", async (t) => {
  const hold = Promise.withResolvers<void>();
  let modelEntered = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Start service.")) {
        return reply(
          [
            fauxToolCall("bash", {
              command: `${JSON.stringify(process.execPath)} -e 'setInterval(()=>{},1000)'`,
              background: true,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult" && text.includes("Started background task")) {
        modelEntered = true;
        await hold.promise;
      }
      return reply("Should not finish after close.");
    }, 20),
  });
  t.after(async () => {
    hold.resolve();
    await f.close();
  });
  const p = f.project;
  const a = await startTicket(p, { title: "Stopper", prompt: "Start service." });
  await waitFor(() => modelEntered, "worker model entered");
  await routerCloseWorker(p, a.workerId, { stopTasks: true });
  hold.resolve();

  const convId = workerConversationId(a.workerId);
  await waitFor(async () => {
    const state = await p.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
    const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
    return state?.stopping === undefined && live?.run === undefined;
  }, "stopping cleared and LiveDoc run ended");

  const closedTicket = await p.tickets.get(a.id);
  const worker = closedTicket.workers.find((w) => w.id === a.workerId);
  assert.ok(worker?.closedAt !== undefined);
  assert.equal(closedTicket.activeTasks, 0);
  assert.ok(!worker.reply, "no fabricated reply after force close");
  const reason = (await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT))?.runFailure
    ?.reason;
  assert.ok(reason === undefined || reason === "aborted");
  assert.ok(await isProjectQuiet(p));
});

test("durable cleanup lives on Root and finishes after Engine restart without a second close", async (t) => {
  const taskManager = new TaskManager();
  const f = await openTestProject({
    project: { taskManager },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Start svc for restart.")) {
        return reply(
          [
            fauxToolCall("bash", {
              command: `${JSON.stringify(process.execPath)} -e 'setInterval(()=>{},1000)'`,
              background: true,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult") return reply("Svc running.");
      return reply("Ok.");
    }, 20),
  });
  t.after(async () => {
    await f.close();
    await taskManager.close(0);
  });
  const a = await startTicket(f.project, { title: "Restart", prompt: "Start svc for restart." });
  const convId = workerConversationId(a.workerId);
  await waitFor(async () => (await f.project.tickets.get(a.id)).activeTasks === 1, "task active");

  await routerCloseWorker(f.project, a.workerId, { stopTasks: true });
  const before = await f.project.harness.inspect(BACKGROUND_CONTEXT);
  const cleanups = before.tasks.filter((item) => item.record.kind === "eevee.worker-cleanup");
  assert.equal(cleanups.length, 1);
  assert.equal(cleanups[0]?.record.conversationId, ROOT_CONVERSATION_ID);

  const reopened = await f.restart();
  await waitFor(async () => {
    const state = await reopened.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
    return state?.stopping === undefined && (await reopened.tickets.get(a.id)).activeTasks === 0;
  }, "resumed durable cleanup cleared stopping after restart");
  await waitFor(() => taskManager.activeCount() === 0, "background task processes stopped");
  const settledCleanup = cleanups[0]
    ? await reopened.harness.getTask(cleanups[0].record.id, BACKGROUND_CONTEXT)
    : undefined;
  assert.equal(settledCleanup?.state.status, "terminal");
  assert.equal(
    (await reopened.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT))?.run,
    undefined,
  );
});
