import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  contentText,
  fauxText,
  fauxThinking,
  fauxAssistantMessage as reply,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { AssistantEntry, type EntryId } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import type { TicketId, WorkerId } from "@eevee/protocol";
import { workerHistoryTool } from "../src/history/worker.ts";
import type { ProjectHandle } from "../src/index.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  compactTicketWorker,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

function probeBrain(
  extra?: (ctx: { lastText: string; toolResult: boolean }) => ReturnType<typeof reply> | undefined,
) {
  let queued: ToolCall[] = [];
  let probing = false;
  const responses = fauxResponses((ctx) => {
    const last = lastNonSystem(ctx);
    const lastText = last ? messageText(last) : "";
    if (last?.role === "user" && lastText.includes("Run history probe")) {
      probing = true;
      const batch = queued;
      queued = [];
      return batch.length ? reply(batch, { stopReason: "toolUse" }) : reply("Empty probe.");
    }
    if (probing && last?.role === "toolResult") {
      probing = false;
      return reply("Probe finished.");
    }
    const custom = extra?.({ lastText, toolResult: last?.role === "toolResult" });
    if (custom) return custom;
    return reply("Default worker reply.");
  }, 80);
  return {
    responses,
    async run(
      project: ProjectHandle,
      ticketId: TicketId,
      workerId: WorkerId,
      ...calls: ToolCall[]
    ) {
      await waitFor(() => isProjectQuiet(project), "Worker idle before probe");
      const { items: beforeItems } = await project.agents.entries(
        { kind: "worker", ticketId, workerId },
        { order: "descending" },
        1,
      );
      const before = beforeItems[0]?.id ?? 0;
      queued = calls;
      await routerSendTicket(
        project,
        ticketId,
        { kind: "send", workerId },
        `Run history probe ${Math.random()}`,
      );
      await waitFor(() => isProjectQuiet(project), "history probe results");
      const { items } = await project.agents.entries(
        { kind: "worker", ticketId, workerId },
        { order: "ascending", minEntryId: (before + 1) as EntryId },
        500,
      );
      const byCallId = new Map(
        items
          .flatMap((entry) => entry.model ?? [])
          .filter((message) => message.role === "toolResult")
          .map((message) => [
            message.toolCallId,
            {
              error: message.isError,
              text: contentText(message.content),
              details: message.details,
            },
          ]),
      );
      const results = calls.map((toolCall) => {
        const found = byCallId.get(toolCall.id);
        assert.ok(found, `missing tool result for ${toolCall.id}`);
        return found;
      });
      assert.equal(results.length, calls.length);
      return { results };
    },
  };
}

test("worker history parameters have no workerId and never return a peer's entries", async (t) => {
  const schema = compile(workerHistoryTool.parameters);
  const props = (workerHistoryTool.parameters as { properties: Record<string, unknown> })
    .properties;
  assert.deepEqual(Object.keys(props).sort(), ["action", "from", "limit", "offset", "query", "to"]);
  assert.equal(schema.check({ action: "search", query: "Alpha", workerId: "w-1" }), false);

  const probe = probeBrain();
  const f = await openTestProject({ responses: probe.responses });
  t.after(() => f.close());
  const { project } = f;
  const first = await startTicket(project, { title: "Alpha", prompt: "Alpha secret zebra." });
  const second = await routerSendTicket(
    project,
    first.id,
    { kind: "start", profile: "Balanced", title: "Beta" },
    "Beta own prompt.",
  );
  await waitFor(() => isProjectQuiet(project), "both Workers replied");

  const { results } = await probe.run(
    project,
    first.id,
    second.workerId,
    call("history", { action: "search", query: "Alpha secret" }),
    call("history", { action: "read", from: 1, to: 99999 }),
    call("history", { action: "search", query: "Beta own prompt" }),
    call("history", { action: "read", from: 1, to: 99999, workerId: first.workerId }),
  );
  assert.deepEqual(
    results.map((result) => result.error),
    [false, false, false, true],
  );
  assert.match(results[0]?.text ?? "", /No matches/);
  assert.doesNotMatch(results[1]?.text ?? "", /Alpha secret zebra/);
  assert.match(results[1]?.text ?? "", /Beta own prompt\./);
  assert.match(results[2]?.text ?? "", /Beta own prompt\./);
  assert.deepEqual(results[0]?.details, { kind: "history", rows: [] });
  assert.doesNotMatch(JSON.stringify(results[1]?.details), /Alpha secret zebra/);
  assert.match(JSON.stringify(results[2]?.details), /Beta own prompt\./);
  assert.doesNotMatch(JSON.stringify(results[2]?.details), /<\/?ticket|\[Assignment\]|\[Router\]/);
  assert.match(results[2]?.text ?? "", /\[Assignment\]/);
});

test("self history follows its own conversation across compaction, later runs and restart", async (t) => {
  const probe = probeBrain(({ lastText, toolResult }) => {
    if (!toolResult && lastText.endsWith("Run experiment one."))
      return reply([call("read", { path: "experiment.log" })], { stopReason: "toolUse" });
    if (toolResult) return reply("First report: focus was lost.");
    return undefined;
  });
  const f = await openTestProject({
    responses: probe.responses,
    setup: (_, workDir) =>
      writeFile(join(workDir, "experiment.log"), "original compositionend [1] before repaint"),
  });
  t.after(() => f.close());
  const { project } = f;
  const { id, workerId } = await startTicket(project, {
    title: "Focus",
    prompt: "Run experiment one.",
  });
  await waitFor(() => isProjectQuiet(project), "first reply");
  const { items } = await project.agents.entries(
    { kind: "worker", ticketId: id, workerId },
    { order: "ascending" },
    20,
  );
  const log = items.find((entry) => entry.model?.[0]?.role === "toolResult");
  assert.ok(log);

  await compactTicketWorker(project, workerId);
  await routerSendTicket(
    project,
    id,
    { kind: "send", workerId },
    "Later direction without matching token",
  );
  await waitFor(() => isProjectQuiet(project), "follow-up reply");

  const reopened = await f.restart();
  const { results } = await probe.run(
    reopened,
    id,
    workerId,
    call("history", { action: "search", query: "compositionend [1]" }),
    call("history", { action: "read", from: 1, to: 99999 }),
    call("history", { action: "read", from: log.id, to: log.id }),
  );
  for (const result of results) assert.equal(result.error, false, result.text);
  const [search, full, excerpt] = results.map((result) => result.text);
  assert.ok(search && full && excerpt);
  assert.match(search, new RegExp(`#${log.id}.*read`));
  assert.match(search, /original compositionend \[1\]/);
  assert.match(full, /Run experiment one\.[\s\S]*before repaint[\s\S]*First report/);
  assert.match(excerpt, /before repaint/);
  assert.doesNotMatch(excerpt, /First report|Run experiment one/);
});

test("long tool output is read from own history in order without splitting Unicode characters", async (t) => {
  const log = `start ${"🧪".repeat(9500)} finish`;
  const probe = probeBrain(({ lastText, toolResult }) =>
    !toolResult && lastText.endsWith("Read big log.")
      ? reply([call("read", { path: "big.log" })], { stopReason: "toolUse" })
      : undefined,
  );
  const f = await openTestProject({
    responses: probe.responses,
    setup: (_, workDir) => writeFile(join(workDir, "big.log"), log),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Long log", prompt: "Read big log." });
  await waitFor(() => isProjectQuiet(p), "long experiment");
  const { items } = await p.agents.entries(
    { kind: "worker", ticketId: id, workerId },
    { order: "ascending" },
    20,
  );
  const entry = items.find((item) => item.model?.[0]?.role === "toolResult");
  assert.ok(entry);

  const args = { action: "read", from: entry.id, to: entry.id };
  const first = await probe.run(p, id, workerId, call("history", args));
  const page = first.results[0]?.text ?? "";
  assert.match(page, /start 🧪/);
  assert.doesNotMatch(page, /finish|�/);
  const match = /from=(\d+) to=(\d+) offset=(\d+)/.exec(page);
  assert.ok(match);
  assert.equal(Number(match[1]), entry.id);
  assert.equal(Number(match[2]), entry.id);

  const next = await probe.run(
    p,
    id,
    workerId,
    call("history", { ...args, offset: Number(match[3]) }),
    call("history", { ...args, offset: 999999 }),
  );
  const tail = next.results[0]?.text ?? "";
  assert.equal(next.results[1]?.error, true);
  assert.match(tail, /🧪 finish/);
  assert.doesNotMatch(tail, /�/);
  assert.equal((page + tail).match(/🧪/gu)?.length, 9500);
});

test("a Worker finds sparse matches beyond the first batch while read still pages by range", async (t) => {
  const search = { action: "search", query: "instruction 36." };
  const pages: string[] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last).endsWith("Instruction 36.")) {
        return reply(
          [
            call("history", { action: "search", query: '"Instruction "' }),
            call("history", search),
            call("history", { action: "read" }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult" && last.toolName === "history") {
        for (const message of ctx.messages.slice(pages.length ? -1 : -3)) {
          if (message.role === "toolResult" && message.toolName === "history")
            pages.push(messageText(message));
        }
        const continuation = /from=(\d+) to=(\d+)/.exec(messageText(last));
        if (continuation) {
          const range = { from: Number(continuation[1]), to: Number(continuation[2]) };
          return reply([call("history", { action: "read", ...range })], { stopReason: "toolUse" });
        }
      }
      return reply("Finished.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Review", prompt: "First instruction" });
  for (let n = 1; n <= 36; n++) {
    await routerSendTicket(p, id, { kind: "send", workerId }, `Instruction ${n}.`);
  }
  f.config.update((config) => ({ ...config, limits: { ...config.limits, maxActiveWorkers: 1 } }));
  await waitFor(() => isProjectQuiet(p), "history pages");
  assert.equal(pages.length, 4);
  assert.equal(pages[0]?.match(/Instruction \d+\./g)?.length, 10);
  assert.match(pages[0] ?? "", /Continue with/);
  assert.match(pages[2] ?? "", /First instruction[\s\S]*Continue with/);
  for (const page of [pages[1] ?? "", pages[3] ?? ""]) {
    assert.match(page, /Instruction 36\./);
    assert.doesNotMatch(page, /First instruction|Continue with|Finished\./);
  }
});

test("history search bounds misses and resumes at the next entry after a hit", async (t) => {
  const probe = probeBrain();
  const f = await openTestProject({
    responses: probe.responses,
    config: { limits: { maxActiveWorkers: 0 } },
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Sparse", prompt: "Start." });
  const cid = workerConversationId(workerId);
  const { first, last, hit, tail } = await p.harness.commit(async (tx) => {
    const filler = () => tx.appendEntry(cid, { kind: "test.unrelated" });
    const first = await filler();
    for (let n = 1; n < 511; n++) await filler();
    const last = await filler();
    const hit = await tx.appendEntry(AssistantEntry, cid, {
      model: [reply([fauxThinking("private [x]"), fauxText("First [X]")])],
    });
    const tail = await tx.appendEntry(AssistantEntry, cid, { model: [reply("Second [x]")] });
    return { first, last, hit, tail };
  }, BACKGROUND_CONTEXT);
  f.config.update((config) => ({ ...config, limits: { ...config.limits, maxActiveWorkers: 1 } }));

  const args = { action: "search", query: "[x]", limit: 1, to: tail.id };
  const search = async (from: number) => {
    const {
      results: [result],
    } = await probe.run(p, id, workerId, call("history", { ...args, from }));
    assert.ok(result && !result.error, result?.text);
    return result.text;
  };
  const miss = await search(first.id);
  assert.match(miss, /No matches in .*scanned/i);
  assert.ok(miss.includes(`from=${last.id + 1} to=${tail.id}`));
  const page = await search(last.id + 1);
  assert.ok(page.includes(`#${hit.id} Worker: First [X]`));
  assert.doesNotMatch(page, /private|Second/);
  assert.ok(page.includes(`from=${hit.id + 1} to=${tail.id}`));
  const end = await search(hit.id + 1);
  assert.match(end, /Second \[x\]/);
  assert.doesNotMatch(end, /First|Continue with/);
});

test("history rejects invalid ranges and parameters without exposing peers", async (t) => {
  const probe = probeBrain();
  const f = await openTestProject({ responses: probe.responses });
  t.after(() => f.close());
  const p = f.project;
  const first = await startTicket(p, { title: "First", prompt: "First source" });
  const second = await startTicket(p, { title: "Second", prompt: "Unrelated source" });
  await waitFor(() => isProjectQuiet(p), "both replies");

  const invalid = await probe.run(
    p,
    first.id,
    first.workerId,
    call("history", { action: "search", query: "source", workerId: second.workerId }),
    call("history", { action: "search", query: "source", limit: 0 }),
    call("history", { action: "search", query: "source", limit: 31 }),
    call("history", { action: "search", query: "source", offset: 0, from: 1 }),
    call("history", { action: "read", limit: 1 }),
    call("history", { action: "read", workerId: "w-01" }),
    call("history", { action: "read", from: 10, to: 1 }),
    call("history", { action: "search", query: "  " }),
  );
  assert.ok(invalid.results.every((result) => result.error));
  assert.doesNotMatch(JSON.stringify(invalid.results), /Unrelated source/);
});
