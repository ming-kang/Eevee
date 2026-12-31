import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, type Storage } from "@earendil-works/pi-durable";
import { TicketId, WorkerId } from "@eevee/protocol";
import {
  ProjectIndexDoc,
  TicketDoc,
  TicketIndexDoc,
  type TicketRecord,
  WorkerRunDoc,
} from "../src/docs.ts";
import { inspectProjectSession, verifyProjectDataFormat } from "../src/project-session.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { openTestProject, routerSendTicket } from "./project-fixture.ts";

test("the project owner and all indexes share the initial durable commit", async (t) => {
  const fixture = await openTestProject();
  t.after(() => fixture.close());
  await fixture.restart(async (storage) => {
    const documents = await Promise.all(
      [ProjectIndexDoc, TicketIndexDoc].map(async (token) => {
        const record = await storage.findDocument(
          { scope: { kind: "session" }, kind: token.definition.kind },
          "current",
          BACKGROUND_CONTEXT,
        );
        assert.ok(record);
        return record;
      }),
    );
    assert.equal(new Set(documents.map((record) => record.createdAt)).size, 1);
  });
  const { harness } = fixture.project;
  const project = await harness.snapshot(ProjectIndexDoc, BACKGROUND_CONTEXT);
  assert.equal(project?.projectId, (await fixture.project.snapshot()).projectId);
  assert.equal(project?.lastQuestion, 0);
  assert.equal((await harness.snapshot(TicketIndexDoc, BACKGROUND_CONTEXT))?.lastTicket, 0);
  assert.equal((await fixture.project.router.work.create({ content: "# before\n" })).id, "t-1");
  await fixture.restart();
  assert.equal((await fixture.project.router.work.create({ content: "# after\n" })).id, "t-2");
});

for (const fault of [
  "owner",
  "project",
  "tickets",
  "counter",
  "question gap",
  "ticket rollback",
] as const) {
  test(`a damaged ${fault} cannot reset the namespace on direct Core reopen`, async (t) => {
    let verified = 0;
    const fixture = await openTestProject({
      project: {
        onSessionVerified: () => {
          verified++;
        },
      },
    });
    t.after(() => fixture.close());
    if (fault === "ticket rollback")
      await fixture.project.router.work.create({ content: "# Existing\n" });
    await fixture.project.harness.commit(async (tx) => {
      switch (fault) {
        case "owner":
          delete (await tx.doc(ProjectIndexDoc)).projectId;
          break;
        case "project":
          await tx.retireDoc(ProjectIndexDoc);
          break;
        case "tickets":
          await tx.retireDoc(TicketIndexDoc);
          break;
        case "question gap":
          (await tx.doc(ProjectIndexDoc)).lastQuestion = 2;
          break;
        case "ticket rollback":
          (await tx.doc(TicketIndexDoc)).lastTicket = 0;
          break;
        case "counter":
          (await tx.doc(ProjectIndexDoc)).lastQuestion = -1;
          break;
      }
    }, BACKGROUND_CONTEXT);
    await assert.rejects(fixture.restart(), /session ownership|serial counter/);
    assert.equal(verified, 1);
  });
}

const FORMAT_ERROR = /Unsupported Ticket data format[\s\S]*Preserve the original/;

function legacyTicket(ticket: TicketRecord): Record<string, unknown> {
  return {
    id: ticket.id,
    content: ticket.content,
    workers: [],
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
  };
}

async function reopenAttempt(
  fixture: Awaited<ReturnType<typeof openTestProject>>,
): Promise<{ harnessOpens: number; commits: number }> {
  let harnessOpens = 0;
  let commits = 0;
  const originalOpen = Harness.open;
  Harness.open = (async (...args: Parameters<typeof Harness.open>) => {
    harnessOpens++;
    return originalOpen(...args);
  }) as typeof Harness.open;
  const storage = fixture.storage;
  const originalCommit = storage.commit.bind(storage);
  storage.commit = async (...args: Parameters<Storage["commit"]>) => {
    commits++;
    return originalCommit(...args);
  };
  try {
    await assert.rejects(fixture.restart(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, "project_data_unsupported");
      assert.match(error.message, FORMAT_ERROR);
      assert.equal(typeof (error as { detail?: unknown }).detail, "string");
      return true;
    });
  } finally {
    Harness.open = originalOpen;
    storage.commit = originalCommit;
  }
  return { harnessOpens, commits };
}

test("a legacy design Ticket is rejected before Harness.open and leaves storage untouched", async (t) => {
  let verified = 0;
  const fixture = await openTestProject({
    project: {
      onSessionVerified: () => {
        verified++;
      },
    },
  });
  t.after(() => fixture.close());
  const projectId = (await fixture.project.snapshot()).projectId;
  const created = await fixture.project.router.work.create({ content: "# Design\n\nOnly notes." });
  await fixture.project.harness.commit(async (tx) => {
    const doc = await tx.doc(TicketDoc, created.id, null);
    assert.ok(doc.ticket);
    (doc as { ticket?: unknown }).ticket = legacyTicket(doc.ticket);
  }, BACKGROUND_CONTEXT);
  assert.equal(await inspectProjectSession(fixture.storage, projectId, false), "existing");

  const { harnessOpens, commits } = await reopenAttempt(fixture);
  assert.equal(harnessOpens, 0);
  assert.equal(commits, 0);
  assert.equal(verified, 1);
});

for (const field of [
  "content",
  "revision",
  "workerIds",
  "createdAt",
  "contentUpdatedAt",
  "updatedAt",
] as const) {
  test(`a TicketDoc missing current field ${field} is rejected before reopen`, async (t) => {
    const fixture = await openTestProject();
    t.after(() => fixture.close());
    const created = await fixture.project.router.work.create({ content: "# Field check\n" });
    await fixture.project.harness.commit(async (tx) => {
      const doc = await tx.doc(TicketDoc, created.id, null);
      assert.ok(doc.ticket);
      delete (doc.ticket as unknown as Record<string, unknown>)[field];
    }, BACKGROUND_CONTEXT);
    const { harnessOpens, commits } = await reopenAttempt(fixture);
    assert.equal(harnessOpens, 0);
    assert.equal(commits, 0);
  });
}

for (const workerFault of ["missing worker", "missing worker.updatedAt"] as const) {
  test(`a WorkerRunDoc with ${workerFault} is rejected before reopen`, async (t) => {
    const fixture = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
    t.after(() => fixture.close());
    const created = await fixture.project.router.work.create({ content: "# With worker\n" });
    const { workerId } = await routerSendTicket(
      fixture.project,
      created.id,
      { kind: "start", profile: "Balanced", title: "W" },
      "Start work",
    );
    await fixture.project.harness.commit(async (tx) => {
      const run = await tx.doc(WorkerRunDoc, workerConversationId(workerId));
      if (workerFault === "missing worker") delete (run as Record<string, unknown>).worker;
      else if (run.worker) delete (run.worker as unknown as Record<string, unknown>).updatedAt;
    }, BACKGROUND_CONTEXT);
    const { harnessOpens, commits } = await reopenAttempt(fixture);
    assert.equal(harnessOpens, 0);
    assert.equal(commits, 0);
  });
}

test("an unindexed legacy TicketDoc is rejected rather than silently dropped", async (t) => {
  const fixture = await openTestProject();
  t.after(() => fixture.close());
  const created = await fixture.project.router.work.create({ content: "# Unindexed\n" });
  await fixture.project.harness.commit(async (tx) => {
    const doc = await tx.doc(TicketDoc, created.id, null);
    assert.ok(doc.ticket);
    (doc as { ticket?: unknown }).ticket = legacyTicket(doc.ticket);
    const index = await tx.doc(TicketIndexDoc);
    index.openIds = index.openIds.filter((id) => id !== created.id);
  }, BACKGROUND_CONTEXT);
  const { harnessOpens } = await reopenAttempt(fixture);
  assert.equal(harnessOpens, 0);
});

test("verifyProjectDataFormat paginates Ticket docs and never scans history, conversations, or tasks", async (t) => {
  const fixture = await openTestProject();
  t.after(() => fixture.close());
  const now = Date.now();
  await fixture.project.harness.commit(async (tx) => {
    const index = await tx.doc(TicketIndexDoc);
    for (let serial = 1; serial <= 205; serial++) {
      const id = `t-${serial}` as TicketId;
      const doc = await tx.doc(TicketDoc, id, null);
      doc.ticket = {
        id,
        content: `# Bulk ${serial}\n`,
        revision: 1,
        workerIds: [],
        createdAt: now,
        contentUpdatedAt: now,
        updatedAt: now,
      };
      index.openIds.push(id);
    }
    index.lastTicket = 205;
  }, BACKGROUND_CONTEXT);

  const counts = { scanEntries: 0, scanConversations: 0, scanTasks: 0, scanDocuments: 0 };
  const storage = new Proxy(fixture.storage, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in counts) {
        return (...args: never[]) => {
          counts[prop as keyof typeof counts]++;
          const method = Reflect.get(target, prop, target) as (...a: never[]) => unknown;
          return method.apply(target, args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await verifyProjectDataFormat(storage);
  assert.deepEqual(counts, {
    scanEntries: 0,
    scanConversations: 0,
    scanTasks: 0,
    scanDocuments: 3,
  });

  await fixture.project.harness.commit(async (tx) => {
    const doc = await tx.doc(TicketDoc, "t-201" as TicketId, null);
    (doc as { ticket?: unknown }).ticket = { id: "t-201", content: "# Broken\n" };
  }, BACKGROUND_CONTEXT);
  await assert.rejects(verifyProjectDataFormat(storage), FORMAT_ERROR);
});

test("current sessions with workers and deleted tickets reopen cleanly", async (t) => {
  const fixture = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => fixture.close());
  const keep = await fixture.project.router.work.create({ content: "# Keep\n" });
  await routerSendTicket(
    fixture.project,
    keep.id,
    { kind: "start", profile: "Balanced", title: "Worker" },
    "Queued work",
  );
  const removed = await fixture.project.router.work.create({ content: "# Remove\n" });
  await fixture.project.harness.commit(async (tx) => {
    await tx.retireDoc(TicketDoc, removed.id);
    const index = await tx.doc(TicketIndexDoc);
    index.openIds = index.openIds.filter((id) => id !== removed.id);
  }, BACKGROUND_CONTEXT);
  await fixture.restart();
  const list = await fixture.project.tickets.list();
  assert.deepEqual(
    list.map((ticket) => ticket.id),
    [keep.id],
  );
});

test("an index entry whose TicketDoc is missing is rejected before Harness.open", async (t) => {
  const fixture = await openTestProject();
  t.after(() => fixture.close());
  const created = await fixture.project.router.work.create({ content: "# Missing doc\n" });
  await fixture.project.harness.commit(async (tx) => {
    await tx.retireDoc(TicketDoc, created.id);
  }, BACKGROUND_CONTEXT);
  const { harnessOpens } = await reopenAttempt(fixture);
  assert.equal(harnessOpens, 0);
});

for (const fault of [
  "closedAt in openIds",
  "open ticket in closedIds",
  "id in both openIds and closedIds",
] as const) {
  test(`index open/closed mismatch (${fault}) is rejected before Harness.open`, async (t) => {
    const fixture = await openTestProject();
    t.after(() => fixture.close());
    const created = await fixture.project.router.work.create({ content: "# State\n" });
    await fixture.project.harness.commit(async (tx) => {
      const doc = await tx.doc(TicketDoc, created.id, null);
      assert.ok(doc.ticket);
      const index = await tx.doc(TicketIndexDoc);
      if (fault === "closedAt in openIds") {
        doc.ticket.closedAt = Date.now();
      } else if (fault === "open ticket in closedIds") {
        index.openIds = [];
        index.closedIds = [created.id];
      } else {
        index.closedIds = [created.id];
      }
    }, BACKGROUND_CONTEXT);
    const { harnessOpens } = await reopenAttempt(fixture);
    assert.equal(harnessOpens, 0);
  });
}

test("a TicketDoc whose family key differs from ticket.id is rejected before Harness.open", async (t) => {
  const fixture = await openTestProject();
  t.after(() => fixture.close());
  const created = await fixture.project.router.work.create({ content: "# Key\n" });
  await fixture.project.harness.commit(async (tx) => {
    const doc = await tx.doc(TicketDoc, created.id, null);
    assert.ok(doc.ticket);
    doc.ticket.id = TicketId.from(999);
  }, BACKGROUND_CONTEXT);
  const { harnessOpens } = await reopenAttempt(fixture);
  assert.equal(harnessOpens, 0);
});

for (const fault of [
  "missing WorkerRunDoc",
  "duplicate workerIds entry",
  "duplicate workerId across tickets",
  "worker.id mismatch",
  "run.ticketId mismatch",
  "run.ticketId missing",
] as const) {
  test(`worker ownership guard rejects ${fault} before Harness.open`, async (t) => {
    const fixture = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
    t.after(() => fixture.close());
    const first = await fixture.project.router.work.create({ content: "# First\n" });
    const { workerId } = await routerSendTicket(
      fixture.project,
      first.id,
      { kind: "start", profile: "Balanced", title: "W" },
      "Work",
    );
    const conversationId = workerConversationId(workerId);
    await fixture.project.harness.commit(async (tx) => {
      switch (fault) {
        case "missing WorkerRunDoc":
          await tx.retireDoc(WorkerRunDoc, conversationId);
          break;
        case "duplicate workerIds entry": {
          const doc = await tx.doc(TicketDoc, first.id, null);
          doc.ticket?.workerIds.push(workerId);
          break;
        }
        case "duplicate workerId across tickets": {
          const index = await tx.doc(TicketIndexDoc);
          const otherId = index.openIds.find((id) => id !== first.id) ?? TicketId.from(500);
          const other = await tx.doc(TicketDoc, otherId, null);
          other.ticket = {
            id: otherId,
            content: "# Other\n",
            revision: 1,
            workerIds: [workerId],
            createdAt: Date.now(),
            contentUpdatedAt: Date.now(),
            updatedAt: Date.now(),
          };
          if (!index.openIds.includes(otherId)) index.openIds.push(otherId);
          break;
        }
        case "worker.id mismatch": {
          const run = await tx.doc(WorkerRunDoc, conversationId);
          if (run.worker) run.worker.id = WorkerId.from(777777);
          break;
        }
        case "run.ticketId mismatch": {
          const run = await tx.doc(WorkerRunDoc, conversationId);
          run.ticketId = TicketId.from(888);
          break;
        }
        case "run.ticketId missing": {
          const run = await tx.doc(WorkerRunDoc, conversationId);
          delete run.ticketId;
          break;
        }
      }
    }, BACKGROUND_CONTEXT);
    const { harnessOpens } = await reopenAttempt(fixture);
    assert.equal(harnessOpens, 0);
  });
}

test("verifyProjectDataFormat checks over a thousand workers with bounded concurrency", async (t) => {
  const fixture = await openTestProject();
  t.after(() => fixture.close());
  const total = 1_100;
  const now = Date.now();
  const workerIds: WorkerId[] = [];
  await fixture.project.harness.commit(async (tx) => {
    const ticketId = TicketId.from(1);
    const doc = await tx.doc(TicketDoc, ticketId, null);
    const ids: WorkerId[] = [];
    for (let i = 0; i < total; i++) {
      const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const workerId = `w-${Number(conversation.id)}` as WorkerId;
      ids.push(workerId);
      workerIds.push(workerId);
      const run = await tx.doc(WorkerRunDoc, conversation.id);
      run.ticketId = ticketId;
      run.worker = {
        id: workerId,
        title: `W${i}`,
        cwd: "eevee:work/",
        startedAt: now,
        updatedAt: now,
      };
    }
    doc.ticket = {
      id: ticketId,
      content: "# Bulk workers\n",
      revision: 1,
      workerIds: ids,
      createdAt: now,
      contentUpdatedAt: now,
      updatedAt: now,
    };
    const index = await tx.doc(TicketIndexDoc);
    index.openIds = [ticketId];
    index.lastTicket = 1;
  }, BACKGROUND_CONTEXT);

  let inFlight = 0;
  let maxInFlight = 0;
  let workerLookups = 0;
  const storage = new Proxy(fixture.storage, {
    get(target, prop, receiver) {
      if (prop === "findDocument") {
        return async (...args: Parameters<Storage["findDocument"]>) => {
          const [address] = args;
          const isWorkerRun = address.kind === WorkerRunDoc.definition.kind;
          if (isWorkerRun) {
            workerLookups++;
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
          try {
            return await target.findDocument(...args);
          } finally {
            if (isWorkerRun) inFlight--;
          }
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await verifyProjectDataFormat(storage);
  assert.equal(workerLookups, total);
  assert.ok(maxInFlight <= 64, `expected bounded concurrency, saw ${maxInFlight}`);
  assert.ok(workerIds.length === total);
});
