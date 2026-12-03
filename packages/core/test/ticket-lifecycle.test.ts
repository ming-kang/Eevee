import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  contentText,
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  AgentDoc,
  type ConversationId,
  InboxDoc,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import type { ProjectState, TicketId } from "@eevee/protocol";
import {
  applyTodoOps,
  createInitialTodos,
  deriveProjectActivitySummary,
  generateTicketId,
  generateTodoId,
  NOTICE_ENTRY_KIND,
  openProject,
  ProjectError,
  type ProjectHandle,
  resolveTicketId,
} from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";

const MODEL_ID = "faux-1";

function lastMessage(context: TranscriptContext): Message | undefined {
  return context.messages.findLast((message) => message.role !== "system");
}

function messageText(message: Message): string {
  if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
    return contentText(message.content);
  }
  return "";
}

async function waitFor(
  check: () => Promise<boolean> | boolean,
  description: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("generateTicketId, generateTodoId, and resolveTicketId handle exact, @mention, prefix, suffix, and ambiguity", () => {
  const seenTickets = new Set<string>();
  const seenTodos = new Set<string>();
  for (let i = 0; i < 20; i += 1) {
    const tid = generateTicketId(seenTickets);
    assert.match(tid, /^ticket-[a-z0-9]{6}$/);
    seenTickets.add(tid);
    const todoId = generateTodoId(seenTodos);
    assert.match(todoId, /^todo-[a-z0-9]{6}$/);
    seenTodos.add(todoId);
  }

  const order: TicketId[] = [
    "ticket-ab1234" as TicketId,
    "ticket-ab5678" as TicketId,
    "ticket-zz9999" as TicketId,
  ];

  assert.deepEqual(resolveTicketId(order, "ticket-ab1234"), {
    kind: "match",
    item: "ticket-ab1234",
  });
  assert.deepEqual(resolveTicketId(order, "@ticket-zz9999"), {
    kind: "match",
    item: "ticket-zz9999",
  });
  assert.deepEqual(resolveTicketId(order, "ab12"), {
    kind: "match",
    item: "ticket-ab1234",
  });
  assert.deepEqual(resolveTicketId(order, "5678"), {
    kind: "match",
    item: "ticket-ab5678",
  });
  assert.equal(resolveTicketId(order, "ab").kind, "ambiguous");
  assert.equal(resolveTicketId(order, "missing").kind, "not_found");
  assert.equal(resolveTicketId(order, "   ").kind, "not_found");
});

test("createInitialTodos and applyTodoOps support add, update, remove, move and reject invalid inputs", () => {
  const initial = createInitialTodos([
    { content: " First step " },
    { content: "Second step", status: "in_progress" },
  ]);
  assert.equal(initial.length, 2);
  assert.match(initial[0]?.id ?? "", /^todo-[a-z0-9]{6}$/);
  assert.equal(initial[0]?.content, "First step");
  assert.equal(initial[0]?.status, "pending");
  assert.equal(initial[1]?.status, "in_progress");

  const firstId = initial[0]?.id;
  const secondId = initial[1]?.id;
  assert.ok(firstId && secondId);

  const afterOps = applyTodoOps(initial, [
    { op: "add", content: "Zero step", index: 0 },
    { op: "update", id: firstId, status: "completed", content: "First done" },
    { op: "move", id: secondId, index: 0 },
    { op: "remove", id: firstId },
  ]);
  assert.equal(afterOps.length, 2);
  assert.equal(afterOps[0]?.id, secondId);
  assert.equal(afterOps[1]?.content, "Zero step");

  assert.throws(
    () => createInitialTodos([{ content: "   " }]),
    (err) => err instanceof ProjectError && err.code === "invalid_todo",
  );
  assert.throws(
    () => applyTodoOps(initial, [{ op: "update", id: "todo-000000", status: "completed" }]),
    (err) => err instanceof ProjectError && err.code === "invalid_todo",
  );
  assert.throws(
    () => applyTodoOps(initial, [{ op: "update", id: firstId }]),
    (err) => err instanceof ProjectError && err.code === "invalid_todo",
  );
  assert.throws(
    () => applyTodoOps(initial, [{ op: "remove", id: "todo-000000" }]),
    (err) => err instanceof ProjectError && err.code === "invalid_todo",
  );
  assert.throws(
    () => applyTodoOps(initial, [{ op: "move", id: "todo-000000", index: 0 }]),
    (err) => err instanceof ProjectError && err.code === "invalid_todo",
  );
});

test("assertReady gate blocks router.send and tickets.start while allowing draft create/edit/delete", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-ready-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("ok")));

  let ready = false;
  const readyChecks: string[] = [];
  let project: ProjectHandle | undefined;
  try {
    project = await openProject(new MemoryStorage(), {
      projectId: "test-project",
      config: createProjectConfigCell({
        workspaces: [dir],
        modelSlots: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
      }),
      models: () => models,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global") },
      assertReady: (target) => {
        readyChecks.push(target);
        if (!ready) {
          throw new ProjectError("not_ready", `${target} is not configured`);
        }
      },
    });

    await assert.rejects(
      project.router.send("hello"),
      (err) => err instanceof ProjectError && err.code === "not_ready",
    );

    const draft = await project.tickets.create({
      title: "Co-created draft",
      body: "Initial spec",
      todos: [{ content: "Step 1" }],
    });
    assert.equal(draft.ticket.status, "draft");
    assert.equal(draft.displayStatus, "draft");
    assert.equal(draft.ticket.revision, 1);

    const edited = await project.tickets.edit(draft.ticket.id, {
      expectedRevision: 1,
      body: "Refined spec",
    });
    assert.equal(edited.ticket.revision, 2);
    assert.equal(edited.ticket.body, "Refined spec");

    await assert.rejects(
      project.tickets.start(draft.ticket.id),
      (err) => err instanceof ProjectError && err.code === "not_ready",
    );

    const afterRejectedStart = await project.tickets.get(draft.ticket.id);
    assert.equal(afterRejectedStart.ticket.status, "draft");
    assert.equal(afterRejectedStart.ticket.execution, undefined);

    const disposable = await project.tickets.create({ title: "Delete me" });
    const deletedId = await project.tickets.delete(disposable.ticket.id);
    assert.equal(deletedId, disposable.ticket.id);

    ready = true;
    await project.router.send("hello now");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    const started = await project.tickets.start(draft.ticket.id);
    assert.equal(started.ticket.status, "open");
    assert.equal(started.ticket.execution?.epoch, 1);
    assert.deepEqual(readyChecks, ["router", "worker", "router", "worker"]);
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("concurrent body edit (expectedRevision) + Worker item-level ticket(todos) + ticket_updated superseding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-edit-todos-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let releaseWorker: (() => void) | undefined;
  let workerEntered = false;
  let workerDone = false;
  let todo1Id = "";
  let todo2Id = "";
  const seenUpdates: string[] = [];

  let project: ProjectHandle | undefined;
  try {
    project = await openProject(new MemoryStorage(), {
      projectId: "test-project",
      config: createProjectConfigCell({
        workspaces: [dir],
        modelSlots: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
      }),
      models: () => models,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global") },
    });

    const brain: FauxResponseFactory = async (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("Initial body v1")) {
          workerEntered = true;
          await new Promise<void>((resolve) => {
            releaseWorker = resolve;
          });
          return fauxAssistantMessage(
            [
              fauxToolCall("ticket", {
                action: "todos",
                ops: [
                  { op: "update", id: todo1Id, status: "completed" },
                  { op: "add", content: "Worker added step" },
                  { op: "move", id: todo2Id, index: 0 },
                ],
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("specification was updated")) {
          seenUpdates.push(text);
          return fauxAssistantMessage([fauxToolCall("ticket", { action: "read" })], {
            stopReason: "toolUse",
          });
        }
        if (text.includes("finished:")) {
          return fauxAssistantMessage("router ack handoff");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "ticket") {
        const text = messageText(last);
        if (text.includes("Updated TODOs")) {
          return fauxAssistantMessage("todos updated");
        }
        if (text.includes("Body v3 final")) {
          workerDone = true;
          return fauxAssistantMessage("worker saw body v3 final");
        }
      }
      return fauxAssistantMessage("ack");
    };
    faux.setResponses(Array.from({ length: 20 }, () => brain));

    const draft = await project.tickets.create({
      title: "Concurrent edit ticket",
      body: "Initial body v1",
      todos: [{ content: "Step A" }, { content: "Step B" }],
    });
    todo1Id = draft.ticket.todos[0]?.id ?? "";
    todo2Id = draft.ticket.todos[1]?.id ?? "";
    assert.ok(todo1Id && todo2Id);

    const started = await project.tickets.start(draft.ticket.id);
    assert.equal(started.ticket.revision, 2);
    const convId = started.ticket.execution?.conversationId as ConversationId;
    assert.ok(convId);

    await waitFor(() => workerEntered, "worker entered model call");

    await assert.rejects(
      project.tickets.edit(draft.ticket.id, { expectedRevision: 1, body: "stale" }),
      (err) => err instanceof ProjectError && err.code === "revision_conflict",
    );

    const edit2 = await project.tickets.edit(draft.ticket.id, {
      expectedRevision: 2,
      body: "Body v2 superseded",
    });
    assert.equal(edit2.ticket.revision, 3);

    const inboxAfterEdit2 = await project.harness.snapshot(InboxDoc, convId, BACKGROUND_CONTEXT);
    const queuedSub1 = inboxAfterEdit2?.items.find(
      (item) => item.mode !== "write" && item.entry?.kind === NOTICE_ENTRY_KIND,
    )?.id as SubmissionId | undefined;
    assert.ok(queuedSub1 !== undefined, "first ticket_updated notice must be queued");

    const edit3 = await project.tickets.edit(draft.ticket.id, {
      expectedRevision: 3,
      body: "Body v3 final",
    });
    assert.equal(edit3.ticket.revision, 4);

    const inboxAfterEdit3 = await project.harness.snapshot(InboxDoc, convId, BACKGROUND_CONTEXT);
    const queuedNoticeItems = (inboxAfterEdit3?.items ?? []).filter(
      (item) => item.mode !== "write" && item.entry?.kind === NOTICE_ENTRY_KIND,
    );
    assert.equal(queuedNoticeItems.length, 1, "only latest ticket_updated notice should remain");
    assert.equal(
      (queuedNoticeItems[0]?.entry?.data as { revision?: number } | undefined)?.revision,
      4,
    );

    const sub1Record = await (
      await project.harness.submission(queuedSub1, BACKGROUND_CONTEXT)
    )?.status(BACKGROUND_CONTEXT);
    assert.equal(sub1Record?.status, "unanswered");
    if (sub1Record?.status === "unanswered") {
      assert.equal(sub1Record.reason, "superseded");
    }

    releaseWorker?.();
    await waitFor(() => workerDone, "worker read updated body v3");

    const workerConv = await project.harness.conversation(convId, BACKGROUND_CONTEXT);
    await workerConv?.waitForIdle(BACKGROUND_CONTEXT);
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    assert.equal(
      seenUpdates.length,
      1,
      "worker must only receive the latest non-superseded notice",
    );
    assert.ok(seenUpdates[0]?.includes("rev 4"));

    const finalView = await project.tickets.get(draft.ticket.id);
    assert.equal(finalView.ticket.body, "Body v3 final", "worker TODO ops must not overwrite body");
    assert.equal(finalView.ticket.revision, 5, "worker TODO ops incremented revision");
    assert.equal(finalView.ticket.todos.length, 3);
    assert.equal(finalView.ticket.todos[0]?.id, todo2Id);
    assert.equal(finalView.ticket.todos[1]?.id, todo1Id);
    assert.equal(finalView.ticket.todos[1]?.status, "completed");
    assert.equal(finalView.ticket.todos[2]?.content, "Worker added step");

    await assert.rejects(
      project.tickets.edit(draft.ticket.id, { expectedRevision: 4, body: "stale after worker" }),
      (err) => err instanceof ProjectError && err.code === "revision_conflict",
    );
  } finally {
    releaseWorker?.();
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("fork creates fresh draft with sourceTicketId and reset todos without resurrecting execution or notices", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-fork-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("done")));

  let project: ProjectHandle | undefined;
  try {
    project = await openProject(new MemoryStorage(), {
      projectId: "test-project",
      config: createProjectConfigCell({
        workspaces: [dir],
        modelSlots: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
        limits: { maxActiveWorkers: 0 },
      }),
      models: () => models,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global") },
    });

    const draft = await project.tickets.create({
      title: "Original feature",
      body: "Detailed spec",
      todos: [
        { content: "Task 1", status: "completed" },
        { content: "Task 2", status: "in_progress" },
      ],
    });
    await assert.rejects(
      project.tickets.fork(draft.ticket.id),
      (err) => err instanceof ProjectError && err.code === "invalid_action",
    );

    await project.tickets.start(draft.ticket.id);
    await assert.rejects(
      project.tickets.fork(draft.ticket.id),
      (err) => err instanceof ProjectError && err.code === "invalid_action",
    );

    const accepted = await project.tickets.accept(draft.ticket.id, { note: "Shipped" });
    assert.equal(accepted.ticket.status, "done");

    const forked = await project.tickets.fork(draft.ticket.id);
    assert.notEqual(forked.ticket.id, draft.ticket.id);
    assert.equal(forked.ticket.status, "draft");
    assert.equal(forked.displayStatus, "draft");
    assert.equal(forked.ticket.revision, 1);
    assert.equal(forked.ticket.sourceTicketId, draft.ticket.id);
    assert.equal(forked.ticket.title, "Original feature");
    assert.equal(forked.ticket.body, "Detailed spec");
    assert.equal(forked.ticket.execution, undefined);
    assert.equal(forked.ticket.note, undefined);
    assert.equal(forked.ticket.closedAt, undefined);
    assert.equal(forked.ticket.todos.length, 2);
    assert.equal(forked.ticket.todos[0]?.status, "pending");
    assert.equal(forked.ticket.todos[1]?.status, "pending");
    assert.notEqual(forked.ticket.todos[0]?.id, draft.ticket.todos[0]?.id);
    assert.notEqual(forked.ticket.todos[1]?.id, draft.ticket.todos[1]?.id);
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("maxActiveWorkers queueing, passive send while queued, profiles/models, ProjectStateFeed, and reopen compaction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-queue-feed-"));
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();
  const faux = fauxProvider({ models: [{ id: MODEL_ID }, { id: "faux-fast" }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let releaseFirst: (() => void) | undefined;
  let firstStarted = false;
  let secondSawQueuedNote = false;
  const states: ProjectState[] = [];

  let project: ProjectHandle | undefined;
  try {
    project = await openProject(storage, {
      projectId: "queue-demo",
      config: createProjectConfigCell({
        workspaces: [dir],
        modelSlots: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
        modelProfiles: {
          profiles: [
            {
              id: "fast",
              description: "Quick model",
              model: { provider: faux.provider.id, modelId: "faux-fast", thinkingLevel: "low" },
            },
          ],
        },
        limits: { maxActiveWorkers: 1 },
      }),
      models: () => models,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global") },
    });

    const unsub = project.subscribeState((state) => states.push(state));

    const brain: FauxResponseFactory = async (context) => {
      const last = lastMessage(context);
      const serialized = JSON.stringify(context.messages);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("first-slot-job")) {
          firstStarted = true;
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return fauxAssistantMessage("first finished");
        }
        if (serialized.includes("second-slot-job")) {
          if (serialized.includes("extra queued note")) {
            secondSawQueuedNote = true;
          }
          return fauxAssistantMessage("second finished");
        }
      }
      return fauxAssistantMessage("router ack");
    };
    faux.setResponses(Array.from({ length: 20 }, () => brain));

    const t1 = await project.tickets.create({ title: "First", body: "first-slot-job" });
    const t2 = await project.tickets.create({ title: "Second", body: "second-slot-job" });

    await assert.rejects(
      project.tickets.start(t2.ticket.id, { profile: "nonexistent" }),
      (err) => err instanceof ProjectError && err.code === "invalid_profile",
    );
    assert.equal((await project.tickets.get(t2.ticket.id)).ticket.status, "draft");

    await project.tickets.start(t1.ticket.id);
    await waitFor(() => firstStarted, "first ticket running");

    const started2 = await project.tickets.start(t2.ticket.id, { profile: "fast" });
    assert.equal(started2.activity, "queued");
    assert.equal(started2.ticket.execution?.profile, "fast");
    assert.equal(started2.ticket.execution?.model?.modelId, "faux-fast");
    assert.equal(started2.ticket.execution?.model?.thinkingLevel, "low");

    const sentQueued = await project.tickets.send(t2.ticket.id, { content: "extra queued note" });
    assert.equal(sentQueued.activity, "queued", "send to queued ticket must stay queued");
    assert.equal(sentQueued.ticket.execution?.epoch, 1);

    const midState = await project.state();
    const summary = deriveProjectActivitySummary(midState);
    assert.equal(summary.projectId, "queue-demo");
    assert.equal(summary.activeTicketCount, 2);
    assert.equal(summary.runningTicketCount, 1);
    assert.equal(summary.pendingInboxCount, 0);
    assert.equal(summary.failedCount, 0);

    releaseFirst?.();
    await waitFor(() => secondSawQueuedNote, "second ticket started and saw passive note");
    await waitFor(
      async () => (await project?.tickets.get(t2.ticket.id))?.activity === "idle",
      "second ticket idle",
    );
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    const closed1 = await project.tickets.accept(t1.ticket.id);
    assert.equal(closed1.ticket.status, "done");

    assert.ok(states.length >= 2);
    for (let i = 1; i < states.length; i += 1) {
      assert.ok((states[i]?.version ?? 0) > (states[i - 1]?.version ?? -1));
    }
    unsub();

    const closedConvId = closed1.ticket.execution?.conversationId as ConversationId;
    const openConvId = started2.ticket.execution?.conversationId as ConversationId;
    const closedCompactionBefore = (
      await project.harness.snapshot(AgentDoc, closedConvId, BACKGROUND_CONTEXT)
    )?.compaction;
    await project.close();

    const reopened = await openProject(storage, {
      projectId: "queue-demo",
      config: createProjectConfigCell({
        workspaces: [dir],
        modelSlots: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
        limits: { workerContextTokens: 40_000 },
      }),
      models: () => models,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global") },
    });
    try {
      const openCompactionAfter = (
        await reopened.harness.snapshot(AgentDoc, openConvId, BACKGROUND_CONTEXT)
      )?.compaction;
      const closedCompactionAfter = (
        await reopened.harness.snapshot(AgentDoc, closedConvId, BACKGROUND_CONTEXT)
      )?.compaction;
      assert.deepEqual(closedCompactionAfter, closedCompactionBefore);
      assert.ok(openCompactionAfter !== undefined);
    } finally {
      await reopened.close();
    }
  } finally {
    releaseFirst?.();
    await project?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
