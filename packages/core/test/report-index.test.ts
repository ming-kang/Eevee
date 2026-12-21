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
  reviewReport,
  routerCreateTicket,
  routerSendTicket,
  routerUpdateTicket,
  waitFor,
} from "./project-fixture.ts";

test("the Router edits a report's index entry, not its source, acceptance or requirements", async (t) => {
  const replies: { text: string; error: boolean }[] = [];
  const fixture = await openTestProject({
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
  const { id } = await routerCreateTicket(p, { title: "Questions", body: "Fix focus and search." });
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
  const focus = await routerSendTicket(p, id, { kind: "start", title: "Focus" }, "Check focus.");
  await waitFor(() => isProjectQuiet(p), "focus report");
  const search = await routerSendTicket(p, id, { kind: "start", title: "Search" }, "Check search.");
  await waitFor(() => isProjectQuiet(p), "search report");
  const original = await p.tickets.result(id, focus.workerId);
  const focusLink = `eevee:${focus.workerId}/report`;
  const searchLink = `eevee:${search.workerId}/report`;
  const overview = await invoke({ action: "list" });
  assert.ok(overview.indexOf(searchLink) < overview.indexOf(focusLink), overview);
  assert.match(overview, /Search/);
  assert.match(overview, /Focus/);
  assert.doesNotMatch(overview, /Original evidence/);
  const describe = {
    action: "describe",
    workerId: focus.workerId,
    description: "Verified in Edge",
  };
  await p.questions.create({ ticketId: id, items: [{ question: "Check focus?" }] });
  const pending = await p.questions.list();
  const before = await p.tickets.get(id);
  await invoke({ ...describe, body: "unexpected edit" }, true);
  await invoke({ ...describe, workerId: "w-0" }, true);
  await invoke({ ...describe, workerId: "w-999999" }, true);
  await invoke({ action: "list", before: "w-999999" }, true);
  await invoke({ ...describe, description: "Two\nlines" }, true);
  assert.deepEqual(await p.tickets.get(id), before);
  await invoke(describe);
  assert.deepEqual(await p.questions.list(), pending);
  const updated = await p.tickets.get(id);
  assert.equal(updated.specVersion, before.specVersion);
  assert.equal(updated.revision, before.revision + 1);
  await invoke(describe);
  await invoke({ ...describe, description: "Stale", expectedRevision: before.revision }, true);
  assert.deepEqual(await p.tickets.get(id), updated);
  const described = (await p.tickets.events(id)).events.find((e) => e.type === "report.described");
  assert.equal(described?.dispatchNo, focus.dispatchNo);
  assert.equal(described?.rev, updated.revision);
  assert.equal(described?.at, updated.updatedAt);
  const earlier = await invoke({ action: "list", before: search.workerId });
  assert.match(earlier, new RegExp(`${focusLink}.*Verified in Edge`));
  assert.ok(!earlier.includes(searchLink));
  assert.doesNotMatch(earlier, /Original evidence/);
  const full = await invoke({ action: "read", workerId: focus.workerId });
  assert.match(full, /Original evidence: focus was preserved/);
  assert.doesNotMatch(full, /search passed/);
  const review = {
    action: "approve",
    workerId: describe.workerId,
    description: describe.description,
  };
  await invoke({ ...review, action: "reject" });
  assert.equal((await p.tickets.result(id, focus.workerId)).accepted, false);
  const receipt = await invoke(review);
  assert.doesNotMatch(receipt, /Fix focus and search/);
  assert.match(receipt, new RegExp(`Awaiting user: ${pending[0]?.id} · Check focus\\?`));
  assert.match(receipt, new RegExp(`Pending review: ${search.workerId}`));
  assert.match(receipt, new RegExp(`revision ${updated.revision + 2}`));
  await invoke(review);
  assert.equal((await p.tickets.get(id)).revision, updated.revision + 2);
  assert.match(await invoke({ action: "list" }), new RegExp(`${focusLink}.*approved`, "i"));
  const finalReceipt = await invoke({
    ...review,
    workerId: search.workerId,
    description: "Search works",
  });
  assert.match(finalReceipt, /Fix focus and search/);
  assert.match(finalReceipt, new RegExp(`Awaiting user: ${pending[0]?.id} · Check focus\\?`));
  assert.match(finalReceipt, new RegExp(`${focusLink}.*approved`, "i"));
  assert.match(finalReceipt, new RegExp(`${searchLink}.*approved`, "i"));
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
    (await p.tickets.events(id)).events
      .filter((e) => e.type === "report.described")
      .map((e) => [e.workerId, e.data.accepted]),
    [
      [focus.workerId, undefined],
      [focus.workerId, false],
      [focus.workerId, true],
      [search.workerId, true],
      [focus.workerId, undefined],
      [focus.workerId, undefined],
    ],
  );
  const reopened = await fixture.restart();
  assert.deepEqual(await reopened.tickets.result(id, focus.workerId), {
    ...original,
    accepted: true,
    description: "Safari not tested",
  });
  assert.equal((await reopened.tickets.result(id, search.workerId)).description, "Search works");
  const page = await reopened.tickets.results(id, { reportsOnly: true, before: 2 });
  assert.equal(page.results[0]?.workerId, focus.workerId);
  assert.equal(page.results[0]?.description, "Safari not tested");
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
  await reviewReport(p, id, first.workerId, true, "Original theory");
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
  assert.ok(
    index.startsWith(`<reportIndex>\n${firstLink} Original theory [approved] [history]`),
    index,
  );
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
  const late = await routerSendTicket(
    p,
    id,
    { kind: "send", workerId: independent.workerId },
    "Inspect.",
  );
  assert.equal(late.reported, true);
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

test("a Worker gets the same twenty newest reports as the Board and can page back by ID", async (t) => {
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
    }, 60),
  });
  t.after(() => fixture.close());
  const p = fixture.project;
  let secondWorkerId = "";
  const { id } = await routerCreateTicket(p, { title: "Long history" });
  const first = await routerSendTicket(p, id, { kind: "start", title: "Author" }, "First.");
  for (let i = 2; i <= 21; i++) {
    await waitFor(() => isProjectQuiet(p), "previous report");
    const sent = await routerSendTicket(
      p,
      id,
      { kind: "start", title: `Author ${i}` },
      `Run ${i}.`,
    );
    if (i === 2) secondWorkerId = sent.workerId;
  }
  await waitFor(() => isProjectQuiet(p), "all reports");
  const page = await p.tickets.results(id, { reportsOnly: true });
  assert.equal(page.more, true);
  assert.equal(page.results.length, 20);
  await routerSendTicket(p, id, { kind: "start", title: "Reader" }, "Open the index.");
  await waitFor(() => isProjectQuiet(p), "index reader");
  assert.deepEqual(
    opening.match(/^eevee:w-\d+\/report/gm)?.map((link) => link.slice(6, -7)),
    page.results.map((row) => row.workerId),
  );
  assert.match(opening, new RegExp(`before=${secondWorkerId}`));
  const [full, list, earlier] = pages;
  assert.ok(full && list && earlier);
  assert.ok(opening.includes(list) && full.includes(list));
  assert.doesNotMatch(opening, new RegExp(`Original text|${first.workerId}/report`));
  assert.match(earlier, new RegExp(`${first.workerId}/report Author`));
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
