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
import { AssistantEntry } from "@earendil-works/pi-durable";
import { type TicketId, WorkerId } from "@eevee/protocol";
import type { ProjectHandle } from "../src/index.ts";
import { TicketResultsDoc } from "../src/ticket-results.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  compactTicketWorker,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  saveReport,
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
    ticketId: TicketId,
    viewer: "own" | "ticket",
    ...tools: ToolCall[]
  ) {
    results.length = 0;
    calls = tools;
    const { workerId } = await routerSendTicket(
      project,
      ticketId,
      { kind: "start", title: "Inspector", history: viewer },
      "Inspect records.",
    );
    await waitFor(() => isProjectQuiet(project), "history results");
    assert.equal(results.length, calls.length);
    return { workerId, results: [...results] };
  }
  return { responses, inspect };
}

test("history follows the report's run across compaction, later runs and restart", async (t) => {
  const { responses, inspect } = inspector();
  const f = await openTestProject({
    responses,
    setup: (dir) =>
      writeFile(join(dir, "experiment.log"), "original compositionend [1] before repaint"),
  });
  t.after(() => f.close());
  const { project } = f;
  const { id, workerId } = await startTicket(project, {
    title: "Focus",
    prompt: "Run experiment one.",
  });
  await waitFor(() => isProjectQuiet(project), "first report");
  await saveReport(project, id, workerId);
  const { items } = await project.tickets.entries(id, workerId, { order: "ascending" }, 20);
  const log = items.find((entry) => entry.model?.[0]?.role === "toolResult");
  assert.ok(log);
  await routerSendTicket(
    project,
    id,
    { kind: "start", title: "Keyboard" },
    "Other compositionend [1]",
  );
  await waitFor(() => isProjectQuiet(project), "other Worker");
  const later = await routerSendTicket(
    project,
    id,
    { kind: "start", title: "Later" },
    "Later compositionend [1]",
  );
  await waitFor(() => isProjectQuiet(project), "second experiment");
  await saveReport(project, id, later.workerId);
  assert.equal(await compactTicketWorker(project, workerId), true);
  const reopened = await f.restart();
  const { results } = await inspect(
    reopened,
    id,
    "ticket",
    call("history", { action: "search", workerId, query: "compositionend [1]" }),
    call("history", { action: "read", workerId, from: 1, to: 99999 }),
    call("history", { action: "read", workerId, from: log.id, to: log.id }),
    call("history", { action: "read", workerId: later.workerId }),
  );
  for (const result of results) assert.equal(result.error, false, result.text);
  const [search, first, excerpt, third] = results.map((r) => r.text);
  assert.ok(search && first && excerpt && third);
  assert.match(search, new RegExp(`${workerId}`));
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
});

test("an independent Worker can only read its own history, even after compaction", async (t) => {
  const { responses, inspect } = inspector();
  const f = await openTestProject({ responses });
  t.after(() => f.close());
  const p = f.project;
  const first = await startTicket(p, {
    title: "Original",
    workerTitle: "Peer title",
    prompt: "Peer experiment",
  });
  const { id } = first;
  await waitFor(() => isProjectQuiet(p), "original");
  await saveReport(p, id, first.workerId);
  const own = await routerSendTicket(
    p,
    id,
    { kind: "start", title: "Blind", history: "own" },
    "Personal observation.",
  );
  await waitFor(() => isProjectQuiet(p), "independent report");
  await saveReport(p, id, own.workerId);
  assert.equal(await compactTicketWorker(p, own.workerId), true);
  const { results, workerId } = await inspect(
    p,
    id,
    "own",
    call("history", { action: "search", workerId: first.workerId, query: "Peer" }),
    call("history", { action: "read", workerId: first.workerId }),
    call("history", { action: "read", workerId: WorkerId.from(999) }),
    call("history", { action: "read", workerId: own.workerId }),
    call("history", { action: "search", query: "Inspect records" }),
    call("history", { action: "read" }),
  );
  assert.deepEqual(
    results.map((r) => r.error),
    [true, true, true, true, false, false],
  );
  assert.deepEqual(results[0], results[2]);
  assert.deepEqual(results[1], results[2]);
  assert.deepEqual(results[3], results[2]);
  for (const result of results.slice(4)) assert.match(result.text, /Inspect records/);
  const { items } = await p.tickets.entries(id, workerId, { order: "ascending" }, 50);
  assert.doesNotMatch(JSON.stringify(items), /Peer experiment|Peer title|Personal observation/);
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
  const { id, workerId } = await startTicket(p, {
    title: "Focus",
    prompt: "Run experiment one.",
  });
  await waitFor(() => isProjectQuiet(p), "long experiment");
  await saveReport(p, id, workerId);
  const { items } = await p.tickets.entries(id, workerId, { order: "ascending" }, 20);
  const entry = items.find((e) => e.model?.[0]?.role === "toolResult");
  assert.ok(entry);
  const args = { action: "read", workerId, from: entry.id, to: entry.id };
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
    "ticket",
    call("history", { ...args, offset: Number(match[3]) }),
    call("history", { ...args, offset: 999999 }),
  );
  const tail = next.results[0]?.text ?? "";
  assert.ok(next.results[1]?.error);
  assert.match(tail, /🧪 finish/);
  assert.doesNotMatch(tail, /�|offset=/);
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
          {
            stopReason: "toolUse",
          },
        );
      }
      if (last?.role === "toolResult") {
        for (const message of ctx.messages.slice(pages.length ? -1 : -3)) {
          if (message.role === "toolResult") pages.push(messageText(message));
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
  const { id, workerId } = await startTicket(p, {
    title: "Review",
    prompt: "First instruction",
    history: "own",
  });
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

test("report search bounds misses and resumes at the next entry after a hit", async (t) => {
  const { responses, inspect } = inspector();
  const f = await openTestProject({ responses, config: { limits: { maxActiveWorkers: 0 } } });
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
  await waitFor(() => isProjectQuiet(p), "sparse report");
  await saveReport(p, id, workerId);
  const args = { action: "search", workerId, query: "[x]", limit: 1, to: tail.id };
  const search = async (from: number) => {
    const {
      results: [result],
    } = await inspect(p, id, "ticket", call("history", { ...args, from }));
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

test("history rejects invalid ranges and stale or mismatched report references", async (t) => {
  const { responses, inspect } = inspector();
  const f = await openTestProject({ responses });
  t.after(() => f.close());
  const p = f.project;
  const first = await startTicket(p, { title: "First", prompt: "First source" });
  const { id } = first;
  const second = await startTicket(p, { title: "Second", prompt: "Unrelated source" });
  await waitFor(() => isProjectQuiet(p), "both reports");
  await saveReport(p, first.id, first.workerId);
  const invalid = await inspect(
    p,
    id,
    "ticket",
    call("history", { action: "search", query: "source", workerId: second.workerId }),
    call("history", { action: "search", query: "source", limit: 0 }),
    call("history", { action: "search", query: "source", limit: 31 }),
    call("history", { action: "search", query: "source", offset: 0, from: 1 }),
    call("history", { action: "read", limit: 1 }),
  );
  assert.ok(invalid.results.every((r) => r.error));
  assert.doesNotMatch(JSON.stringify(invalid.results), /Unrelated source/);
  const other = await p.tickets.result(second.id, second.workerId);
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
      call("history", { action: "read", workerId: first.workerId }),
      call("history", { action: "search", query: "source", workerId: first.workerId }),
      call("history", { action: "read", workerId: "w-01" }),
      call("history", { action: "read", from: 10, to: 1 }),
      call("history", { action: "search", query: "  " }),
    );
    assert.ok(results.every((r) => r.error));
    assert.match(results[0]?.text ?? "", /History unavailable/);
    assert.doesNotMatch(JSON.stringify(results), /First source|Unrelated source/);
  }
});
