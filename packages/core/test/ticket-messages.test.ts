import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc } from "@earendil-works/pi-durable";
import { TicketWorkerSchema, validateWithSchema } from "@eevee/protocol";
import { RouterDispatchEntry } from "../src/docs.ts";
import type { RouterHistoryEvent, RouterHistoryIndex } from "../src/history/records.ts";
import { messagePreview } from "../src/ticket-messages.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";
import { isRouterCall } from "./task-fixture.ts";

function openRouterIndex(): RouterHistoryIndex {
  let through = 0;
  const events: RouterHistoryEvent[] = [];
  return {
    position: () => ({ through, count: events.length }),
    replaceTail(start, next, last) {
      through = last;
      events.splice(start, events.length, ...next);
    },
    search: ({ source, ownerTicketId, limit, cursor }) => {
      const ordered = events
        .filter((e) => e.source === source && e.ticketId === ownerTicketId)
        .sort((a, b) => b.at - a.at || b.id - a.id);
      const start = cursor === undefined ? 0 : ordered.findIndex((e) => e.id === cursor) + 1;
      return ordered.slice(start, start + limit);
    },
    byEntry: () => [],
    following: () => [],
    calendar: () => [],
    treeDays: () => [],
    tree: () => [],
    turns: () => undefined,
    close: () => {},
  };
}

test("Markdown and code previews fit exactly 160 Unicode code points without splitting emoji", () => {
  const text = "😀".repeat(200);
  const valid = (preview: string) =>
    validateWithSchema(TicketWorkerSchema, {
      id: "w-1",
      title: "Worker",
      cwd: ".",
      activity: "idle",
      startedAt: 1,
      lastMessage: { role: "worker", order: 2, preview },
    }).ok;
  for (const body of [`**${text}**`, `\`\`\`\n${text}\n\`\`\``]) {
    const preview = messagePreview(body);
    assert.equal(Array.from(preview).length, 160);
    assert.ok(preview.isWellFormed());
    assert.ok(valid(preview));
    assert.ok(!valid(`${preview}😀`));
  }
});

test("queued dispatches and guidance keep their send order and invalidate only their Ticket in one millisecond", async (t) => {
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    project: { openRouterIndex },
  });
  t.after(() => f.close());
  const p = f.project;
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const other = await startTicket(p, { title: "Other", prompt: "Unrelated" });
  const { id, workerId } = await startTicket(p, { title: "Original", prompt: "First" });
  const before = (await p.snapshot()).revisions?.tickets;
  assert.ok(before);
  const sent = await routerSendTicket(p, id, { kind: "send", workerId }, "Second");
  assert.equal(sent.ticket.workers[0]?.lastMessage, undefined);
  const after = (await p.snapshot()).revisions?.tickets;
  assert.ok(after);
  assert.notEqual(after[id], before[id]);
  assert.equal(after[other.id], before[other.id]);
  const worker = async () => (await p.tickets.get(id)).workers[0];
  const second = (await worker())?.lastMessage;
  assert.ok(second);
  assert.equal(second.role, "router");
  assert.equal(second.preview, "Second");
  await p.router.work.edit(id, {
    revision: sent.ticket.revision,
    edits: [{ oldText: "Original", newText: "Revised" }],
    guidance: [{ workerId, message: "Third" }],
  });
  const third = (await worker())?.lastMessage;
  assert.ok(third && third.order > second.order);
  assert.equal(third.preview, "Third");
});

test("a winning code-only reply uses one exact answer lookup, never a Worker transcript scan", async (t) => {
  const f = await openTestProject({
    project: { openRouterIndex },
    responses: fauxResponses((ctx) =>
      reply(isRouterCall(ctx) ? "Noted" : "```ts\nconst ok = true;\n```"),
    ),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Code", prompt: "Code only" });
  await waitFor(() => isProjectQuiet(p), "code reply");
  const lookup = t.mock.method(f.storage, "entry");
  const scan = t.mock.method(f.storage, "scanEntries");
  const worker = (await p.tickets.get(id)).workers[0];
  assert.ok(worker?.reply);
  assert.equal(worker.reply.summary, undefined);
  assert.equal(worker.lastMessage?.preview, "const ok = true;");
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(scan.mock.callCount(), 0);
  await p.harness.commit(async (tx) => {
    await tx.appendEntry(RouterDispatchEntry, p.root.id, {
      data: { ticketId: id, workerId, text: "Updated", at: 1 },
    });
  }, BACKGROUND_CONTEXT);
  lookup.mock.resetCalls();
  assert.equal((await p.tickets.get(id)).workers[0]?.lastMessage?.preview, "Updated");
  assert.equal(lookup.mock.callCount(), 0);
});

test("the latest dispatch can be on a later history page and cancellation stops pagination", async (t) => {
  const index = openRouterIndex();
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    project: { openRouterIndex: () => index },
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Clock", prompt: "First" });
  await p.harness.commit(async (tx) => {
    for (let i = 0; i < 130; ++i) {
      await tx.appendEntry(RouterDispatchEntry, p.root.id, {
        data: { ticketId: id, workerId, text: `Update ${i}`, at: 130 - i },
      });
    }
  }, BACKGROUND_CONTEXT);
  const controller = new AbortController();
  const search = index.search;
  index.search = (query) => {
    controller.abort();
    return search(query);
  };
  await assert.rejects(p.tickets.get(id, withAbortSignal(controller.signal, BACKGROUND_CONTEXT)), {
    name: "AbortError",
  });
  index.search = search;
  const ticket = await p.tickets.get(id);
  assert.equal(ticket.workers[0]?.lastMessage?.preview, "Update 129");
});

for (const silent of [false, true]) {
  test(`a delayed Router notice keeps its original send order after ${silent ? "end_turn" : "a newer reply"} and restart`, async (t) => {
    const router = Promise.withResolvers<void>();
    const worker = Promise.withResolvers<void>();
    let waiting = false;
    const f = await openTestProject({
      project: { openRouterIndex },
      responses: fauxResponses(async (ctx) => {
        const last = lastNonSystem(ctx);
        if (isRouterCall(ctx)) {
          await router.promise;
          return reply("Noted");
        }
        if (last?.role === "user" && messageText(last).endsWith("Start"))
          return reply([call("message_router", { message: "Progress" })], {
            stopReason: "toolUse",
          });
        waiting = true;
        await worker.promise;
        return silent
          ? reply([call("end_turn", {})], { stopReason: "toolUse" })
          : reply("Finished");
      }),
    });
    t.after(async () => {
      router.resolve();
      worker.resolve();
      await f.close();
    });
    const p = f.project;
    await p.router.send("Hold");
    const { id } = await startTicket(p, { title: "Activity", prompt: "Start" });
    const current = async () => (await f.project.tickets.get(id)).workers[0];
    await waitFor(() => waiting, "sent report");
    const queued = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
    const order = queued?.items[0]?.id;
    assert.ok(order);
    const progress = { role: "worker", order, preview: "Progress" };
    assert.deepEqual((await current())?.lastMessage, progress);
    worker.resolve();
    await waitFor(async () => (await current())?.activity === "idle", "worker idle");
    const expected = silent
      ? progress
      : { role: "worker", order: (await current())?.reply?.entryId, preview: "Finished" };
    assert.deepEqual((await current())?.lastMessage, expected);
    router.resolve();
    await waitFor(() => isProjectQuiet(p), "delivered");
    assert.deepEqual((await current())?.lastMessage, expected);
    await f.restart();
    assert.deepEqual((await current())?.lastMessage, expected);
  });
}
