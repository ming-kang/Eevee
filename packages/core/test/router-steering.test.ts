import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc } from "@earendil-works/pi-durable";
import {
  fauxResponses,
  lastNonSystem,
  messageText,
  openTestProject,
  startTicket,
  waitFor,
} from "./project-fixture.ts";
import { injectTaskResult, isRouterCall } from "./task-fixture.ts";

for (const userFirst of [true, false]) {
  test(`mixed Router inputs steer together with the user ${userFirst ? "first" : "last"}; only explicit followUp waits`, async (t) => {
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
      await startTicket(p, { title: prompt, prompt });
      await waitFor(async () => {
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
    await p.root.waitForIdle(BACKGROUND_CONTEXT);
    const automatic = ["<question>", "<result>", "<failure>", "<task>"];
    assert.deepEqual(
      batches.map((batch) =>
        batch.map((message) =>
          message.match(/<(?:question|result|failure|task|user|later)>/g)?.join(),
        ),
      ),
      [userFirst ? ["<user>", ...automatic] : [...automatic, "<user>"], ["<later>"]],
    );
  });
}
