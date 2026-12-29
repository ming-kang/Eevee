import assert from "node:assert/strict";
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
  type ProjectFixture,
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

async function runBatch(
  fixture: ProjectFixture,
  calls: { name: string; args: Record<string, unknown> }[],
  scope?: { ticketId: TicketId; workerId: WorkerId },
) {
  const { project } = fixture;
  await waitFor(() => isProjectQuiet(project), "quiet before batch");
  const convId = scope ? workerConversationId(scope.workerId) : project.root.id;
  const before = await project.harness.commit(
    async (tx) => (await tx.latestEntryId(convId)) ?? 0,
    BACKGROUND_CONTEXT,
  );
  const prompt = `BATCH ${JSON.stringify(calls)}`;
  if (scope)
    await routerSendTicket(
      project,
      scope.ticketId,
      { kind: "send", workerId: scope.workerId },
      prompt,
    );
  else await project.router.send(prompt);
  await waitFor(async () => {
    const page = await project.harness.commit(
      async (tx) =>
        tx.scanEntries(
          { conversationId: convId, minEntryId: (before + 1) as EntryId, order: "ascending" },
          200,
        ),
      BACKGROUND_CONTEXT,
    );
    const results = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((m) => m.role === "toolResult");
    return results.length >= calls.length;
  }, "batch tool results");
  await waitFor(() => isProjectQuiet(project), "quiet after batch");
  const page = await project.harness.commit(
    async (tx) =>
      tx.scanEntries(
        { conversationId: convId, minEntryId: (before + 1) as EntryId, order: "ascending" },
        200,
      ),
    BACKGROUND_CONTEXT,
  );
  const messages = page.items.flatMap((entry) => entry.model ?? []);
  const byCallId = new Map(
    messages
      .filter((m) => m.role === "toolResult")
      .map((m) => [m.toolCallId, { error: Boolean(m.isError), text: contentText(m.content) }]),
  );
  const callIds = messages
    .filter((m) => m.role === "assistant")
    .flatMap((m) => m.content)
    .filter(
      (part): part is import("@earendil-works/pi-ai").ToolCall =>
        part.type === "toolCall" && calls.some((c) => c.name === part.name),
    )
    .map((part) => part.id)
    .slice(0, calls.length);
  assert.equal(callIds.length, calls.length);
  return callIds.map((id) => {
    const found = byCallId.get(id);
    assert.ok(found, `missing result for ${id}`);
    return found;
  });
}

test("Workers cannot read peer Worker summaries or messages on the same or another Ticket even from body links, while own History and Router exact links work", async (t) => {
  const index = memoryHistoryIndex();
  const f = await openTestProject({
    project: { openRouterIndex: () => index },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.includes("BATCH ")) {
        const calls = JSON.parse(text.slice(text.indexOf("BATCH ") + 6)) as {
          name: string;
          args: Record<string, unknown>;
        }[];
        return reply(
          calls.map((c) => call(c.name, c.args as Parameters<typeof call>[1])),
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult") return reply("Batch done.");
      if (text.includes("A1 first task")) return reply("A1 SECRET-A1-OLD findings");
      if (text.includes("A1 follow-up")) return reply("A1 SECRET-A1-NEW follow-up");
      if (text.includes("A2 self task")) return reply("A2 SECRET-A2-SELF reply");
      if (text.includes("B1 task")) return reply("B1 SECRET-B1 findings");
      return reply("Root reply.");
    }, 300),
  });
  t.after(() => f.close());
  const { project } = f;

  await project.router.send("Root anchor message");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const rootEntry = (
    await project.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
  ).items.find((entry) =>
    entry.model?.some((m) => m.role === "user" && messageText(m) === "Root anchor message"),
  );
  assert.ok(rootEntry);

  const a1 = await startTicket(project, {
    title: "A1 work",
    content: "# Ticket A\n\nCurrent conclusion placeholder.\n",
    prompt: "A1 first task",
  });
  const { workerId: a2 } = await routerSendTicket(
    project,
    a1.id,
    { kind: "start", profile: "Balanced", title: "A2 peer" },
    "A2 self task",
  );
  const b1 = await startTicket(project, { title: "B1 work", prompt: "B1 task" });
  await waitFor(() => isProjectQuiet(project), "initial replies");
  await routerSendTicket(project, a1.id, { kind: "send", workerId: a1.workerId }, "A1 follow-up");
  await waitFor(() => isProjectQuiet(project), "A1 second reply");

  const a1Worker = await workerOf(project, a1.id, a1.workerId);
  const a2Worker = await workerOf(project, a1.id, a2);
  const b1Worker = await workerOf(project, b1.id, b1.workerId);
  const m1 = a1Worker.reply?.entryId;
  const bEntry = b1Worker.reply?.entryId;
  assert.ok(m1 && bEntry);

  const a1Conversation = await project.harness.conversation(
    workerConversationId(a1.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(a1Conversation);
  const a1Entries = (
    await a1Conversation.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
  ).items;
  const a1ReplyIds = a1Entries
    .filter((entry) =>
      entry.model?.some((m) => m.role === "assistant" && messageText(m).includes("SECRET-A1")),
    )
    .map((entry) => entry.id);
  assert.equal(a1ReplyIds.length, 2);
  const earlyReplyId = a1ReplyIds[0] as number;
  const latestReplyId = a1ReplyIds[1] as number;
  const a1AssignmentEntryId = a1Entries.find((entry) =>
    entry.model?.some((m) => m.role === "user"),
  )?.id;
  assert.ok(a1AssignmentEntryId);

  const a1SelfOld = await runBatch(
    f,
    [{ name: "read", args: { path: `eevee:${a1.workerId}/m-${earlyReplyId}` } }],
    { ticketId: a1.id, workerId: a1.workerId },
  );
  assert.equal(a1SelfOld[0]?.error, false);
  assert.match(a1SelfOld[0]?.text ?? "", /SECRET-A1-OLD/);

  const bodyLinkUri = `eevee:${a1.workerId}/m-${latestReplyId}`;
  const crossLinkUri = `eevee:${b1.workerId}/m-${bEntry}`;
  const rootLinkUri = `eevee:m-${rootEntry.id}`;
  await project.router.work.edit(a1.id, {
    revision: (await project.tickets.get(a1.id)).revision,
    edits: [
      {
        oldText: "Current conclusion placeholder.",
        newText: `Router verified conclusion. Evidence links for the user: [A1](${bodyLinkUri}) and [B1](${crossLinkUri}) and [root](${rootLinkUri}).`,
      },
    ],
  });

  const a2Scope = { ticketId: a1.id, workerId: a2 };
  const a2Batch = await runBatch(
    f,
    [
      { name: "read", args: { path: `eevee:${a1.id}` } },
      { name: "read", args: { path: `eevee:${a1.workerId}` } },
      { name: "read", args: { path: bodyLinkUri } },
      { name: "read", args: { path: `eevee:${a1.workerId}/m-${earlyReplyId}` } },
      { name: "read", args: { path: `eevee:${a1.workerId}/m-${a1AssignmentEntryId}` } },
      { name: "read", args: { path: `eevee:${b1.workerId}` } },
      { name: "read", args: { path: crossLinkUri } },
      { name: "read", args: { path: rootLinkUri } },
      { name: "read", args: { path: `eevee:${b1.id}` } },
      { name: "history", args: { action: "search", query: "SECRET-A2-SELF" } },
      { name: "history", args: { action: "search", query: "SECRET-A1-NEW" } },
    ],
    a2Scope,
  );
  assert.equal(a2Batch[0]?.error, false);
  assert.match(a2Batch[0]?.text ?? "", /Router verified conclusion/);
  assert.match(a2Batch[0]?.text ?? "", new RegExp(bodyLinkUri));
  for (const result of a2Batch.slice(1, 9)) {
    assert.equal(result?.error, true, result?.text);
  }
  assert.doesNotMatch(
    a2Batch
      .slice(1, 9)
      .map((r) => r?.text)
      .join("\n"),
    /SECRET-/,
  );
  assert.equal(a2Batch[9]?.error, false);
  assert.match(a2Batch[9]?.text ?? "", /SECRET-A2-SELF/);
  assert.equal(a2Batch[10]?.error, false);
  assert.doesNotMatch(a2Batch[10]?.text ?? "", /SECRET-A1-NEW findings|SECRET-A1-NEW follow-up/);

  await routerCloseWorker(project, a1.workerId);
  const closedPeerReads = await runBatch(
    f,
    [
      { name: "read", args: { path: `eevee:${a1.workerId}` } },
      { name: "read", args: { path: bodyLinkUri } },
    ],
    a2Scope,
  );
  for (const result of closedPeerReads) assert.equal(result.error, true);

  const routerReads = await runBatch(f, [
    { name: "read", args: { path: `eevee:${a1.workerId}/m-${earlyReplyId}` } },
    { name: "read", args: { path: bodyLinkUri } },
    { name: "read", args: { path: rootLinkUri } },
    { name: "read", args: { path: `eevee:${a2}/m-${earlyReplyId}` } },
    { name: "read", args: { path: `eevee:${a1.workerId}/m-999999` } },
  ]);
  assert.equal(routerReads[0]?.error, false);
  assert.match(routerReads[0]?.text ?? "", /SECRET-A1-OLD/);
  assert.doesNotMatch(routerReads[0]?.text ?? "", /SECRET-A1-NEW/);
  assert.equal(routerReads[1]?.error, false);
  assert.match(routerReads[1]?.text ?? "", /SECRET-A1-NEW/);
  assert.doesNotMatch(routerReads[1]?.text ?? "", /SECRET-A1-OLD/);
  assert.equal(routerReads[2]?.error, false);
  assert.match(routerReads[2]?.text ?? "", /Root anchor message/);
  for (const stale of routerReads.slice(3)) {
    assert.equal(stale.error, true, stale.text);
    assert.doesNotMatch(stale.text, /SECRET-A1-(OLD|NEW)/);
  }
  assert.equal(a2Worker.id, a2);
});
