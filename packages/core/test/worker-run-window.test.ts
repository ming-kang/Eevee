import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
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
import {
  holdWorkerAfterRun,
  injectTaskResult,
  isWorkerCall,
  rootWorkerReplies,
} from "./task-fixture.ts";

for (const mode of ["task-result", "user-steer", "abort"] as const) {
  test(`a committed Worker answer survives ${mode} during afterRun`, async (t) => {
    const hold = holdWorkerAfterRun();
    const f = await openTestProject({
      project: { mcp: hold.mcp },
      responses: fauxResponses((ctx) => {
        if (!isWorkerCall(ctx)) return reply("Router noted.");
        const last = lastNonSystem(ctx);
        return reply(
          last && messageText(last).includes("Second input") ? "Second answer" : "First answer",
        );
      }),
    });
    t.after(() => {
      hold.release();
      return f.close();
    });
    const p = f.project;
    const { id, workerId } = await startTicket(p, { title: "Window", prompt: "First input" });
    const conversationId = await hold.entered;
    if (mode === "abort") {
      const worker = await p.harness.conversation(conversationId, BACKGROUND_CONTEXT);
      assert.ok(worker);
      await worker.abort(BACKGROUND_CONTEXT);
    } else if (mode === "task-result") {
      await injectTaskResult(p, conversationId, "Second input");
    } else {
      await routerSendTicket(p, id, { kind: "send", workerId }, "Second input");
    }
    hold.release();
    await waitFor(() => isProjectQuiet(p), "settled after answer");
    const expected = mode === "abort" ? ["First answer"] : ["First answer", "Second answer"];
    assert.deepEqual(
      (await rootWorkerReplies(p)).map((notice) => notice.body),
      expected,
    );
    assert.equal((await p.tickets.result(id, workerId)).text, expected.at(-1));
    assert.equal((await p.tickets.get(id)).workers[0]?.activity, "idle");
  });
}
