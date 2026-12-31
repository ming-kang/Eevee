import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  contentText,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import type { EntryId } from "@earendil-works/pi-durable";
import { AssetId, type TicketId, type WorkerId } from "@eevee/protocol";
import { ProjectIndexDoc } from "../src/docs.ts";
import type { RouterHistoryIndex } from "../src/history/records.ts";
import { InputAssetDoc } from "../src/input-assets.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  roots,
  routerCloseWorker,
  routerSendTicket,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

function memoryHistoryIndex(): RouterHistoryIndex {
  let events: import("../src/history/records.ts").RouterHistoryEvent[] = [];
  return {
    position: () => ({ count: events.length, through: events.at(-1)?.entryId ?? 0 }),
    replaceTail: (start, next) => {
      events = [...events.slice(0, start), ...next];
    },
    byEntry: (entryId) => events.filter((event) => event.entryId === entryId),
    following: (id, limit) => events.filter((event) => event.id > id).slice(0, limit),
    calendar: () => [],
    search: () => [],
    treeDays: () => [],
    tree: () => [],
    turns: () => undefined,
    close: () => {},
  };
}

test("asset tools distinguish cancellation, storage failures and a missing original without showing internal paths", async (t) => {
  const assetId = AssetId.from(1);
  const file = {
    kind: "asset" as const,
    assetId,
    name: "note.txt",
    size: 42,
    mimeType: "text/plain",
  };
  const path = `eevee:${assetId}`;
  let code = "";
  const f = await openTestProject({
    project: {
      openAsset: async () => {
        throw Object.assign(new Error("secret/storage/path"), { code });
      },
    },
  });
  t.after(() => f.close());
  const { project, faux } = f;
  await project.harness.commit(async (tx) => {
    const doc = await tx.doc(InputAssetDoc, assetId, null);
    doc.file = file;
    doc.sha256 = "0".repeat(64);
    doc.status = "ready";
  }, BACKGROUND_CONTEXT);
  faux.setResponses([reply("ready")]);
  await project.router.send(async () => ({ content: "notes", files: [file] }), {
    original: { text: "notes", attachments: [file] },
    request: { requestId: "notes", fingerprint: "notes" },
  });
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  for (const [failure, as, pattern] of [
    ["aborted", "content", /cancel/i],
    ["ENOSPC", "path", /disk space/i],
    ["EIO", "path", /storage/i],
    ["file_not_found", "content", /original unavailable/i],
  ] as const) {
    code = failure;
    faux.setResponses([
      reply([call("open", { ref: path, as })], { stopReason: "toolUse" }),
      reply("done"),
    ]);
    await project.router.send("try again");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    const page = await project.root.entries(
      { order: "descending" },
      8,
      undefined,
      BACKGROUND_CONTEXT,
    );
    const result = page.items
      .flatMap((entry) => entry.model ?? [])
      .find((message) => message.role === "toolResult");
    assert.ok(result?.role === "toolResult" && result.isError);
    assert.match(messageText(result), pattern);
    assert.doesNotMatch(messageText(result), /secret/);
    if (failure !== "file_not_found") assert.doesNotMatch(messageText(result), /import it again/);
  }
});

test("role tool surface excludes report and Worker ticket tools and prompts exclude legacy actions", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("ok"), 10) });
  t.after(() => f.close());
  const { project } = f;
  const routerAgent = await project.root.agent(BACKGROUND_CONTEXT);
  const routerTools = routerAgent.tools.map((tool) => tool.name);
  assert.ok(routerTools.includes("ticket"));
  assert.ok(routerTools.includes("worker"));
  assert.ok(routerTools.includes("read"));
  assert.ok(routerTools.includes("open"));
  assert.doesNotMatch(
    routerAgent.tools.find((t) => t.name === "read")?.description ?? "",
    /eevee:/,
  );
  assert.equal(routerTools.includes("report"), false);

  const started = await startTicket(project, { title: "Tool surface", prompt: "Surface task" });
  await waitFor(() => isProjectQuiet(project), "Worker reply");
  const workerConv = await project.harness.conversation(
    workerConversationId(started.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(workerConv);
  const workerAgent = await workerConv.agent(BACKGROUND_CONTEXT);
  const workerTools = workerAgent.tools.map((tool) => tool.name);
  for (const name of ["read", "open", "message_router", "history"])
    assert.ok(workerTools.includes(name));
  assert.equal(workerTools.includes("ask_router"), false);
  assert.equal(workerTools.includes("ticket"), false);
  assert.equal(workerTools.includes("report"), false);
});

test("Router and Workers open the same project references without changing immutable links", async (t) => {
  const index = memoryHistoryIndex();
  const f = await openTestProject({
    config: (dir) => ({ workspaces: roots(dir, join(dir, "second")) }),
    setup: async (dir, workDir) => {
      await mkdir(join(dir, "second"));
      await writeFile(join(workDir, "notes.txt"), "project one\nproject two\nproject three\n");
      await writeFile(join(dir, "notes.txt"), "file one\nfile two\nfile three\n");
      await writeFile(join(dir, "second", "notes.txt"), "second workspace");
      await writeFile(join(dir, "only here.txt"), "one\ntwo\nthree\nfour\n");
    },
    project: { openRouterIndex: () => index },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.includes("PROBE-READ ")) {
        const batch = text.slice(text.indexOf("PROBE-READ ") + 11).split("\n", 1)[0];
        assert.ok(batch);
        const args = JSON.parse(batch) as Record<string, unknown>[];
        return reply(
          args.map((arg) => call("open", arg as Parameters<typeof call>[1])),
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult") return reply("Read batch done.");
      if (text.includes("A1 task") && !text.includes("follow-up"))
        return reply("A1 original reply.");
      if (text.includes("A1 follow-up")) return reply("A1 newer reply.");
      if (text.includes("A2 task")) return reply("A2 peer reply.");
      if (text.includes("B1 task")) return reply("B1 other reply.");
      return reply("Root acknowledged.");
    }, 200),
  });
  t.after(() => f.close());
  const { project } = f;

  const runOpen = async (
    args: Record<string, unknown>[],
    scope?: { ticketId: TicketId; workerId: WorkerId },
  ) => {
    await waitFor(() => isProjectQuiet(project), "quiet before read batch");
    const convId = scope ? workerConversationId(scope.workerId) : project.root.id;
    const readNewEntries = async (after: number) => {
      const page = await project.harness.commit(async (tx) => {
        const result = await tx.scanEntries(
          { conversationId: convId, minEntryId: (after + 1) as EntryId, order: "ascending" },
          200,
        );
        return result.items;
      }, BACKGROUND_CONTEXT);
      return page.filter((entry) => entry.id > after);
    };
    const beforeLatest = await project.harness.commit(
      async (tx) => (await tx.latestEntryId(convId)) ?? 0,
      BACKGROUND_CONTEXT,
    );
    const prompt = `PROBE-READ ${JSON.stringify(args)}`;
    if (scope)
      await routerSendTicket(
        project,
        scope.ticketId,
        { kind: "send", workerId: scope.workerId },
        prompt,
      );
    else await project.router.send(prompt);
    await waitFor(async () => {
      const entries = await readNewEntries(beforeLatest);
      const results = entries
        .flatMap((entry) => entry.model ?? [])
        .filter((m) => m.role === "toolResult");
      return results.length >= args.length;
    }, "read batch results");
    await waitFor(() => isProjectQuiet(project), "quiet after read batch");
    const entries = await readNewEntries(beforeLatest);
    const toolResults = entries
      .flatMap((entry) => entry.model ?? [])
      .filter((m) => m.role === "toolResult");
    const byCallId = new Map(
      toolResults.map((m) => [m.toolCallId, { error: m.isError, text: contentText(m.content) }]),
    );
    const callIds = entries
      .flatMap((entry) => entry.model ?? [])
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.content)
      .filter(
        (part): part is import("@earendil-works/pi-ai").ToolCall =>
          part.type === "toolCall" && part.name === "open",
      )
      .map((part) => part.id)
      .slice(0, args.length);
    assert.equal(callIds.length, args.length);
    assert.equal(byCallId.size, args.length);
    return callIds.map((id) => {
      const found = byCallId.get(id);
      assert.ok(found, `missing read result ${id}`);
      return found;
    });
  };

  await project.router.send("Root message for link test", {
    original: { text: "Original before expansion" },
    request: { requestId: "root-input", fingerprint: "test" },
  });
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const rootEntry = (
    await project.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
  ).items.find((entry) =>
    entry.model?.some((m) => m.role === "user" && messageText(m) === "Root message for link test"),
  );
  assert.ok(rootEntry);

  const ticketAContent =
    "# Alpha Ticket\n\nline alpha 1\nline alpha 2\nline alpha 3\nline alpha 4\nline alpha 5\n";
  const a1 = await startTicket(project, {
    title: "Alpha work",
    content: ticketAContent,
    prompt: "A1 task",
  });
  const { workerId: a2 } = await routerSendTicket(
    project,
    a1.id,
    { kind: "start", profile: "Balanced", title: "Alpha peer" },
    "A2 task",
  );
  const b = await startTicket(project, { title: "Beta work", prompt: "B1 task" });
  await waitFor(() => isProjectQuiet(project), "three Workers replied");

  const a1First = await workerOf(project, a1.id, a1.workerId);
  const m1 = a1First.reply?.entryId;
  assert.ok(m1);
  const firstUri = `eevee:${a1.workerId}/m-${m1}`;

  const edited = await project.router.work.edit(a1.id, {
    revision: (await project.tickets.get(a1.id)).revision,
    edits: [
      {
        oldText: "line alpha 5\n",
        newText: `line alpha 5\n\n## Conclusions\n\n- [A1](${firstUri}) — original alpha findings\n`,
      },
    ],
  });
  assert.ok(edited.content.includes(`(${firstUri})`));

  await routerSendTicket(project, a1.id, { kind: "send", workerId: a1.workerId }, "A1 follow-up");
  await waitFor(() => isProjectQuiet(project), "A1 follow-up reply");
  const a1Later = await workerOf(project, a1.id, a1.workerId);
  const m2 = a1Later.reply?.entryId;
  assert.ok(m2 && m2 !== m1);

  const aScope = { ticketId: a1.id, workerId: a1.workerId };
  const peerScope = { ticketId: a1.id, workerId: a2 };
  const bScope = { ticketId: b.id, workerId: b.workerId };

  const { projectId } = (await project.harness.snapshot(ProjectIndexDoc, BACKGROUND_CONTEXT)) ?? {};
  assert.ok(projectId);
  const workerLink = `eevee:${a1.workerId}`;
  const latestUri = `${workerLink}/m-${m2}`;
  const rootUri = `eevee:m-${rootEntry.id}`;
  const inputUri = "eevee:input/root-input";
  const requests = [
    { ref: firstUri },
    { ref: latestUri },
    { ref: workerLink },
    { ref: workerLink, offset: 1, limit: 2 },
    { ref: rootUri },
    { ref: inputUri },
    { ref: "eevee:guide/genui" },
    { ref: `eevee:${projectId}/${a1.workerId}/m-${m1}` },
    { ref: "eevee:ws-1/only%20here.txt#L2-L3" },
    { ref: `eevee:${projectId}/ws-2/notes.txt` },
    { ref: "eevee:ws-1/notes.txt#L2" },
    { ref: "eevee:ws-1/notes.txt", offset: 3, limit: 1 },
    { ref: "eevee:work/notes.txt", limit: 2 },
  ];
  const router = await runOpen(requests);
  for (const result of router) assert.equal(result.error, false, result.text);
  const [
    old,
    latest,
    summary,
    paged,
    message,
    input,
    guide,
    scoped,
    file,
    second,
    single,
    override,
    plain,
  ] = router;
  assert.match(old?.text ?? "", /A1 original reply\./);
  assert.doesNotMatch(old?.text ?? "", /A1 newer reply\./);
  assert.deepEqual(scoped, old);
  assert.match(latest?.text ?? "", /A1 newer reply\./);
  assert.doesNotMatch(latest?.text ?? "", /A1 original reply\./);
  assert.ok(summary);
  assert.ok(summary.text.includes(`Worker ${a1.workerId} [idle]`));
  assert.ok(summary.text.includes(`Latest reply: ${latestUri}`));
  assert.equal(summary.text.split("A1 newer reply.").length, 2);
  assert.ok(paged);
  assert.ok(paged.text.startsWith(`Worker ${a1.workerId} [idle]`));
  assert.doesNotMatch(paged.text, /Latest reply:/);
  assert.match(message?.text ?? "", /Original before expansion/);
  assert.match(input?.text ?? "", /Original before expansion/);
  assert.match(guide?.text ?? "", /genui/i);
  assert.match(file?.text ?? "", /two\nthree/);
  assert.doesNotMatch(file?.text ?? "", /one|four/);
  assert.match(second?.text ?? "", /second workspace/);
  assert.match(single?.text ?? "", /file two/);
  assert.doesNotMatch(single?.text ?? "", /file one|file three/);
  assert.match(override?.text ?? "", /file three/);
  assert.doesNotMatch(override?.text ?? "", /file two/);
  assert.match(plain?.text ?? "", /project one/);
  assert.doesNotMatch(plain?.text ?? "", /project three/);

  for (const scope of [peerScope, bScope]) assert.deepEqual(await runOpen(requests, scope), router);
  const workerEntries = await project.harness.commit(
    (tx) => tx.scanEntries({ conversationId: workerConversationId(a2), order: "ascending" }, 200),
    BACKGROUND_CONTEXT,
  );
  const internal = workerEntries.items.find((entry) =>
    entry.model?.some((m) => m.role === "toolResult"),
  );
  assert.ok(internal);
  const [privateResult] = await runOpen([{ ref: `eevee:${a2}/m-${internal.id}` }]);
  assert.equal(privateResult?.error, true, "tool receipts are not Worker messages");
  const invalid = [
    `eevee:${a2}/m-${m1}`,
    `${workerLink}/m-999999`,
    `eevee:m-${m1}`,
    "eevee:input/missing",
    `eevee:p-0123456789/${a1.id}`,
    "eevee:p-0123456789/ws-1/notes.txt",
    "eevee:file/notes.txt?workspace=missing",
    "eevee:ws-1/only%20here.txt?diff",
    "eevee:ws-1/only%20here.txt#heading",
    "eevee:ws-1/../notes.txt",
    "eevee:file/notes.txt?workspace=second",
    "eevee:file/notes.txt?workspace=0",
    "eevee:guide/genui?diff",
    "eevee:guide/genui#section",
    `eevee:${a1.id}?unknown=2`,
    `eevee:${a1.id}?revision=1&revision=1`,
    `eevee:${a1.id}?`,
    "notes.txt",
  ].map((path) => ({ ref: path }));
  for (const scope of [undefined, peerScope]) {
    const results = await runOpen(invalid, scope);
    for (const result of results) assert.equal(result.error, true, result.text);
    assert.match(results[4]?.text ?? "", /another project/);
    assert.match(results[5]?.text ?? "", /another project/);
    assert.match(results[7]?.text ?? "", /diffs/i);
    assert.match(results[8]?.text ?? "", /heading/);
  }

  const unsupported = await runOpen([
    { ref: `eevee:${a1.id}?offset=2`, offset: 3 },
    { ref: "eevee:ws-1/notes.txt#L2", offset: 3 },
    ...[workerLink, latestUri, inputUri, rootUri, "eevee:guide/genui", `eevee:${a1.id}`].map(
      (ref) => ({ ref, as: "path" }),
    ),
  ]);
  for (const result of unsupported) assert.ok(result.error, result.text);
  for (const scope of [undefined, aScope, bScope]) {
    const path = `eevee:${a1.id}`;
    const [full, page] = await runOpen([{ ref: path }, { ref: path, offset: 3, limit: 2 }], scope);
    assert.equal(full?.error, false);
    assert.match(full?.text ?? "", /## Conclusions/);
    assert.match(full?.text ?? "", /Open Workers: 2/);
    assert.match(full?.text ?? "", /Background tasks: \d+ running, \d+ failed/);
    assert.ok(page);
    assert.ok(page.text.startsWith("line alpha 1\nline alpha 2\n"));
    assert.doesNotMatch(page.text, /line alpha 3/);
  }
  await routerCloseWorker(project, a1.workerId);
  const [closed, archived] = await runOpen([{ ref: workerLink }, { ref: firstUri }], peerScope);
  assert.equal(closed?.error, false);
  assert.match(closed?.text ?? "", /closed/);
  assert.deepEqual(archived, old);
  const original = "界".repeat(20_000);
  await project.router.send("Long original", {
    original: { text: original },
    request: { requestId: "long", fingerprint: "long" },
  });
  const long = [{ ref: "eevee:input/long" }];
  const [rootLong] = await runOpen(long);
  assert.match(rootLong?.text ?? "", /history read with range=m-/);
  const [workerLong] = await runOpen(long, peerScope);
  assert.match(workerLong?.text ?? "", /Line too long/);
  assert.doesNotMatch(workerLong?.text ?? "", /history read/);
  f.config.update((current) => ({
    ...current,
    genui: false,
    toolPolicy: { router: { history: false } },
  }));
  await project.configApplied();
  const [withoutHistory] = await runOpen(long);
  assert.match(withoutHistory?.text ?? "", /Line too long/);
  assert.doesNotMatch(withoutHistory?.text ?? "", /history read/);
  await project.root.reset(undefined, BACKGROUND_CONTEXT);
  const afterReset = await runOpen(
    [{ ref: rootUri }, { ref: inputUri }, { ref: "eevee:guide/genui" }],
    peerScope,
  );
  for (const result of afterReset) assert.equal(result.error, true, result.text);
  assert.match(afterReset[2]?.text ?? "", /turned off/);
});

test("exact Worker report links open each delivered message instead of its tool receipt or final reply", async (t) => {
  const first = `First report: ${"original ".repeat(24)}unabridged tail`;
  const second = "Revised report: checks passed.";
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.endsWith("Send updates"))
        return reply([call("message_router", { message: first })], { stopReason: "toolUse" });
      if (
        last?.role === "toolResult" &&
        last.toolName === "message_router" &&
        ctx.messages.filter((m) => m.role === "toolResult" && m.toolName === "message_router")
          .length === 1
      )
        return reply([call("message_router", { message: second })], { stopReason: "toolUse" });
      if (last?.role === "user" && text.includes("Open report: ")) {
        const path = text.split("Open report: ").at(-1) ?? "";
        return reply([call("open", { ref: path })], { stopReason: "toolUse" });
      }
      return reply("Final reply.");
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  const { id: ticketId, workerId } = await startTicket(project, {
    title: "Reporter",
    prompt: "Send updates",
  });
  await waitFor(() => isProjectQuiet(project), "reports delivered");
  const { rows } = await project.agents.messages({ kind: "worker", ticketId, workerId });
  const reports = rows.filter((row) => row.kind === "report");
  assert.equal(reports.length, 2);
  for (const [index, report] of reports.entries()) {
    const path = `eevee:${workerId}/m-${report.entryId}`;
    await project.router.send(`Open report: ${path}`);
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    const page = await project.root.entries(
      { order: "descending" },
      12,
      undefined,
      BACKGROUND_CONTEXT,
    );
    const result = page.items
      .flatMap((entry) => entry.model ?? [])
      .find((m) => m.role === "toolResult" && m.toolName === "open");
    assert.ok(result?.role === "toolResult");
    assert.equal(
      messageText(result),
      `Worker ${workerId} · m-${report.entryId}\n\n${index === 0 ? first : second}`,
    );
  }
});
