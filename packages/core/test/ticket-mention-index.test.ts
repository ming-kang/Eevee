import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type DocumentReader,
  defineDoc,
  defineDocFamily,
  type EntryId,
  UserEntry,
} from "@earendil-works/pi-durable";
import {
  type Annotation,
  annotationBlock,
  INPUT_ENTRY_KIND,
  ProjectId,
  parseEeveeRef,
  routerInputData,
  TicketId,
} from "@eevee/protocol";
import { NoticeEntry } from "../src/docs.ts";
import { readRange } from "../src/history/read.ts";
import { listTicketMentions } from "../src/ticket-mentions.ts";
import {
  isProjectQuiet,
  openTestProject,
  routerCreateTicket,
  routerEditTicket,
  waitFor,
} from "./project-fixture.ts";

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
    const tail = await tx.appendEntry(root.id, { kind: NoticeEntry.kind, model: [reply(link)] });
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
  const foreign = ProjectId.parse("p-0123456789");
  const foreignLink = `eevee:${foreign}/${id}`;
  const foreignRef = parseEeveeRef(foreignLink);
  assert.ok(foreignRef?.kind === "ticket");
  assert.equal(foreignRef.projectId, foreign);
  assert.notEqual(foreignRef.projectId, projectId);
  const real = await harness.commit(async (tx) => {
    const append = (text: string) =>
      tx.appendEntry(AssistantEntry, root.id, { model: [reply(text)] });
    await append(`[@${id}](${foreignLink})`);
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

test("eevee.input mentions come from original draft and annotations, not expanded model text", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { project } = f;
  const first = await routerCreateTicket(project, { content: "# First\n" });
  const second = await routerCreateTicket(project, { content: "# Second\n" });
  const third = await routerCreateTicket(project, { content: "# Third\n" });
  const annotations: Annotation[] = [
    {
      source: { kind: "ticket", ticketId: first.id, title: "First", revision: 1 },
      excerpt: "Original line",
      feedback: "Revise here",
    },
  ];
  const text = `On [Second](eevee:${second.id}): revise.`;
  const modelContent = [
    annotationBlock(annotations),
    text,
    `Attached preview mentions [Third](eevee:${third.id}).`,
  ].join("\n\n");
  const sent = await project.router.send(modelContent, {
    original: { text, annotations },
  });
  assert.ok(sent.ok);
  await waitFor(() => isProjectQuiet(project), "first eevee.input settled");

  const fromAnnotation = (await project.tickets.mentions(first.id)).mentions;
  assert.deepEqual(
    fromAnnotation.map((m) => m.role),
    ["user"],
  );
  assert.equal(fromAnnotation[0]?.excerpt, "On Second: revise.");
  assert.deepEqual(
    (await project.tickets.mentions(second.id)).mentions.map((m) => m.key),
    fromAnnotation.map((m) => m.key),
  );
  assert.deepEqual((await project.tickets.mentions(third.id)).mentions, []);

  const noteOnly = await project.router.send(annotationBlock(annotations), {
    original: { text: "", annotations },
  });
  assert.ok(noteOnly.ok);
  await waitFor(
    async () => (await project.tickets.mentions(first.id)).mentions.length === 2,
    "annotation-only eevee.input placed and indexed",
  );
  const afterNote = (await project.tickets.mentions(first.id)).mentions;
  assert.equal(afterNote.length, 2);
  assert.equal(afterNote[0]?.excerpt, "Revise here");
});

test("corrupted eevee.input records are not misidentified from expanded model text", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { harness, root, tickets } = f.project;
  const { id } = await routerCreateTicket(f.project, { content: "# Plain\n" });
  const valid = await harness.commit(async (tx) => {
    await tx.appendEntry(root.id, {
      kind: INPUT_ENTRY_KIND,
      data: { text: 42 },
      model: [
        {
          role: "user",
          content: `Expanded attachment preview [Fake](eevee:${id})`,
          timestamp: 5,
        },
      ],
    });
    await tx.appendEntry(root.id, {
      kind: INPUT_ENTRY_KIND,
      model: [{ role: "user", content: `[Also fake](eevee:${id})`, timestamp: 6 }],
    });
    return tx.appendEntry(AssistantEntry, root.id, {
      model: [reply(`Real link [Plain](eevee:${id})`)],
    });
  }, context);
  await f.project.settled();
  const immediate = await tickets.mentions(id);
  assert.deepEqual(
    immediate.mentions.map((m) => m.entryId),
    [valid.id],
  );
  await f.project.settled();
  const reopened = await f.restart();
  await reopened.settled();
  assert.deepEqual(await reopened.tickets.mentions(id), immediate);
});

test("old-revision quote and related mentions survive restart and root reset with exact source", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { project } = f;
  const created = await routerCreateTicket(project, {
    content: "# Draft\n\nAlpha original sentence.\n",
  });
  assert.equal(created.revision, 1);
  const annotation: Annotation = {
    source: {
      kind: "ticket",
      ticketId: created.id,
      title: "Draft",
      revision: 1,
      context: { before: "Draft\n\n", after: "\nEnd" },
    },
    excerpt: "Alpha original sentence.",
    feedback: "Still needed",
  };
  const sent = await project.router.send(annotationBlock([annotation]), {
    original: { text: "", annotations: [annotation] },
  });
  assert.ok(sent.ok);
  await project.settled();
  const originalMention = (await project.tickets.mentions(created.id)).mentions[0];
  assert.ok(originalMention);
  const originalEntryId = originalMention.entryId;
  assert.equal(originalMention.key, `${originalEntryId}:0`);
  assert.equal(originalMention.conversationId, project.root.id);

  const edited = await routerEditTicket(project, created.id, {
    oldText: "Alpha original sentence.",
    newText: "Beta rewritten sentence.",
  });
  assert.equal(edited.revision, 2);
  assert.ok(!edited.content.includes("Alpha original sentence."));

  const reopened = await f.restart();
  await reopened.settled();
  assert.deepEqual((await reopened.tickets.mentions(created.id)).mentions, [originalMention]);
  const routerView = await reopened.harness.commit(
    (tx) => readRange(tx, `m-${originalEntryId}`, 0, 0),
    context,
  );
  assert.match(routerView.text, /Alpha original sentence\./);
  assert.match(routerView.text, /Still needed/);
  assert.match(routerView.text, /"revision":1/);

  await reopened.root.reset("Fresh context after reset", context);
  await waitFor(() => isProjectQuiet(reopened), "router quiet after reset");
  const postReset = await reopened.harness.commit(
    (tx) =>
      tx.appendEntry(AssistantEntry, reopened.root.id, {
        model: [reply(`Following up on [Draft](eevee:${created.id}) after reset.`)],
      }),
    context,
  );
  const all = await reopened.tickets.mentions(created.id, { limit: 10 });
  assert.deepEqual(
    all.mentions.map((m) => m.entryId),
    [postReset.id, originalEntryId],
  );

  const exact = await reopened.harness.commit(
    (tx) => tx.entry(originalEntryId as EntryId),
    context,
  );
  assert.ok(exact);
  const input = routerInputData(exact);
  assert.deepEqual(input?.annotations, [annotation]);
  assert.equal(input?.text, "");
  const quote = input?.annotations?.[0]?.source;
  assert.ok(quote && quote.kind === "ticket");
  assert.equal(quote.revision, 1);
  assert.equal((await reopened.tickets.get(created.id)).revision, 2);
});

test("rebuilding derived mention index after restart preserves page order without duplicates", async (t) => {
  const MentionCursor = defineDoc<{ through: number }>({
    kind: "eevee.ticket-mention-cursor",
    version: 1,
    scope: "session",
    initial: () => ({ through: 0 }),
    checkpointWhen: () => true,
  });
  const TicketLocations = defineDocFamily<
    { locations: { entryId: number; index: number }[] },
    null
  >({
    kind: "eevee.ticket-mentions",
    version: 1,
    scope: "session",
    family: true,
    initial: () => ({ locations: [] }),
    checkpointWhen: () => true,
  });
  const f = await openTestProject();
  t.after(() => f.close());
  const { harness, root, tickets } = f.project;
  const { id } = await routerCreateTicket(f.project, { content: "# Indexed\n" });
  const link = `[Indexed](eevee:${id})`;
  const first = await harness.commit(
    (tx) => tx.appendEntry(AssistantEntry, root.id, { model: [reply(link)] }),
    context,
  );
  const second = await harness.commit(
    (tx) =>
      tx.appendEntry(UserEntry, root.id, {
        model: [{ role: "user", content: `${link} again`, timestamp: 10 }],
      }),
    context,
  );
  const rest = await harness.commit(async (tx) => {
    const entries = [];
    for (let i = 0; i < 4; i++) {
      entries.push(
        await tx.appendEntry(AssistantEntry, root.id, { model: [reply(`${link} ${i}`)] }),
      );
      await tx.appendEntry(root.id, { kind: "test.unrelated" });
    }
    return entries;
  }, context);
  await f.project.settled();

  const readAllPages = async (source: typeof tickets) => {
    const pages = [];
    let before: number | undefined;
    do {
      const page = await source.mentions(id, { limit: 2, ...(before ? { before } : {}) });
      pages.push(page);
      before = page.more ? page.nextBefore : undefined;
    } while (before !== undefined);
    return pages;
  };
  const baselinePages = await readAllPages(tickets);
  assert.deepEqual(
    baselinePages.flatMap((page) => page.mentions.map((m) => m.entryId)),
    [rest[3]?.id, rest[2]?.id, rest[1]?.id, rest[0]?.id, second.id, first.id],
  );
  assert.equal(baselinePages.length, 3);
  assert.deepEqual(
    baselinePages.map((page) => page.more),
    [true, true, false],
  );

  await harness.commit(async (tx) => {
    await tx.retireDoc(MentionCursor);
    await tx.retireDoc(TicketLocations, id);
  }, context);
  const rebuilt = await f.restart();
  await rebuilt.settled();
  assert.deepEqual(await readAllPages(rebuilt.tickets), baselinePages);

  await rebuilt.harness.commit(async (tx) => {
    await tx.retireDoc(MentionCursor);
  }, context);
  const partial = await f.restart();
  await partial.settled();
  const stored = await partial.harness.snapshot(TicketLocations, id, context);
  assert.ok(stored);
  assert.equal(stored.locations.length, 6);
  assert.deepEqual(await readAllPages(partial.tickets), baselinePages);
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
