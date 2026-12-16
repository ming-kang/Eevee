import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  fauxText,
  fauxThinking,
  fauxAssistantMessage as reply,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { openProject, type ProjectHandle, TicketResultsDoc } from "../src/index.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

function inspector() {
  let calls: ToolCall[] = [];
  const results: { error: boolean; text: string }[] = [];
  const responses = fauxResponses((ctx) => {
    const last = lastNonSystem(ctx);
    const text = last ? messageText(last) : "";
    if (last?.role === "user" && text.endsWith("Inspect records."))
      return reply(calls, { stopReason: "toolUse" });
    if (last?.role === "user" && text.endsWith("Run experiment one."))
      return reply(
        [
          fauxThinking("Private thinking"),
          fauxText("Observe the first input."),
          call("read", { path: "experiment.log" }),
        ],
        { stopReason: "toolUse" },
      );
    if (last?.role === "toolResult" && last.toolName === "read")
      return reply("First report: focus was lost.");
    if (last?.role === "toolResult") {
      for (const msg of ctx.messages.slice(-calls.length)) {
        if (msg.role === "toolResult") results.push({ error: msg.isError, text: messageText(msg) });
      }
    }
    return reply("Finished.");
  }, 80);
  async function inspect(
    project: ProjectHandle,
    ticketId: string,
    viewer: "own" | "ticket" | number,
    ...tools: ToolCall[]
  ) {
    results.length = 0;
    calls = tools;
    const { conversationId } = await project.tickets.send(
      ticketId,
      typeof viewer === "number"
        ? { kind: "continue", conversationId: viewer }
        : { kind: "new", title: "Inspector", assignment: "Check records", history: viewer },
      "Inspect records.",
    );
    await waitFor(() => isProjectQuiet(project), "history results");
    assert.equal(results.length, calls.length);
    return { conversationId, results: [...results] };
  }
  return { responses, inspect };
}

const reportId = "R-00001";

test("history follows the report's run across compaction, later runs and restart", async (t) => {
  const { responses, inspect } = inspector();
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();
  const f = await openTestProject({
    storage,
    responses,
    setup: (dir) =>
      writeFile(join(dir, "experiment.log"), "original compositionend [1] before repaint"),
  });
  t.after(() => f.close());
  const { project } = f;
  const { id, conversationId } = await startTicket(project, {
    title: "Focus",
    prompt: "Run experiment one.",
  });
  await waitFor(() => isProjectQuiet(project), "first report");
  const { items } = await project.tickets.entries(id, conversationId, { order: "ascending" }, 20);
  const log = items.find((entry) => entry.model?.[0]?.role === "toolResult");
  assert.ok(log);
  await project.tickets.send(
    id,
    { kind: "new", title: "Keyboard", assignment: "Check keyboard" },
    "Other compositionend [1]",
  );
  await waitFor(() => isProjectQuiet(project), "other Worker");
  await project.tickets.send(id, { kind: "continue", conversationId }, "Later compositionend [1]");
  await waitFor(() => isProjectQuiet(project), "second experiment");
  assert.equal((await project.tickets.compact(id, conversationId)).compacted, true);
  await project.close();
  const reopened = await openProject(storage, {
    projectId: "test-project",
    config: f.config,
    models: () => f.models,
  });
  t.after(() => reopened.close());
  const { results } = await inspect(
    reopened,
    id,
    "ticket",
    call("history", { action: "search", reportId, query: "compositionend [1]" }),
    call("history", { action: "read", reportId, from: 1, to: 99999 }),
    call("history", { action: "read", reportId, from: log.id, to: log.id }),
    call("history", { action: "read", reportId: "R-00003" }),
  );
  for (const result of results) assert.equal(result.error, false, result.text);
  const [search, first, excerpt, third] = results.map((r) => r.text);
  assert.ok(search && first && excerpt && third);
  assert.match(search, new RegExp(`Worker-${conversationId}.*R-00001`));
  assert.match(search, new RegExp(`#${log.id}.*read`));
  assert.match(search, /original compositionend \[1\]/);
  assert.match(
    first,
    /Run experiment one\.[\s\S]*Observe the first input\.[\s\S]*experiment.log[\s\S]*before repaint[\s\S]*First report/,
  );
  assert.match(excerpt, /before repaint/);
  assert.doesNotMatch(excerpt, /First report|experiment.log/);
  assert.doesNotMatch(
    [search, first, excerpt].join("\n"),
    /Other compositionend|Later compositionend|Private thinking|<worker-role>/,
  );
  assert.match(third, /Later compositionend/);
  assert.doesNotMatch(third, /experiment one|before repaint|Other compositionend/);
  assert.ok(!("entryRange" in (await reopened.tickets.result(id, 1))));
});

test("an independent Worker can only read its own history, even after compaction", async (t) => {
  const { responses, inspect } = inspector();
  const f = await openTestProject({ responses });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await startTicket(p, {
    title: "Original",
    workerTitle: "Peer title",
    prompt: "Peer experiment",
  });
  await waitFor(() => isProjectQuiet(p), "original");
  const own = await p.tickets.send(
    id,
    { kind: "new", title: "Blind", assignment: "Independent", history: "own" },
    "Personal observation.",
  );
  await waitFor(() => isProjectQuiet(p), "independent report");
  assert.equal((await p.tickets.compact(id, own.conversationId)).compacted, true);
  const { results } = await inspect(
    p,
    id,
    own.conversationId,
    call("history", { action: "search", reportId, query: "Peer" }),
    call("history", { action: "read", reportId }),
    call("history", { action: "read", reportId: "R-00999" }),
    call("history", { action: "read", reportId: "R-00002" }),
    call("history", { action: "search", query: "Personal observation" }),
    call("history", { action: "read" }),
  );
  assert.deepEqual(
    results.map((r) => r.error),
    [true, true, true, false, false, false],
  );
  assert.deepEqual(results[0], results[2]);
  assert.deepEqual(results[1], results[2]);
  for (const result of results.slice(3)) assert.match(result.text, /Personal observation/);
  const { items } = await p.tickets.entries(id, own.conversationId, { order: "ascending" }, 50);
  assert.doesNotMatch(JSON.stringify(items), /Peer experiment|Peer title/);
});

test("long tool output can be read in order without splitting Unicode characters", async (t) => {
  const { responses, inspect } = inspector();
  const log = `start ${"🧪".repeat(9500)} finish`;
  const f = await openTestProject({
    responses,
    setup: (dir) => writeFile(join(dir, "experiment.log"), log),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, conversationId } = await startTicket(p, {
    title: "Focus",
    prompt: "Run experiment one.",
  });
  await waitFor(() => isProjectQuiet(p), "long experiment");
  const { items } = await p.tickets.entries(id, conversationId, { order: "ascending" }, 20);
  const entry = items.find((e) => e.model?.[0]?.role === "toolResult");
  assert.ok(entry);
  const args = { action: "read", reportId, from: entry.id, to: entry.id };
  const first = await inspect(p, id, "ticket", call("history", args));
  const page = first.results[0]?.text ?? "";
  assert.match(page, /start 🧪/);
  assert.doesNotMatch(page, /finish|�/);
  assert.ok(page.length < 17000);
  const match = /from=(\d+) to=(\d+) offset=(\d+)/.exec(page);
  assert.ok(match);
  assert.equal(Number(match[1]), entry.id);
  assert.equal(Number(match[2]), entry.id);
  const next = await inspect(
    p,
    id,
    first.conversationId,
    call("history", { ...args, offset: Number(match[3]) }),
    call("history", { ...args, offset: 999999 }),
  );
  const tail = next.results[0]?.text ?? "";
  assert.ok(next.results[1]?.error);
  assert.match(tail, /🧪 finish/);
  assert.doesNotMatch(tail, /�|offset=/);
  assert.equal((page + tail).match(/🧪/gu)?.length, 9500);
});

test("an interrupted Worker can page through its own records without a report", async (t) => {
  const { responses, inspect } = inspector();
  const gate = Promise.withResolvers<void>();
  let started = false;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: [
      async () => {
        started = true;
        await gate.promise;
        return reply("Cancelled.");
      },
      ...responses,
    ],
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const { id, conversationId } = await startTicket(p, {
    title: "Review",
    prompt: "First instruction",
    history: "own",
  });
  for (let n = 1; n <= 36; n++) {
    await p.tickets.send(id, { kind: "continue", conversationId }, `Instruction ${n}.`);
  }
  f.config.update((config) => ({ ...config, limits: { ...config.limits, maxActiveWorkers: 1 } }));
  await waitFor(() => started, "queued instructions");
  await p.tickets.update(id, { status: "stopped", conversationId, run: 1 });
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "stopped Worker");
  assert.equal((await p.tickets.result(id, 1)).outcome, "stopped");
  const search = { action: "search", query: "instruction 36." };
  const { results } = await inspect(
    p,
    id,
    conversationId,
    call("history", search),
    call("history", { action: "read", reportId }),
  );
  assert.equal(results[1]?.error, true);
  const page = results[0]?.text ?? "";
  assert.match(page, /No matches on this page/);
  const continuation = /from=(\d+) to=(\d+)/.exec(page);
  assert.ok(continuation);
  const range = { from: Number(continuation[1]), to: Number(continuation[2]) };
  const next = await inspect(
    p,
    id,
    conversationId,
    call("history", { ...search, ...range }),
    call("history", { action: "read", ...range }),
  );
  for (const result of next.results) {
    assert.match(result.text, /Instruction 36\./);
    assert.doesNotMatch(result.text, /First instruction|Continue with|Finished\./);
  }
});

test("history rejects invalid ranges and stale or mismatched report references", async (t) => {
  const { responses, inspect } = inspector();
  const f = await openTestProject({ responses });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await startTicket(p, { title: "First", prompt: "First source" });
  const second = await startTicket(p, { title: "Second", prompt: "Unrelated source" });
  await waitFor(() => isProjectQuiet(p), "both reports");
  const other = await p.tickets.result(second.id, 1);
  assert.ok(other.entryRef);
  for (const entryId of [other.entryRef.entryId, Number.MAX_SAFE_INTEGER]) {
    await p.harness.commit(async (tx) => {
      const row = (await tx.doc(TicketResultsDoc, id, null)).results[0];
      assert.ok(row?.entryRef);
      row.entryRef.entryId = entryId;
    }, BACKGROUND_CONTEXT);
    const { results } = await inspect(
      p,
      id,
      "ticket",
      call("history", { action: "read", reportId }),
      call("history", { action: "search", query: "source", reportId }),
      call("history", { action: "read", reportId: "R-1" }),
      call("history", { action: "read", from: 10, to: 1 }),
      call("history", { action: "search", query: "  " }),
    );
    assert.ok(results.every((r) => r.error));
    assert.match(results[0]?.text ?? "", /History unavailable/);
    assert.doesNotMatch(JSON.stringify(results), /First source|Unrelated source/);
  }
});
