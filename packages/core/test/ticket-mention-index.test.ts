import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { AssistantEntry, type DocumentReader, UserEntry } from "@earendil-works/pi-durable";
import { annotationBlock, TicketId } from "@eevee/protocol";
import { NOTICE_ENTRY_KIND } from "../src/docs.ts";
import { listTicketMentions } from "../src/ticket-mentions.ts";
import { openTestProject, routerCreateTicket } from "./project-fixture.ts";

test("sparse ticket history is indexed across pages, tickets and restarts", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { harness, root, tickets } = f.project;
  const first = await routerCreateTicket(f.project, { content: "# First\n" });
  const second = await routerCreateTicket(f.project, { content: "# Second\n" });
  const link = `[First](eevee:${first.id})`;
  const { old, tail } = await harness.commit(async (tx) => {
    const old = await tx.appendEntry(AssistantEntry, root.id, {
      model: [reply(`${link} and [Second](eevee:${second.id})`)],
    });
    for (let i = 0; i < 2005; i++) await tx.appendEntry(root.id, { kind: "test.unrelated" });
    const tail = await tx.appendEntry(root.id, { kind: NOTICE_ENTRY_KIND, model: [reply(link)] });
    return { old, tail };
  }, context);
  const page = await tickets.mentions(first.id);
  assert.deepEqual(
    page.mentions.map((m) => m.entryId),
    [old.id],
  );
  assert.equal(page.more, false);

  const reopened = await f.restart();
  await reopened.settled();
  const scans = t.mock.method(reopened.root, "entries");
  const commits = t.mock.method(reopened.harness, "commit");
  assert.deepEqual(await reopened.tickets.mentions(second.id), page);
  assert.equal(scans.mock.calls.length, 1);
  assert.equal(scans.mock.calls[0]?.arguments[0].minEntryId, tail.id + 1);
  assert.equal(commits.mock.calls.length, 0);

  const newest = await reopened.harness.commit(
    async (tx) => tx.appendEntry(AssistantEntry, root.id, { model: [reply(link)] }),
    context,
  );
  await reopened.settled();
  commits.mock.resetCalls();
  scans.mock.resetCalls();
  const updated = await reopened.tickets.mentions(first.id);
  assert.deepEqual(
    updated.mentions.map((m) => m.entryId),
    [newest.id, old.id],
  );
  assert.equal(commits.mock.calls.length, 0);
  assert.equal(scans.mock.calls.length, 1);
  assert.equal(scans.mock.calls[0]?.arguments[0].minEntryId, newest.id + 1);
});

test("GET mentions query never writes even when entries are not indexed yet", async () => {
  const f = await openTestProject();
  const { harness, root } = f.project;
  const { id } = await routerCreateTicket(f.project, { content: "# Fresh\n" });
  const { projectId } = await f.project.snapshot();
  const entry = await harness.commit(
    (tx) => tx.appendEntry(AssistantEntry, root.id, { model: [reply(`See [Fresh](eevee:${id})`)] }),
    context,
  );
  const readerOnly = { snapshot: harness.snapshot.bind(harness) } as DocumentReader;
  const page = await listTicketMentions(readerOnly, root, projectId, id, {}, context);
  assert.deepEqual(
    page.mentions.map((item) => item.entryId),
    [entry.id],
  );
  await f.close();
});

test("mentions honor the project in absolute references and ignore inline and fenced code", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { harness, root, tickets } = f.project;
  const { projectId } = await f.project.snapshot();
  const { id } = await routerCreateTicket(f.project, { content: "# One\n" });
  const foreign = "p-00000000-0000-4000-8000-000000000002";
  const real = await harness.commit(async (tx) => {
    const append = (text: string) =>
      tx.appendEntry(AssistantEntry, root.id, { model: [reply(text)] });
    await append(`[@${id}](eevee:${foreign}/${id})`);
    await append(`Example: \`@${id}\`\n\n~~~\n@${id}\n~~~`);
    return append(`[Here](eevee:${projectId}/${id})`);
  }, context);
  assert.deepEqual(
    (await tickets.mentions(id)).mentions.map((m) => m.entryId),
    [real.id],
  );
});

test("overlapping reads keep one location per message and never split entry siblings", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { harness, root, tickets } = f.project;
  const { id } = await routerCreateTicket(f.project, { content: "# Overlap\n" });
  const link = `[Overlap](eevee:${id})`;
  const [old, siblings] = await harness.commit(async (tx) => {
    const old = await tx.appendEntry(AssistantEntry, root.id, { model: [reply(link)] });
    const siblings = await tx.appendEntry(AssistantEntry, root.id, {
      model: [
        reply(`${link} ${link}`),
        reply(link, { stopReason: "aborted" }),
        reply(link, { stopReason: "error" }),
        reply(link),
      ],
    });
    return [old, siblings] as const;
  }, context);
  const [one, two] = await Promise.all([
    tickets.mentions(id, { limit: 1 }),
    tickets.mentions(id, { limit: 1 }),
  ]);
  assert.deepEqual(one, two);
  assert.deepEqual(
    one.mentions.map((m) => m.key),
    [`${siblings.id}:3`, `${siblings.id}:0`],
  );
  assert.equal(one.more, true);
  assert.equal(one.nextBefore, siblings.id);
  const next = await tickets.mentions(id, { before: one.nextBefore, limit: 1 });
  assert.deepEqual(
    next.mentions.map((m) => m.key),
    [`${old.id}:0`],
  );
  assert.equal(next.more, false);
  assert.deepEqual((await tickets.mentions(id)).mentions, [...one.mentions, ...next.mentions]);
});

test("user annotation fallbacks stay ticket-specific and repeated sources share a location", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { harness, root, tickets } = f.project;
  const { id } = await routerCreateTicket(f.project, { content: "# Review\n" });
  const annotations = annotationBlock([
    {
      source: { kind: "ticket", ticketId: id, title: "Review" },
      excerpt: "Review",
      feedback: "Fix this",
    },
    {
      source: { kind: "ticket", ticketId: id, title: "Review" },
      excerpt: "Also here",
    },
    {
      source: { kind: "ticket", ticketId: TicketId.from(99), title: "Unrelated" },
      excerpt: "Unrelated",
    },
  ]);
  const entry = await harness.commit(
    (tx) =>
      tx.appendEntry(UserEntry, root.id, {
        model: [
          { role: "user", content: annotations, timestamp: 123 },
          { role: "user", content: `${annotations}\nSee [Review](eevee:${id})`, timestamp: 456 },
        ],
      }),
    context,
  );
  await assert.rejects(tickets.mentions(TicketId.from(99)), { code: "ticket_not_found" });
  const result = await tickets.mentions(id);
  assert.deepEqual(result.mentions, [
    {
      entryId: entry.id,
      conversationId: root.id,
      key: `${entry.id}:1`,
      role: "user",
      excerpt: "See Review",
      at: 456,
    },
    {
      entryId: entry.id,
      conversationId: root.id,
      key: `${entry.id}:0`,
      role: "user",
      excerpt: "Fix this · Also here",
      at: 123,
    },
  ]);
});
