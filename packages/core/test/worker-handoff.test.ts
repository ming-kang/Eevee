import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { CompactionEntry } from "@earendil-works/pi-durable";
import { estimateTokens } from "@eevee/protocol";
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
  const { items } = await project.agents.entries(
    { kind: "worker", ticketId: id, workerId },
    { order: "ascending" },
    50,
  );
  const checkpoint = items.find((entry) => CompactionEntry.is(entry));
  assert.match(
    checkpoint?.model?.map(messageText).join("") ?? "",
    /<modified-files>\nlayout\.md\n<\/modified-files>/,
  );
});

test("Worker report keeps every real edited path independent of the bounded handoff file list", async (t) => {
  const modified = Array.from(
    { length: 50 },
    (_, i) =>
      `src/deeply-nested-module-${String(i).padStart(2, "0")}/another-nested-directory-for-budget/long-file-name-${i}.ts`,
  );
  const fixture = await openTestProject({
    setup: async (dir) => {
      await writeFile(join(dir, "existing.txt"), "hello");
    },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("Stop working on the current task.")) {
        return reply("Handoff after many edits.");
      }
      if (text.endsWith("Change many files.")) {
        const code = [
          'await tools.write({ path: "existing.txt", content: "unread overwrite" }).catch(() => {});',
          'await tools.edit({ path: "missing.ts", edits: [{ oldText: "a", newText: "b" }] }).catch(() => {});',
          'await tools.read({ path: "existing.txt" });',
          ...modified.map(
            (path) =>
              `await tools.write({ path: ${JSON.stringify(path)}, content: "export {};" });`,
          ),
        ].join("\n");
        return reply([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
      }
      if (last?.role === "toolResult" && last.toolName === "codemode") {
        return reply([fauxToolCall("write", { path: "direct.ts", content: "export {};" })], {
          stopReason: "toolUse",
        });
      }
      return reply("Changed the module files.");
    }),
  });
  t.after(() => fixture.close());
  const { project } = fixture;
  const { id, workerId } = await startTicket(project, {
    title: "Many edits",
    prompt: "Change many files.",
  });
  await waitFor(() => isProjectQuiet(project), "Worker report");
  const expected = [...modified, "direct.ts"].sort();
  const report = await project.tickets.result(id, workerId);
  assert.deepEqual(report.editedPaths, expected);

  assert.equal(await compactTicketWorker(project, workerId), true);
  const { items } = await project.agents.entries(
    { kind: "worker", ticketId: id, workerId },
    { order: "ascending" },
    50,
  );
  const checkpoint = items.find((entry) => CompactionEntry.is(entry));
  const handoff = checkpoint?.model?.map(messageText).join("") ?? "";
  const start = handoff.indexOf("<read-files>");
  const end = handoff.lastIndexOf("</modified-files>") + "</modified-files>".length;
  assert.ok(start >= 0 && end > start);
  assert.ok(estimateTokens(handoff.slice(start, end)) <= 1024);
  const modifiedBlock =
    handoff.match(/<modified-files>\n([\s\S]*?)\n<\/modified-files>/)?.[1] ?? "";
  const modifiedLines = modifiedBlock.split("\n");
  assert.match(modifiedLines.at(-1) ?? "", /^\(\+\d+ more\)$/);
  for (const line of modifiedLines.slice(0, -1)) assert.ok(expected.includes(line));
  assert.doesNotMatch(handoff, /missing\.ts/);
  assert.match(handoff, /<read-files>\nexisting\.txt\n<\/read-files>/);
});

test("a truncated Worker handoff declines compaction and a later retry carries Ticket and guidance", async (t) => {
  let truncated = true;
  let asked = false;
  let resumed = "";
  const fixture = await openTestProject({
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("Stop working on the current task.")) {
        if (truncated) return reply("Incomplete handoff", { stopReason: "length" });
        return reply("Complete handoff.");
      }
      if (text.includes("<conversation>")) {
        throw new Error("native summarizer must not run after cached compaction declines");
      }
      if (last?.role === "toolResult" && last.toolName === "write")
        return reply([fauxToolCall("message_router", { message: "Review now?" })], {
          stopReason: "toolUse",
        });
      if (last?.role === "toolResult" && last.toolName === "message_router")
        return reply("Paused for review.");
      if (text.startsWith("[Worker message:") && text.includes("Review now?")) {
        asked = true;
        return reply("Noted review request.");
      }
      if (text.endsWith("Continue here")) {
        resumed = ctx.messages.map(messageText).join("\n");
      }
      if (text.endsWith("Only edit documentation.")) {
        return reply([fauxToolCall("write", { path: "notes.md", content: "Review the layout." })], {
          stopReason: "toolUse",
        });
      }
      return reply("Read the spec and checked the old layout.");
    }),
  });
  t.after(() => fixture.close());
  const { project } = fixture;
  const { id } = await routerCreateTicket(project, {
    content: "# Small screen\n\nKeep the list visible.\n",
  });
  const { workerId } = await routerSendTicket(
    project,
    id,
    { kind: "start", title: "Small screen" },
    "Only edit documentation.",
  );
  await waitFor(() => asked, "Router received review message");
  await waitFor(
    async () => (await project.tickets.result(id, workerId)).text === "Paused for review.",
    "Worker paused with normal reply",
  );
  const cachedTokens = async () =>
    Object.values((await project.usageReport()).usage.models).reduce(
      (n, model) => n + model.cacheRead,
      0,
    );
  const before = await cachedTokens();
  assert.equal(await compactTicketWorker(project, workerId), false);
  assert.ok((await cachedTokens()) > before, "record the truncated summary call usage");

  truncated = false;
  assert.equal(await compactTicketWorker(project, workerId), true);
  await routerSendTicket(project, id, { kind: "send", workerId }, "Continue here");
  await waitFor(() => isProjectQuiet(project), "Worker report after reply");
  assert.match(
    resumed,
    /<ticket id="t-1" title="Small screen">\n# Small screen\n\nKeep the list visible\./,
  );
  assert.doesNotMatch(resumed, /Counterfeit|Incomplete handoff/);
  assert.equal(resumed.split("<ticket ").length, 2);
  assert.match(
    resumed,
    /<assignment>\n\[Router #\d+\][^<]*Only edit documentation\.\n<\/assignment>/,
  );
  assert.match(resumed, /Complete handoff\./);
  assert.match(resumed, /<modified-files>\nnotes\.md\n<\/modified-files>/);
});
