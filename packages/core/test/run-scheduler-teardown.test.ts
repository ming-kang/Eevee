import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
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

test("durable cleanup task survives stop-tasks failure backoff and Engine restart via resume()", async (t) => {
  let failNext = true;
  let calls = 0;
  const firstFailure = Promise.withResolvers<void>();
  const taskManager = new TaskManager();
  const originalAcquire = taskManager.acquire.bind(taskManager);
  taskManager.acquire = async (conversationId, taskId, request) => {
    if ("cancel" in request) {
      calls++;
      if (failNext) {
        failNext = false;
        firstFailure.resolve();
        throw new Error("injected transient stopTasks failure");
      }
    }
    return originalAcquire(conversationId, taskId, request);
  };
  const f = await openTestProject({
    project: { taskManager },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Start svc for backoff.")) {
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
  const a = await startTicket(f.project, { title: "Backoff", prompt: "Start svc for backoff." });
  const convId = workerConversationId(a.workerId);
  await waitFor(async () => (await f.project.tickets.get(a.id)).activeTasks === 1, "task active");

  await routerCloseWorker(f.project, a.workerId, { stopTasks: true });
  await firstFailure.promise;
  await waitFor(async () => {
    const inspection = await f.project.harness.inspect(BACKGROUND_CONTEXT);
    return inspection.tasks.some(
      (item) =>
        item.record.kind === "eevee.worker-cleanup" &&
        item.record.conversationId === convId &&
        item.record.state.status === "sleeping",
    );
  }, "cleanup task committed durable sleep after failure");

  assert.equal(
    (await f.project.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT))?.stopping,
    true,
  );
  const callsBeforeRestart = calls;
  const reopened = await f.restart();
  assert.equal(
    (await reopened.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT))?.stopping,
    true,
    "restart itself does not clear cleanup marker without cleanup task",
  );
  await waitFor(async () => {
    const state = await reopened.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
    return state?.stopping === undefined && (await reopened.tickets.get(a.id)).activeTasks === 0;
  }, "resumed durable cleanup cleared stopping after restart");
  assert.ok(calls > callsBeforeRestart, "stopTasks retried after restart");
});
