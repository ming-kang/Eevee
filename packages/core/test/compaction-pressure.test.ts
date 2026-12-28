import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { AgentScheduleDoc } from "../src/docs.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

const seed = "s".repeat(220_000);
const large = `Follow up: ${"p".repeat(105_000)}`;
const timeout = 10_000;

async function heldSummary(t: TestContext) {
  const release = Promise.withResolvers<void>();
  const foreground = Promise.withResolvers<void>();
  const requests: string[][] = [];
  let summaries = 0;
  const fixture = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    project: {
      settings: {
        compaction: { reserveTokens: 56_000, backgroundTokens: 22_000, keepRecentTokens: 1 },
      },
    },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      if (last && messageText(last).startsWith("Stop working on the current task.")) {
        if (++summaries === 1) await release.promise;
        return reply("Earlier work summarized.");
      }
      requests.push(ctx.messages.filter((m) => m.role === "user").map(messageText));
      if (last && messageText(last) === "Hold this turn.") await foreground.promise;
      return reply("Done.");
    }),
  });
  t.after(async () => {
    release.resolve();
    foreground.resolve();
    await fixture.close();
  });
  return {
    project: fixture.project,
    release: release.resolve,
    finishTurn: foreground.resolve,
    requests,
    summaries: () => summaries,
  };
}

async function idleRouter(t: TestContext) {
  const run = await heldSummary(t);
  const { router, root, harness } = run.project;
  await router.send(seed);
  await root.waitForIdle(context);
  await router.send("Launch summary.");
  await root.waitForIdle(context);
  await waitFor(() => run.summaries() === 1, "background summary");
  return { ...run, router, root, harness };
}

test("an idle Router waits for its existing summary only if the new input crosses the high watermark", {
  timeout,
}, async (t) => {
  const { router, root, harness, release, summaries, requests } = await idleRouter(t);
  const [active] = (await harness.snapshot(LiveDoc, root.id, context))?.compactions ?? [];
  assert.ok(active && !active.blocking);
  const waits = t.mock.method(harness, "waitForTask");
  await router.send("Small addition.");
  await root.waitForIdle(context);
  assert.equal(waits.mock.callCount(), 0);
  const send = router.send(large);
  await waitFor(() => waits.mock.callCount() > 0 || summaries() > 1, "high-watermark decision");
  assert.equal(waits.mock.calls[0]?.arguments[0], active.taskId);
  assert.equal(requests.length, 3);
  release();
  await send;
  await root.waitForIdle(context);
  assert.equal(summaries(), 1);
  const resumed = requests.at(-1) ?? [];
  assert.ok(resumed.some((text) => text.includes("Earlier work summarized.")));
  assert.equal(resumed.filter((text) => text === large).length, 1);
});

test("a running Router accepts even a large steer while the summary is pending", {
  timeout,
}, async (t) => {
  const { router, root, harness, requests, release, finishTurn } = await idleRouter(t);
  await router.send("Hold this turn.");
  await waitFor(() => requests.at(-1)?.at(-1) === "Hold this turn.", "foreground request");
  const waits = t.mock.method(harness, "waitForTask");
  await router.send(large);
  assert.equal(waits.mock.callCount(), 0);
  const queued = await harness.snapshot(InboxDoc, root.id, context);
  assert.ok(queued?.items.some((item) => item.mode === "steer" && item.content === large));
  release();
  finishTurn();
  await root.waitForIdle(context);
});

test("when the Router wait expires, Pi still receives the input exactly once", {
  timeout,
}, async (t) => {
  const { router, root, requests, release } = await idleRouter(t);
  const deadline = t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(), { times: 1 });
  await router.send(large);
  assert.equal(deadline.mock.callCount(), 1);
  release();
  await root.waitForIdle(context);
  assert.equal(requests.filter((messages) => messages.at(-1) === large).length, 1);
});

test("an idle Worker under pressure keeps its input queued without holding another Worker's slot", {
  timeout,
}, async (t) => {
  const { project, release, summaries, requests } = await heldSummary(t);
  const { id, workerId } = await startTicket(project, { title: "Active", prompt: seed });
  const send = (content: string) =>
    routerSendTicket(project, id, { kind: "send", workerId }, content);
  await waitFor(() => isProjectQuiet(project), "seed report");
  await send("Launch summary.");
  await waitFor(
    async () => summaries() === 1 && (await isProjectQuiet(project)),
    "summary after report",
  );
  await send(large);
  await startTicket(project, { title: "Independent", prompt: "Independent assignment." });
  await waitFor(
    () => requests.some((messages) => messages.at(-1)?.endsWith("Independent assignment.")),
    "other Worker",
  );
  const schedule = await project.harness.snapshot(AgentScheduleDoc, context);
  assert.ok(
    schedule?.items.some(
      (item) => item.conversationId === workerConversationId(workerId) && item.content === large,
    ),
  );
  assert.equal(summaries(), 1);
  release();
  await waitFor(() => isProjectQuiet(project), "deferred input and report");
  assert.equal(summaries(), 1);
  const resumed = requests.filter((messages) => messages.at(-1)?.endsWith(large));
  assert.equal(resumed.length, 1);
  assert.ok(resumed[0]?.some((text) => text.includes("Earlier work summarized.")));
});
