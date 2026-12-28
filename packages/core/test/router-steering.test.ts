import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc } from "@earendil-works/pi-durable";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";
import { injectTaskResult, isRouterCall, rootWorkerReplies } from "./task-fixture.ts";

test("stopping a busy Router records collected replies without starting it again", async (t) => {
  let calls = 0;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx, options) => {
      if (!isRouterCall(ctx)) return reply("Ready.");
      calls++;
      if (calls > 1) return reply("Noted.");
      assert.ok(options?.signal);
      await once(options.signal, "abort");
      return reply("", { stopReason: "aborted" });
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  await p.router.send("Start.");
  await waitFor(() => calls === 1, "Router busy");
  const { id, workerId } = await startTicket(p, { title: "Ready", prompt: "Reply." });
  await waitFor(async () => !!(await workerOf(p, id, workerId)).reply, "reply collected");
  await p.router.restoreInputs();
  await waitFor(() => isProjectQuiet(p), "Router stopped");
  assert.equal(calls, 1);
  assert.deepEqual(
    (await rootWorkerReplies(p)).map((reply) => reply.body),
    ["Ready."],
  );
  await p.router.send("Continue.");
  await waitFor(() => isProjectQuiet(p), "Router resumed");
  assert.equal(calls, 2);
});

for (const userFirst of [true, false]) {
  test(`mixed Router inputs steer together with the user ${userFirst ? "first" : "last"}; ordinary replies wait behind followUp`, async (t) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const batches: string[][] = [];
    let seen = 0;
    const f = await openTestProject({
      config: { limits: { maxActiveWorkers: 3 } },
      project: { settings: { retry: { enabled: false } } },
      responses: fauxResponses(async (ctx) => {
        const last = lastNonSystem(ctx);
        const text = last ? messageText(last) : "";
        if (!isRouterCall(ctx)) {
          if (text.endsWith("Ask."))
            return reply([call("message_router", { message: "<question>" })], {
              stopReason: "toolUse",
            });
          if (last?.role === "toolResult" && last.toolName === "message_router")
            return reply("Message sent without pausing.");
          if (text.endsWith("Fail."))
            return reply("", { stopReason: "error", errorMessage: "<failure>" });
          return reply("<result>");
        }
        const inputs = ctx.messages.filter((message) => message.role === "user").map(messageText);
        const batch = inputs
          .slice(seen)
          .filter((message) => /<(?:question|result|failure|task|user|later)>/.test(message));
        seen = inputs.length;
        if (text === "Start.") {
          entered.resolve();
          await release.promise;
          return reply([call("ticket", { action: "list" })], { stopReason: "toolUse" });
        }
        if (batch.length > 0) batches.push(batch);
        return reply("Noted.");
      }),
    });
    t.after(async () => {
      release.resolve();
      await f.close();
    });
    const p = f.project;
    await p.router.send("Start.");
    await entered.promise;
    await p.router.send("<later>", { mode: "followUp" });
    if (userFirst) await p.router.send("<user>");
    const workers = [
      ["Ask.", "<question>"],
      ["Reply.", "<result>"],
      ["Fail.", "<failure>"],
    ] as const;
    for (const [prompt, marker] of workers) {
      const { id, workerId } = await startTicket(p, { title: prompt, prompt });
      await waitFor(async () => {
        if (marker === "<result>") return !!(await workerOf(p, id, workerId)).reply;
        const inbox = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
        return (
          inbox?.items.some(
            (item) => item.mode !== "write" && String(item.content).includes(marker),
          ) ?? false
        );
      }, `Router received ${marker}`);
    }
    await injectTaskResult(p, p.root.id, "<task>");
    if (!userFirst) await p.router.send("<user>");
    release.resolve();
    await waitFor(() => isProjectQuiet(p), "followUp and Worker replies");
    const automatic = ["<question>", "<failure>", "<task>"];
    assert.deepEqual(
      batches.map((batch) =>
        batch.map((message) =>
          message.match(/<(?:question|result|failure|task|user|later)>/g)?.join(),
        ),
      ),
      [userFirst ? ["<user>", ...automatic] : [...automatic, "<user>"], ["<later>"], ["<result>"]],
    );
  });
}
