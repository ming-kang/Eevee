import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  routerUpdateTicket,
  saveReport,
  waitFor,
} from "./project-fixture.ts";

test("the Router saves replies verbatim and edits a saved report's description, not its source, acceptance or requirements", async (t) => {
  const fixture = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.startsWith("Invoke "))
        return reply([call("report", JSON.parse(text.slice(7)))], { stopReason: "toolUse" });
      if (text.endsWith("Check focus.")) return reply("Original evidence: focus was preserved.");
      if (text.endsWith("Check search.")) return reply("Original evidence: search passed.");
      return reply("Noted.");
    }, 300),
  });
  t.after(() => fixture.close());
  const p = fixture.project;
  const { id } = await routerCreateTicket(p, { title: "Questions", body: "Fix focus and search." });
  const reportResults = async () =>
    (await p.router.entries({ order: "ascending" }, 1000, undefined, BACKGROUND_CONTEXT)).items
      .flatMap((entry) => entry.model ?? [])
      .flatMap((message) =>
        message.role === "toolResult" && message.toolName === "report"
          ? [{ text: messageText(message), error: message.isError === true }]
          : [],
      );
  const invoke = async (args: Record<string, unknown>, error = false) => {
    const beforeCount = (await reportResults()).length;
    const input = args.action === "save" ? args : { ticketId: id, ...args };
    await p.router.send(`Invoke ${JSON.stringify(input)}`);
    await p.root.waitForIdle(BACKGROUND_CONTEXT);
    await waitFor(async () => (await reportResults()).length === beforeCount + 1, "report result");
    await waitFor(() => isProjectQuiet(p), "quiet Router");
    const results = await reportResults();
    const result = results.at(-1);
    assert.ok(result);
    assert.equal(result.error, error, result.text);
    return result.text;
  };
  const focus = await routerSendTicket(p, id, { kind: "start", title: "Focus" }, "Check focus.");
  await waitFor(() => isProjectQuiet(p), "focus report");
  const search = await routerSendTicket(p, id, { kind: "start", title: "Search" }, "Check search.");
  await waitFor(() => isProjectQuiet(p), "search report");
  const original = await p.tickets.result(id, focus.workerId);
  assert.ok(original.entryRef);
  const focusReply = `${focus.workerId}:${original.entryRef.entryId}`;
  const searchResult = await p.tickets.result(id, search.workerId);
  assert.ok(searchResult.entryRef);
  const searchReply = `${search.workerId}:${searchResult.entryRef.entryId}`;
  const focusLink = `eevee:${focus.workerId}/report`;
  const searchLink = `eevee:${search.workerId}/report`;
  const focusWorker = (await p.tickets.get(id)).workers[0];
  assert.equal(focusWorker?.status, "review");
  assert.equal(focusWorker?.replySpecVersion, 1);
  assert.equal(focusWorker?.replySummary, "Original evidence: focus was preserved.");
  assert.equal(original.description, undefined);
  assert.equal(await invoke({ action: "list" }), "No reports.");
  assert.match(
    await invoke({ action: "read", workerId: focus.workerId }, true),
    /Report unavailable/,
  );
  assert.match(
    await invoke({ action: "describe", workerId: focus.workerId, description: "Too early" }, true),
    /No saved report/,
  );
  const unsavedRevision = (await p.tickets.get(id)).revision;
  for (const bad of [
    { action: "approve", workerId: focus.workerId, description: "Old" },
    { action: "reject", workerId: focus.workerId, description: "Old" },
    { action: "save", reply: focusReply },
    { action: "save", reply: focusReply, description: "   " },
    { action: "save", reply: focusReply, description: "Two\nlines" },
    { action: "save", reply: focusReply, description: "x", ticketId: id },
    { action: "save", reply: focusReply, description: "x", workerId: focus.workerId },
    { action: "save", reply: focusReply, description: "x", expectedRevision: unsavedRevision },
    { action: "save", reply: "w-0:1", description: "x" },
    { action: "save", reply: `${focus.workerId}:0`, description: "x" },
    { action: "save", reply: `${focus.workerId}:01`, description: "x" },
    {
      action: "save",
      reply: `${focus.workerId}:${original.entryRef.entryId + 1}`,
      description: "x",
    },
    { action: "save", reply: `${search.workerId}:${original.entryRef.entryId}`, description: "x" },
    { action: "save", reply: "w-999999:1", description: "x" },
  ])
    await invoke(bad, true);
  assert.equal((await p.tickets.get(id)).revision, unsavedRevision);
  assert.equal((await p.tickets.result(id, focus.workerId)).description, undefined);

  const compactReceipt = await invoke({
    action: "save",
    reply: focusReply,
    description: "Focus summary",
  });
  assert.match(compactReceipt, new RegExp(`Saved ${focusLink}\\. Assignment ended\\.`));
  assert.doesNotMatch(compactReceipt, /Fix focus and search\./);
  assert.match(compactReceipt, new RegExp(`Awaiting feedback: ${search.workerId}`));
  const savedFocus = await p.tickets.result(id, focus.workerId);
  assert.deepEqual(savedFocus, { ...original, description: "Focus summary" });
  assert.ok(!("accepted" in savedFocus));
  const focusAfterSave = (await p.tickets.get(id)).workers[0];
  assert.equal(focusAfterSave?.status, "reported");
  assert.equal(focusAfterSave?.replySummary, "Focus summary");
  assert.equal(focusAfterSave?.replySpecVersion, 1);
  const partialList = await invoke({ action: "list" });
  assert.match(partialList, new RegExp(`${focusLink} Focus summary`));
  assert.ok(!partialList.includes(searchLink));
  const afterFirstSave = (await p.tickets.get(id)).revision;
  await invoke({ action: "save", reply: focusReply, description: "Focus summary" });
  assert.equal((await p.tickets.get(id)).revision, afterFirstSave);
  await invoke({ action: "save", reply: focusReply, description: "Changed via save" }, true);
  assert.equal((await p.tickets.get(id)).revision, afterFirstSave);

  const pendingQuestion = await p.questions.create({
    ticketId: id,
    items: [{ question: "Check focus?" }],
  });
  const fullReceipt = await invoke({
    action: "save",
    reply: searchReply,
    description: "Search summary",
  });
  assert.match(fullReceipt, /Fix focus and search\./);
  assert.match(fullReceipt, new RegExp(`${focusLink} Focus summary`));
  assert.match(fullReceipt, new RegExp(`${searchLink} Search summary`));
  assert.ok(pendingQuestion.id);

  const overview = await invoke({ action: "list" });
  assert.ok(overview.indexOf(searchLink) < overview.indexOf(focusLink), overview);
  assert.match(overview, /Search summary/);
  assert.match(overview, /Focus summary/);
  assert.doesNotMatch(overview, /Original evidence/);
  const describe = {
    action: "describe",
    workerId: focus.workerId,
    description: "Verified in Edge",
  };
  const pending = await p.questions.list();
  const before = await p.tickets.get(id);
  await invoke({ ...describe, reply: focusReply }, true);
  await invoke({ action: "read", workerId: focus.workerId, description: "unexpected edit" }, true);
  await invoke({ action: "list", workerId: focus.workerId }, true);
  await invoke({ ...describe, workerId: "w-0" }, true);
  await invoke({ ...describe, workerId: "w-999999" }, true);
  await invoke({ action: "list", before: "w-999999" }, true);
  await invoke({ ...describe, description: "Two\nlines" }, true);
  await invoke({ ...describe, description: "🧪".repeat(281) }, true);
  assert.deepEqual(await p.tickets.get(id), before);
  await invoke(describe);
  assert.deepEqual(await p.questions.list(), pending);
  const updated = await p.tickets.get(id);
  assert.equal(updated.specVersion, before.specVersion);
  assert.equal(updated.revision, before.revision + 1);
  const describedWorker = updated.workers.find((worker) => worker.id === focus.workerId);
  assert.equal(describedWorker?.status, "reported");
  assert.equal(describedWorker?.replySummary, "Verified in Edge");
  assert.equal(describedWorker?.replySpecVersion, 1);
  assert.equal(
    (await p.tickets.result(id, focus.workerId)).text,
    "Original evidence: focus was preserved.",
  );
  await invoke(describe);
  assert.equal((await p.tickets.get(id)).revision, updated.revision);
  await invoke({ ...describe, description: "Stale", expectedRevision: before.revision }, true);
  assert.deepEqual(await p.tickets.get(id), updated);
  const describedEvents = (await p.tickets.events(id)).events.filter(
    (e) => e.type === "report.described",
  );
  const described = describedEvents.at(-1);
  assert.equal(described?.type, "report.described");
  assert.equal(described?.dispatchNo, focus.dispatchNo);
  assert.equal(described?.rev, updated.revision);
  assert.equal(described?.at, updated.updatedAt);
  if (described?.type === "report.described")
    assert.deepEqual(described.data, { description: "Verified in Edge", saved: false });
  const earlier = await invoke({ action: "list", before: search.workerId });
  assert.match(earlier, new RegExp(`${focusLink} Verified in Edge`));
  assert.ok(!earlier.includes(searchLink));
  assert.doesNotMatch(earlier, /Original evidence/);
  const full = await invoke({ action: "read", workerId: focus.workerId });
  assert.match(full, /Original evidence: focus was preserved/);
  assert.match(full, /Verified in Edge/);
  assert.doesNotMatch(full, /search passed/);

  const accepted = await routerUpdateTicket(p, id, {
    status: "done",
    expectedRevision: (await p.tickets.get(id)).revision,
    acceptance: { reportWorkers: [focus.workerId, search.workerId] },
  });
  await invoke({ ...describe, description: "🧪".repeat(280) });
  await invoke({ ...describe, description: "Safari not tested" });
  const edited = await p.tickets.get(id);
  assert.deepEqual(edited.acceptance, accepted.acceptance);
  assert.equal(edited.status, "done");
  assert.deepEqual(
    (await p.tickets.events(id)).events.flatMap((e) =>
      e.type === "report.described" ? [[e.workerId, e.data.saved, e.data.description]] : [],
    ),
    [
      [focus.workerId, true, "Focus summary"],
      [search.workerId, true, "Search summary"],
      [focus.workerId, false, "Verified in Edge"],
      [focus.workerId, false, "🧪".repeat(280)],
      [focus.workerId, false, "Safari not tested"],
    ],
  );
  const reopened = await fixture.restart();
  assert.deepEqual(await reopened.tickets.result(id, focus.workerId), {
    ...original,
    description: "Safari not tested",
  });
  assert.equal((await reopened.tickets.result(id, search.workerId)).description, "Search summary");
  assert.equal(
    (await reopened.tickets.result(id, search.workerId)).text,
    "Original evidence: search passed.",
  );
  const page = await reopened.tickets.results(id, { reportsOnly: true, before: 2 });
  assert.equal(page.results[0]?.workerId, focus.workerId);
  assert.equal(page.results[0]?.description, "Safari not tested");
  assert.equal(page.results[0]?.outcome, "review");
  assert.equal(page.results[0]?.preview, undefined);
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
            call("report", { action: "read", workerId: firstWorkerId }),
            call("report", { action: "read", workerId: secondWorkerId }),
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
  let firstWorkerId = "";
  let secondWorkerId = "";
  const { id } = await routerCreateTicket(p, { title: "Shared task", body: "Confirm the result." });
  const run = async (title: string, prompt: string, history: "ticket" | "own" = "ticket") => {
    const receipt = await routerSendTicket(p, id, { kind: "start", title, history }, prompt);
    await waitFor(() => isProjectQuiet(p), title);
    return receipt;
  };
  const first = await run("Original theory", "Investigate.");
  firstWorkerId = first.workerId;
  await saveReport(p, id, first.workerId, "Original theory");
  const accepted = await routerUpdateTicket(p, id, {
    status: "done",
    expectedRevision: (await p.tickets.get(id)).revision,
    acceptance: { reportWorkers: [first.workerId] },
  });
  await routerUpdateTicket(p, id, { status: "draft", expectedRevision: accepted.revision });
  await routerUpdateTicket(p, id, { body: "Recheck the revised result." });
  const failed = await run("Failed experiment", "Fail.");
  secondWorkerId = failed.workerId;
  assert.equal((await p.tickets.result(id, failed.workerId)).outcome, "failed");
  assert.equal((await p.tickets.result(id, failed.workerId)).entryRef, undefined);
  const firstLink = `eevee:${first.workerId}/report`;
  await run("Reviewer", "Inspect.");
  assert.equal(reads.length, 4);
  const index = reads[1]?.text ?? "";
  assert.ok(index.startsWith(`<reportIndex>\n${firstLink} Original theory [history]`), index);
  assert.match(index, /spec v1, current v2 — recheck against the current requirements/);
  for (const text of [openings[0], reads[0]?.text]) {
    assert.equal(text?.match(/<reportIndex>.*?<\/reportIndex>/s)?.[0], index);
    assert.doesNotMatch(text ?? "", /confidential|Failed experiment/);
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
  await saveReport(p, id, independent.workerId, "Blind report");
  const workerCount = (await p.tickets.get(id)).workers.length;
  const late = await routerSendTicket(
    p,
    id,
    { kind: "send", workerId: independent.workerId },
    "Inspect.",
  );
  assert.equal(late.reported, true);
  assert.equal(late.workerId, independent.workerId);
  assert.equal(late.ticket.workers.length, workerCount);
  await run("Another blind check", "Inspect.", "own");
  assert.doesNotMatch(reads[9]?.text ?? "", /eevee:w-|Original theory|Reviewer|Blind check/);
  assert.ok(reads[10]?.error);
  assert.deepEqual(
    (await p.tickets.results(id, { reportsOnly: true, before: 3, limit: 1 })).results.map(
      (r) => r.workerId,
    ),
    [first.workerId],
  );
});

test("a Worker gets the same twenty newest saved reports as the Board and can page back by ID", async (t) => {
  let opening = "";
  const pages: string[] = [];
  const fixture = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last).endsWith("Open the index.")) {
        opening = messageText(last);
        return reply(
          [
            call("ticket", { action: "read" }),
            call("report", { action: "list" }),
            call("report", { action: "list", before: secondWorkerId }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult") {
        for (const msg of ctx.messages.slice(-3)) {
          if (msg.role === "toolResult") pages.push(messageText(msg));
        }
      }
      return reply("Original text.");
    }, 80),
  });
  t.after(() => fixture.close());
  const p = fixture.project;
  let secondWorkerId = "";
  const { id } = await routerCreateTicket(p, { title: "Long history" });
  let firstWorkerId = "";
  for (let i = 1; i <= 21; i++) {
    const sent = await routerSendTicket(
      p,
      id,
      { kind: "start", title: `Author ${i}` },
      `Run ${i}.`,
    );
    if (i === 1) firstWorkerId = sent.workerId;
    if (i === 2) secondWorkerId = sent.workerId;
    await waitFor(() => isProjectQuiet(p), `report ${i}`);
    await saveReport(p, id, sent.workerId, `Saved finding ${i}`);
  }
  const page = await p.tickets.results(id, { reportsOnly: true });
  assert.equal(page.more, true);
  assert.equal(page.results.length, 20);
  assert.deepEqual(
    page.results.map((row) => row.dispatchNo),
    Array.from({ length: 20 }, (_, index) => 21 - index),
  );
  assert.ok(page.results.every((row) => row.outcome === "review" && row.preview === undefined));
  assert.deepEqual(
    (await p.tickets.results(id, { limit: 50 })).results.filter(
      (row) => row.description !== undefined,
    ).length,
    21,
  );
  await routerSendTicket(p, id, { kind: "start", title: "Reader" }, "Open the index.");
  await waitFor(() => isProjectQuiet(p), "index reader");
  assert.deepEqual(
    opening.match(/^eevee:w-\d+\/report/gm)?.map((link) => link.slice(6, -7)),
    page.results.map((row) => row.workerId),
  );
  assert.match(opening, /Saved finding 21/);
  assert.match(opening, new RegExp(`Earlier reports: report list before=${secondWorkerId}`));
  const [full, list, earlier] = pages;
  assert.ok(full && list && earlier);
  assert.ok(opening.includes(list) && full.includes(list));
  assert.doesNotMatch(opening, new RegExp(`Original text|${firstWorkerId}/report`));
  assert.match(earlier, new RegExp(`${firstWorkerId}/report Saved finding 1`));
  assert.doesNotMatch(earlier, new RegExp(`before=|${secondWorkerId}`));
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
  const { id } = await routerCreateTicket(p, { title: "Verify" });
  await routerSendTicket(p, id, { kind: "start", title: "Cache" }, "Investigate.");
  await waitFor(async () => !!(await p.tickets.get(id)).workers[0]?.progress, "peer progress");
  for (const history of ["ticket", "own"] as const) {
    const { workerId } = await routerSendTicket(
      p,
      id,
      { kind: "start", title: "Review", history },
      "Read progress.",
    );
    await waitFor(
      async () => (await p.tickets.results(id)).results.some((r) => r.workerId === workerId),
      history,
    );
  }
  assert.match(reads[0] ?? "", /Cache\nSuspect caching/);
  assert.match(reads[1] ?? "", /Review/);
  assert.doesNotMatch(reads[1] ?? "", /Cache|caching/);
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "peer report");
});
