import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { openProject } from "../src/index.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  waitFor,
} from "./project-fixture.ts";

test("the Router edits a report's index entry, not its source, acceptance or requirements", async (t) => {
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();
  const replies: { text: string; error: boolean }[] = [];
  const fixture = await openTestProject({
    storage,
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.startsWith("Invoke "))
        return reply([call("report", JSON.parse(text.slice(7)))], { stopReason: "toolUse" });
      if (last?.role === "toolResult") replies.push({ text, error: last.isError });
      if (text.endsWith("Check focus.")) return reply("Original evidence: focus was preserved.");
      if (text.endsWith("Check search.")) return reply("Original evidence: search passed.");
      return reply("Noted.");
    }),
  });
  t.after(() => fixture.close());
  const p = fixture.project;
  const { id } = await p.tickets.create({ title: "Inbox", body: "Fix focus and search." });
  const invoke = async (args: Record<string, unknown>, error = false) => {
    const count = replies.length;
    await p.router.send(`Invoke ${JSON.stringify({ ticketId: id, ...args })}`);
    await p.root.waitForIdle(BACKGROUND_CONTEXT);
    assert.equal(replies.length, count + 1);
    const result = replies[count];
    assert.ok(result);
    assert.equal(result.error, error, result.text);
    return result.text;
  };
  await p.tickets.send(id, { kind: "start", title: "Focus" }, "Check focus.");
  await waitFor(() => isProjectQuiet(p), "focus report");
  await p.tickets.send(id, { kind: "start", title: "Search" }, "Check search.");
  await waitFor(() => isProjectQuiet(p), "search report");
  const original = await p.tickets.result(id, 1);
  assert.equal(original.reportId, "R-00001");
  const overview = await invoke({ action: "list" });
  assert.match(overview, /R-00002.*Search[\s\S]*R-00001.*Focus/);
  assert.doesNotMatch(overview, /Original evidence/);
  const describe = {
    action: "describe",
    reportId: "R-00001",
    description: "Verified in Edge",
  };
  await p.inbox.create({ kind: "review", ticketId: id, summary: "Check focus", reportRun: 1 });
  const pending = await p.inbox.list();
  const before = await p.tickets.get(id);
  await invoke({ ...describe, body: "unexpected edit" }, true);
  await invoke({ ...describe, reportId: "R-00000" }, true);
  await invoke({ ...describe, reportId: "R-00009" }, true);
  await invoke({ ...describe, description: "Two\nlines" }, true);
  assert.deepEqual(await p.tickets.get(id), before);
  await invoke(describe);
  assert.deepEqual(await p.inbox.list(), pending);
  const updated = await p.tickets.get(id);
  assert.equal(updated.specVersion, before.specVersion);
  assert.equal(updated.revision, before.revision + 1);
  await invoke(describe);
  await invoke({ ...describe, description: "Stale", expectedRevision: before.revision }, true);
  assert.deepEqual(await p.tickets.get(id), updated);
  const earlier = await invoke({ action: "list", before: "R-00002" });
  assert.match(earlier, /R-00001.*Verified in Edge/);
  assert.doesNotMatch(earlier, /R-00002|Original evidence/);
  const full = await invoke({ action: "read", reportId: "R-00001" });
  assert.match(full, /Original evidence: focus was preserved/);
  assert.doesNotMatch(full, /search passed/);
  const review = {
    action: "approve",
    reportId: describe.reportId,
    description: describe.description,
  };
  await invoke({ ...review, action: "reject" });
  assert.equal((await p.tickets.result(id, 1)).accepted, false);
  const receipt = await invoke(review);
  assert.match(receipt, /Fix focus and search/);
  assert.match(receipt, /Awaiting user: review R-00001.*Check focus/);
  assert.match(receipt, /R-00001.*approved/i);
  assert.match(receipt, /R-00002.*pending/i);
  assert.match(receipt, new RegExp(`revision ${updated.revision + 2}`));
  await invoke(review);
  assert.equal((await p.tickets.get(id)).revision, updated.revision + 2);
  assert.match(await invoke({ action: "list" }), /R-00001.*approved/i);
  await invoke({ ...review, reportId: "R-00002", description: "Search works" });
  const accepted = await p.tickets.update(id, {
    status: "done",
    expectedRevision: (await p.tickets.get(id)).revision,
    acceptance: { runs: [1, 2] },
  });
  await invoke({ ...describe, description: "🧪".repeat(280) });
  await invoke({ ...describe, description: "Safari not tested" });
  const edited = await p.tickets.get(id);
  assert.deepEqual(edited.acceptance, accepted.acceptance);
  assert.equal(edited.status, "done");
  assert.deepEqual(
    (await p.tickets.events(id)).events
      .filter((e) => e.type === "report.described")
      .map((e) => [e.run, e.data.accepted]),
    [
      [1, undefined],
      [1, false],
      [1, true],
      [2, true],
      [1, undefined],
      [1, undefined],
    ],
  );
  await p.close();
  const reopened = await openProject(storage, {
    projectId: "test-project",
    config: fixture.config,
    models: () => fixture.models,
  });
  try {
    assert.deepEqual(await reopened.tickets.result(id, 1), {
      ...original,
      accepted: true,
      description: "Safari not tested",
    });
    assert.equal((await reopened.tickets.result(id, 2)).description, "Search works");
    const page = await reopened.tickets.results(id, { reportsOnly: true, before: 2 });
    assert.equal(page.results[0]?.reportId, "R-00001");
    assert.equal(page.results[0]?.description, "Safari not tested");
    assert.equal(page.results[0]?.preview, undefined);
  } finally {
    await reopened.close();
  }
});

test("the opening index, report list and direct report lookup honor a Worker's history scope", async (t) => {
  const openings: string[] = [];
  const reads: { text: string; error: boolean }[] = [];
  const fixture = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.endsWith("Investigate."))
        return reply("The confidential observation.");
      if (ctx.messages.some((m) => m.role === "user" && messageText(m).endsWith("Fail.")))
        return reply("Unfinished", { stopReason: "length" });
      if (last?.role === "user" && text.endsWith("Inspect.")) {
        openings.push(text);
        return reply(
          [
            call("ticket", { action: "read" }),
            call("report", { action: "list" }),
            call("report", { action: "read", reportId: "R-00001" }),
            call("report", { action: "read", reportId: "R-00002" }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult") {
        for (const msg of ctx.messages.slice(-4)) {
          if (msg.role === "toolResult") reads.push({ text: messageText(msg), error: msg.isError });
        }
      }
      return reply("Finished.");
    }),
  });
  t.after(() => fixture.close());
  const p = fixture.project;
  const { id } = await p.tickets.create({ title: "Shared task", body: "Confirm the result." });
  const run = async (title: string, prompt: string, history: "ticket" | "own" = "ticket") => {
    const receipt = await p.tickets.send(id, { kind: "start", title, history }, prompt);
    await waitFor(() => isProjectQuiet(p), title);
    return receipt;
  };
  await run("Original theory", "Investigate.");
  await run("Failed experiment", "Fail.");
  assert.equal((await p.tickets.result(id, 2)).outcome, "failed");
  assert.equal((await p.tickets.result(id, 2)).reportId, undefined);
  await run("Reviewer", "Inspect.");
  assert.match(openings[0] ?? "", /<reportIndex>\s*R-00001.*Original theory/);
  assert.doesNotMatch(openings[0] ?? "", /confidential|Failed experiment/);
  assert.equal(reads.length, 4);
  for (const result of reads.slice(0, 2)) {
    assert.match(result.text, /R-00001.*Original theory/);
    assert.doesNotMatch(result.text, /confidential|Failed experiment/);
  }
  assert.match(reads[2]?.text ?? "", /confidential observation/);
  assert.ok(reads[3]?.error);
  const independent = await run("Blind check", "Inspect.", "own");
  assert.equal(reads.length, 8);
  assert.doesNotMatch(
    [openings[1], ...reads.slice(4).map((r) => r.text)].join("\n"),
    /Original theory|confidential|Reviewer/,
  );
  assert.ok(reads[6]?.error && reads[7]?.error);
  assert.equal(reads[6]?.text, reads[7]?.text);
  const late = await p.tickets.send(
    id,
    { kind: "send", conversationId: independent.conversationId },
    "Inspect.",
  );
  assert.equal(late.reportId, "R-00004");
  await run("Another blind check", "Inspect.", "own");
  assert.doesNotMatch(reads[9]?.text ?? "", /R-0000|Original theory|Reviewer|Blind check/);
  assert.ok(reads[10]?.error);
  assert.deepEqual(
    (await p.tickets.results(id, { reportsOnly: true, before: 3, limit: 1 })).results.map(
      (r) => r.run,
    ),
    [1],
  );
});

test("a Worker gets the same twenty newest reports as the Board and can page back by ID", async (t) => {
  let opening = "";
  let earlier = "";
  const fixture = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last).endsWith("Open the index.")) {
        opening = messageText(last);
        return reply([call("report", { action: "list", before: "R-00002" })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult") earlier = messageText(last);
      return reply("Original text.");
    }, 60),
  });
  t.after(() => fixture.close());
  const p = fixture.project;
  const { id } = await p.tickets.create({ title: "Long history" });
  await p.tickets.send(id, { kind: "start", title: "Author" }, "First.");
  for (let i = 2; i <= 21; i++) {
    await waitFor(() => isProjectQuiet(p), "previous report");
    await p.tickets.send(id, { kind: "start", title: `Author ${i}` }, `Run ${i}.`);
  }
  await waitFor(() => isProjectQuiet(p), "all reports");
  const page = await p.tickets.results(id, { reportsOnly: true });
  assert.equal(page.more, true);
  assert.equal(page.results.length, 20);
  await p.tickets.send(id, { kind: "start", title: "Reader" }, "Open the index.");
  await waitFor(() => isProjectQuiet(p), "index reader");
  assert.deepEqual(
    opening.match(/^R-\d+/gm),
    page.results.map((row) => row.reportId),
  );
  assert.match(opening, /before=R-00002/);
  assert.doesNotMatch(opening, /Original text|R-00001/);
  assert.match(earlier, /R-00001 Author/);
  assert.doesNotMatch(earlier, /before=|R-00002/);
});

test("independent reviewers cannot see a peer's live progress", async (t) => {
  const gate = Promise.withResolvers<void>();
  const reads: string[] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 2 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.endsWith("Investigate."))
        return reply([call("ticket", { action: "progress", text: "Suspect caching" })], {
          stopReason: "toolUse",
        });
      if (last?.role === "user" && text.endsWith("Read progress."))
        return reply([call("ticket", { action: "read", section: "progress" })], {
          stopReason: "toolUse",
        });
      if (last?.role === "toolResult") {
        if (text.startsWith("Updated.")) await gate.promise;
        else reads.push(text);
      }
      return reply("Noted.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const { id } = await p.tickets.create({ title: "Verify" });
  await p.tickets.send(id, { kind: "start", title: "Cache" }, "Investigate.");
  await waitFor(async () => !!(await p.tickets.get(id)).workers[0]?.progress, "peer progress");
  for (const history of ["ticket", "own"] as const) {
    const { run } = await p.tickets.send(
      id,
      { kind: "start", title: "Review", history },
      "Read progress.",
    );
    await waitFor(
      async () => (await p.tickets.results(id)).results.some((r) => r.run === run),
      history,
    );
  }
  assert.match(reads[0] ?? "", /Cache\nSuspect caching/);
  assert.match(reads[1] ?? "", /Review/);
  assert.doesNotMatch(reads[1] ?? "", /Cache|caching/);
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "peer report");
});
