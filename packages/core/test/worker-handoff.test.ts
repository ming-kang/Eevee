import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { CompactionEntry } from "@earendil-works/pi-durable";
import {
  compactTicketWorker,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("successful Code Mode writes reach both the Worker report and the handoff", async (t) => {
  const fixture = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last).endsWith("Write the layout notes")) {
        const code =
          'await tools.write({ content: "x".repeat(500), path: "layout.md" }); throw new Error("later failure")';
        return reply([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
      }
      return reply("Finished the notes.");
    }),
  });
  t.after(() => fixture.close());
  const { project } = fixture;
  const { id, workerId } = await startTicket(project, {
    title: "Layout",
    prompt: "Write the layout notes",
  });
  await waitFor(() => isProjectQuiet(project), "Worker report");
  assert.deepEqual((await project.tickets.result(id, workerId)).editedPaths, ["layout.md"]);
  assert.equal(await compactTicketWorker(project, workerId), true);
  const { items } = await project.tickets.entries(id, workerId, { order: "ascending" }, 50);
  const checkpoint = items.find((entry) => CompactionEntry.is(entry));
  assert.match(
    checkpoint?.model?.map(messageText).join("") ?? "",
    /<modified-files>\nlayout\.md\n<\/modified-files>/,
  );
});

for (const native of [false, true]) {
  test(`a truncated Worker handoff retains the Ticket and signed guidance after ${native ? "native" : "short-input"} fallback`, async (t) => {
    const attempts: string[] = [];
    const instructions: string[] = [];
    let asked = false;
    let resumed = "";
    const fixture = await openTestProject({
      responses: fauxResponses((ctx) => {
        const last = lastNonSystem(ctx);
        const text = last ? messageText(last) : "";
        if (text.startsWith("Stop working on the current task.")) {
          if (resumed) return reply("Follow-up handoff.");
          instructions.push(text);
          if (text.includes("<kept-start>")) {
            attempts.push("cached");
            return reply("Incomplete handoff", { stopReason: "length" });
          }
          attempts.push("short");
          if (native) return reply("", { stopReason: "length" });
          return reply("Changes need review.");
        }
        if (text.includes("<conversation>")) {
          attempts.push("native");
          return reply("Changes need review.");
        }
        if (last?.role === "toolResult" && last.toolName === "write")
          return reply([fauxToolCall("ask_router", { question: "Review now?" })], {
            stopReason: "toolUse",
          });
        if (text.endsWith("Review now?")) asked = true;
        if (text.endsWith("Continue here")) {
          resumed = ctx.messages.map(messageText).join("\n");
        }
        if (text.endsWith("Only edit documentation.")) {
          return reply(
            [fauxToolCall("write", { path: "notes.md", content: "Review the layout." })],
            { stopReason: "toolUse" },
          );
        }
        return reply("Read the spec and checked the old layout.");
      }),
    });
    t.after(() => fixture.close());
    const { project } = fixture;
    const { id } = await routerCreateTicket(project, {
      title: "Small screen",
      body: "Keep the list visible.",
    });
    const { workerId } = await routerSendTicket(
      project,
      id,
      { kind: "start", title: "Small screen" },
      "Only edit documentation.",
    );
    await waitFor(() => asked, "waiting for review");
    const cachedTokens = async () =>
      Object.values((await project.usage()).models).reduce((n, model) => n + model.cacheRead, 0);
    const before = await cachedTokens();
    assert.equal(await compactTicketWorker(project, workerId), true);
    assert.ok((await cachedTokens()) > before, "count the truncated cache hit even after fallback");
    await routerSendTicket(project, id, { kind: "send", workerId }, "Continue here");
    await waitFor(() => isProjectQuiet(project), "Worker report after reply");
    assert.match(resumed, /<ticket title="Small screen">\nKeep the list visible\./);
    assert.match(resumed, /<directions>\n\[Router\]\nOnly edit documentation\.\n<\/directions>/);
    assert.match(resumed, /Changes need review\./);
    assert.doesNotMatch(resumed, /Incomplete handoff/);
    assert.match(resumed, /<modified-files>\nnotes\.md\n<\/modified-files>/);
    assert.equal(resumed.split("Only edit documentation.").length, 2);
    assert.deepEqual(attempts, native ? ["cached", "short", "native"] : ["cached", "short"]);
    for (const instruction of instructions) {
      assert.match(instruction, /assignment's scope[\s\S]*## Verification/);
      assert.doesNotMatch(instruction, /## Conversation/);
    }
    const { items } = await project.tickets.entries(id, workerId, { order: "ascending" }, 50);
    const summary = items.find((entry) => CompactionEntry.is(entry));
    assert.ok(summary);
    if (!native) assert.match(JSON.stringify(summary.model), /Only edit documentation\./);
    assert.equal(await compactTicketWorker(project, workerId), true);
    const history = await project.tickets.entries(id, workerId, { order: "descending" }, 50);
    const next = history.items.find((entry) => CompactionEntry.is(entry));
    const handoff = next?.model?.map(messageText).join("") ?? "";
    assert.match(handoff, /Follow-up handoff\./);
    assert.match(handoff, /<modified-files>\nnotes\.md\n<\/modified-files>/);
  });
}
