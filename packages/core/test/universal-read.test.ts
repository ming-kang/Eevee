import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  contentText,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import type { EntryId } from "@earendil-works/pi-durable";
import type { TicketId, WorkerId } from "@eevee/protocol";
import type { RouterHistoryIndex } from "../src/history/records.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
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

test("role tool surface excludes report and Worker ticket tools and prompts exclude legacy actions", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("ok"), 10) });
  t.after(() => f.close());
  const { project } = f;
  const routerAgent = await project.root.agent(BACKGROUND_CONTEXT);
  const routerTools = routerAgent.tools.map((tool) => tool.name);
  assert.ok(routerTools.includes("ticket"));
  assert.ok(routerTools.includes("worker"));
  assert.ok(routerTools.includes("read"));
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
  for (const name of ["read", "message_router", "history"]) assert.ok(workerTools.includes(name));
  assert.equal(workerTools.includes("ask_router"), false);
  assert.equal(workerTools.includes("ticket"), false);
  assert.equal(workerTools.includes("report"), false);
});

test("universal read enforces message, Worker message, Ticket and file permissions with immutable links", async (t) => {
  const index = memoryHistoryIndex();
  const f = await openTestProject({
    setup: async (dir) => writeFile(join(dir, "notes.txt"), "file one\nfile two\nfile three\n"),
    project: { openRouterIndex: () => index },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.includes("PROBE-READ ")) {
        const args = JSON.parse(text.slice(text.indexOf("PROBE-READ ") + 11)) as Record<
          string,
          unknown
        >[];
        return reply(
          args.map((arg) => call("read", arg as Parameters<typeof call>[1])),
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

  const runRead = async (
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
          part.type === "toolCall" && part.name === "read",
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

  await project.router.send("Root message for link test");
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

  const [routerOld, peerOld, crossOld] = [
    (await runRead([{ path: firstUri }]))[0],
    (await runRead([{ path: firstUri }], peerScope))[0],
    (await runRead([{ path: firstUri }], bScope))[0],
  ];
  assert.equal(routerOld?.error, false);
  assert.match(routerOld?.text ?? "", /A1 original reply\./);
  assert.doesNotMatch(routerOld?.text ?? "", /A1 newer reply\./);
  assert.match(routerOld?.text ?? "", new RegExp(`Worker ${a1.workerId}`));
  assert.equal(peerOld?.error, true);
  assert.doesNotMatch(peerOld?.text ?? "", /A1 original reply\./);
  assert.equal(crossOld?.error, true);

  const peerWorkerSummary = (await runRead([{ path: `eevee:${a1.workerId}` }], peerScope))[0];
  assert.equal(peerWorkerSummary?.error, true);
  assert.doesNotMatch(peerWorkerSummary?.text ?? "", /A1 newer reply\./);

  const [routerWorker, pagedRouterWorker] = await runRead([
    { path: `eevee:${a1.workerId}` },
    { path: `eevee:${a1.workerId}`, offset: 1, limit: 2 },
  ]);
  assert.equal(routerWorker?.error, false);
  assert.match(routerWorker?.text ?? "", new RegExp(`Worker ${a1.workerId} \\[idle\\]`));
  assert.match(routerWorker?.text ?? "", new RegExp(`Link: eevee:${a1.workerId}/m-${m2}`));
  assert.match(routerWorker?.text ?? "", /Latest reply:\nA1 newer reply\./);
  assert.equal(pagedRouterWorker?.error, false);
  assert.ok(pagedRouterWorker?.text.startsWith(`Worker ${a1.workerId} [idle]`));
  assert.doesNotMatch(pagedRouterWorker?.text ?? "", /Latest reply:\n/);

  const [routerRootMsg, workerRootMsg] = [
    (await runRead([{ path: `eevee:m-${rootEntry.id}` }]))[0],
    (await runRead([{ path: `eevee:m-${rootEntry.id}` }], aScope))[0],
  ];
  assert.equal(routerRootMsg?.error, false);
  assert.match(routerRootMsg?.text ?? "", /Root message for link test/);
  assert.equal(workerRootMsg?.error, true);
  assert.match(workerRootMsg?.text ?? "", /can only be read by the Router/);

  const ownTicket = (await runRead([{ path: `eevee:${a1.id}` }], aScope))[0];
  const pagedTicket = (await runRead([{ path: `eevee:${a1.id}`, offset: 3, limit: 2 }], aScope))[0];
  const routerTicket = (await runRead([{ path: `eevee:${a1.id}` }]))[0];
  const crossTicket = (await runRead([{ path: `eevee:${a1.id}` }], bScope))[0];
  assert.equal(ownTicket?.error, false);
  assert.match(ownTicket?.text ?? "", /## Conclusions/);
  assert.doesNotMatch(ownTicket?.text ?? "", /Open Workers: \d+/);
  assert.equal(routerTicket?.error, false);
  assert.match(routerTicket?.text ?? "", /## Conclusions/);
  assert.match(routerTicket?.text ?? "", /Open Workers: 2/);
  assert.match(routerTicket?.text ?? "", /Background tasks: \d+ running, \d+ failed/);
  assert.match(routerTicket?.text ?? "", new RegExp(`Worker ${a1.workerId} \\[idle\\]`));
  assert.equal(pagedTicket?.error, false);
  assert.ok(pagedTicket?.text.startsWith("line alpha 1\nline alpha 2\n"));
  assert.doesNotMatch(pagedTicket?.text ?? "", /line alpha 3/);
  assert.equal(crossTicket?.error, true);

  const fileRead = (await runRead([{ path: "notes.txt", limit: 2 }], aScope))[0];
  assert.equal(fileRead?.error, false);
  assert.match(fileRead?.text ?? "", /file one/);
  assert.doesNotMatch(fileRead?.text ?? "", /file three/);

  const crossWorkerSummary = (await runRead([{ path: `eevee:${a1.workerId}` }], bScope))[0];
  assert.equal(crossWorkerSummary?.error, true);
});
