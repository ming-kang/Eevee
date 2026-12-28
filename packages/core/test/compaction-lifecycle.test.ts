import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { type ConversationId, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  userCloseTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";
import { rootWorkerReplies } from "./task-fixture.ts";

const timeout = 10_000;

function gate(label: string) {
  const release = Promise.withResolvers<void>();
  let started = false;
  return {
    async hold(signal?: AbortSignal) {
      started = true;
      if (signal?.aborted) return;
      const abort = () => release.resolve();
      signal?.addEventListener("abort", abort, { once: true });
      await release.promise;
      signal?.removeEventListener("abort", abort);
    },
    ready: () => waitFor(() => started, label, 3000),
    release: release.resolve,
  };
}

async function scenario(t: TestContext) {
  const summary = gate("summary request");
  const foreground = gate("foreground request");
  const requests: string[][] = [];
  const fixture = await openTestProject({
    project: {
      settings: {
        compaction: { reserveTokens: 16_000, backgroundTokens: 88_000, keepRecentTokens: 1 },
        retry: { enabled: false },
      },
    },
    responses: fauxResponses(async (ctx, options) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("<compaction-request>")) {
        await summary.hold(options?.signal);
        return reply("Earlier work summarized.");
      }
      requests.push(ctx.messages.filter((m) => m.role === "user").map(messageText));
      if (text.endsWith("Fail this turn.")) {
        await foreground.hold(options?.signal);
        return reply("", { stopReason: "error", errorMessage: "injected failure" });
      }
      return reply("Done.");
    }),
  });
  t.after(async () => {
    foreground.release();
    summary.release();
    await fixture.close();
  });
  const { project } = fixture;
  async function queuedInputs(id: ConversationId) {
    const inbox = await project.harness.snapshot(InboxDoc, id, context);
    return inbox?.items.filter((item) => item.mode !== "write") ?? [];
  }
  async function inFlight(id: ConversationId) {
    await summary.ready();
    const live = await project.harness.snapshot(LiveDoc, id, context);
    const task = live?.compactions?.[0];
    assert.ok(task);
    return async () => {
      summary.release();
      await project.harness.waitForTask(task.taskId, context);
    };
  }
  return { project, foreground, summary, requests, queuedInputs, inFlight };
}

async function busyWorker(t: TestContext, outcome: "failure" | "success" = "failure") {
  const run = await scenario(t);
  const { project, foreground } = run;
  const { id, workerId } = await startTicket(project, {
    title: "Background summary",
    prompt: "s".repeat(50_000),
  });
  await waitFor(() => isProjectQuiet(project), "initial report");
  const send = (text: string) => routerSendTicket(project, id, { kind: "send", workerId }, text);
  const prompt = outcome === "failure" ? "Fail this turn." : "Finish this turn.";
  await send(`${"x".repeat(45_000)} ${prompt}`);
  if (outcome === "failure") await foreground.ready();
  const worker = await project.harness.conversation(workerConversationId(workerId), context);
  assert.ok(worker);
  return {
    ...run,
    id,
    worker,
    send,
    finishSummary: await run.inFlight(worker.id),
    async fail() {
      foreground.release();
      await worker.waitForIdle(context);
      await waitFor(
        async () => !!(await workerOf(project, id, workerId)).failure,
        "failure report",
      );
      await project.settled();
      await project.root.waitForIdle(context);
    },
  };
}

test("a late summary leaves failed Worker guidance queued until an explicit send", {
  timeout,
}, async (t) => {
  const run = await busyWorker(t);
  const { project, requests, worker } = run;
  await run.send("Retained guidance.");
  await run.fail();
  const pending = await run.queuedInputs(worker.id);
  assert.equal(pending.length, 1);
  const before = requests.length;
  const reports = await rootWorkerReplies(project);

  await run.finishSummary();
  await worker.waitForIdle(context);
  await project.settled();
  await project.root.waitForIdle(context);
  assert.equal(requests.length, before);
  assert.deepEqual(await rootWorkerReplies(project), reports);
  assert.deepEqual(await run.queuedInputs(worker.id), pending);
  assert.equal(
    (await project.harness.snapshot(LiveDoc, worker.id, context))?.runFailure?.reason,
    "model_error",
  );

  await run.send("Resume explicitly.");
  await waitFor(() => isProjectQuiet(project), "explicit resume and report");
  const resumed = requests[before] ?? [];
  assert.equal(resumed.filter((text) => text.endsWith("Retained guidance.")).length, 1);
  assert.ok(resumed.some((text) => text.endsWith("Resume explicitly.")));
  assert.equal((await rootWorkerReplies(project)).length, reports.length + 1);
});

test("a summary ready before Worker failure does not block Ticket closure", {
  timeout,
}, async (t) => {
  const run = await busyWorker(t);
  await run.finishSummary();
  await run.fail();
  const closed = await userCloseTicket(run.project, run.id);
  assert.notEqual(closed.closedAt, undefined);
});

test("a late summary cannot write to a Worker after its Ticket closes", { timeout }, async (t) => {
  const { project, id, worker, finishSummary } = await busyWorker(t, "success");
  await waitFor(() => isProjectQuiet(project), "Worker report while summarizing");
  assert.equal((await rootWorkerReplies(project)).length, 2);
  const closed = await userCloseTicket(project, id);
  assert.notEqual(closed.closedAt, undefined);
  const entries = await conversationEntries(worker);

  await finishSummary();
  await worker.waitForIdle(context);
  assert.deepEqual(await conversationEntries(worker), entries);
});

async function busyRouter(t: TestContext, mode: "manual" | "background") {
  const run = await scenario(t);
  const { router, root, harness } = run.project;
  await router.send("s".repeat(mode === "manual" ? 8_000 : 50_000));
  await root.waitForIdle(context);
  const padding = mode === "manual" ? "" : "x".repeat(45_000);
  await router.send(`${padding}Fail this turn.`);
  await run.foreground.ready();
  await router.send("Pending follow-up.", { mode: "followUp" });
  const failure = async () => (await harness.snapshot(LiveDoc, root.id, context))?.runFailure;
  return { ...run, router, root, failure };
}

for (const timing of ["before", "after"] as const) {
  test(`manual Compact started ${timing} Router failure does not deliver a pending follow-up`, {
    timeout,
  }, async (t) => {
    const { router, root, foreground, summary, requests, queuedInputs, failure } = await busyRouter(
      t,
      "manual",
    );
    const finish = timing === "before" ? await router.startCompaction() : undefined;
    if (finish) await summary.ready();
    foreground.release();
    await waitFor(async () => !!(await failure()), "Router failure");
    const pending = await queuedInputs(root.id);
    assert.equal(pending.length, 1);
    const before = requests.length;

    summary.release();
    await (finish ? finish() : router.compact());
    await root.waitForIdle(context);
    assert.equal(requests.length, before);
    assert.deepEqual(await queuedInputs(root.id), pending);
    assert.equal((await failure())?.reason, "model_error");
  });
}

test("a manual summary ready before Router failure is not reported as applied and retry delivers the follow-up", {
  timeout,
}, async (t) => {
  const { router, root, requests, foreground, inFlight, queuedInputs, failure } = await busyRouter(
    t,
    "manual",
  );
  const pending = await queuedInputs(root.id);
  assert.equal(pending.length, 1);
  const before = requests.length;
  const receipt = router.compact();
  const finishSummary = await inFlight(root.id);
  await finishSummary();
  foreground.release();
  await root.waitForIdle(context);
  assert.equal((await receipt).compacted, false);
  assert.equal((await failure())?.reason, "model_error");
  assert.equal(requests.length, before);
  assert.deepEqual(await queuedInputs(root.id), pending);

  await router.retry();
  await root.waitForIdle(context);
  assert.equal(requests.length, before + 1);
  const retried = requests[before] ?? [];
  assert.deepEqual(retried.slice(-2), ["Fail this turn.", "Pending follow-up."]);
  assert.ok(!retried.some((text) => text.includes("Earlier work summarized.")));
  assert.deepEqual(await queuedInputs(root.id), []);
  assert.equal(await failure(), undefined);
});

for (const answer of [false, true]) {
  test(`Stop restores a follow-up and a late summary does not resume the Router ${answer ? "with" : "without"} a queued answer`, {
    timeout,
  }, async (t) => {
    const { router, root, project, requests, inFlight, queuedInputs, failure } = await busyRouter(
      t,
      "background",
    );
    const finishSummary = await inFlight(root.id);
    if (answer) {
      const question = await project.questions.create({ items: [{ question: "Proceed?" }] });
      await project.questions.answer(question.id, { answers: ["Review only."] });
    }
    const kept = (await queuedInputs(root.id)).filter((item) => item.onAbort === "keep");
    assert.equal(kept.length, answer ? 1 : 0);
    const before = requests.length;
    const { restored } = await router.restoreInputs();
    assert.deepEqual(
      restored.map((input) => input.text),
      ["Pending follow-up."],
    );
    await waitFor(async () => (await failure())?.reason === "aborted", "Router stopped");
    await root.waitForIdle(context);
    await assert.rejects(router.retry(), { code: "nothing_to_retry" });

    await finishSummary();
    await root.waitForIdle(context);
    assert.equal(requests.length, before);
    assert.equal((await failure())?.reason, "aborted");
    assert.deepEqual(await queuedInputs(root.id), kept);
  });
}
