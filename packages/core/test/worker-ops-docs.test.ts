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
  createRegistry,
  type DocumentReader,
  defineExtension,
  defineTask,
  Harness,
  LiveDoc,
  UserEntry,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  AGENT_EXTENSIONS,
  BASE_EXTENSION,
  listConversationTasks,
  TaskRecordDoc,
  TasksBoardDoc,
} from "@eevee/agent";
import {
  buildWorkerMessageSubmission,
  findWorkerByConversation,
  findWorkerByConversationInTx,
  generateTicketId,
  generateWorkerId,
  killWorkerTask,
  NOTICE_ENTRY_KIND,
  openProject,
  ProjectBoardDoc,
  type ProjectBoardState,
  ProjectError,
  ProjectPump,
  QuestionDoc,
  type QuestionDocState,
  type QuestionId,
  readBoard,
  readQuestions,
  readTickets,
  readWorkers,
  reconfigureRoles,
  resolveTicketId,
  resolveWorkerId,
  resolveWorkerOrTicketTarget,
  resolveWorkerTask,
  sendWorkerMessage,
  TicketDoc,
  type TicketDocState,
  type TicketId,
  type ToolPolicy,
  WorkerDoc,
  type WorkerDocState,
  type WorkerId,
} from "../src/index.ts";

const MODEL_ID = "faux-1";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test("readWorkers, readTickets, and readQuestions read in parallel while preserving order and dropping missing docs", async () => {
  const board: ProjectBoardState = {
    nextQuestionSeq: 5,
    workerOrder: ["worker-111111", "worker-222222", "worker-333333", "worker-444444"],
    ticketOrder: ["ticket-111111", "ticket-222222", "ticket-333333", "ticket-444444"],
    questionOrder: ["q1", "q2", "q3", "q4"],
    pendingStarts: [],
  };

  const w4Started = deferred();
  const t4Started = deferred();
  const q4Started = deferred();

  const workersMap = new Map<WorkerId, WorkerDocState>([
    [
      "worker-111111",
      {
        id: "worker-111111",
        ticketId: "ticket-111111",
        name: "first",
        cwd: "/tmp",
        conversationId: 1 as ConversationId,
        createdAt: 1,
      },
    ],
    [
      "worker-333333",
      {
        id: "worker-333333",
        ticketId: "ticket-333333",
        name: "third",
        cwd: "/tmp",
        conversationId: 1 as ConversationId,
        createdAt: 1,
      },
    ],
    [
      "worker-444444",
      {
        id: "worker-444444",
        ticketId: "ticket-444444",
        name: "fourth",
        cwd: "/tmp",
        conversationId: 1 as ConversationId,
        createdAt: 1,
      },
    ],
  ]);
  const ticketsMap = new Map<TicketId, TicketDocState>([
    [
      "ticket-111111",
      {
        id: "ticket-111111",
        workerId: "worker-111111",
        title: "first",
        body: "",
        todos: [],
        status: "open",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    [
      "ticket-222222",
      {
        id: "ticket-222222",
        workerId: "worker-111111",
        title: "second",
        body: "",
        todos: [],
        status: "open",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    [
      "ticket-444444",
      {
        id: "ticket-444444",
        workerId: "worker-111111",
        title: "fourth",
        body: "",
        todos: [],
        status: "open",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  ]);
  const questionsMap = new Map<QuestionId, QuestionDocState>([
    ["q1", { id: "q1", items: [{ question: "one?" }], askedAt: 1 }],
    ["q3", { id: "q3", items: [{ question: "three?" }], askedAt: 1 }],
    ["q4", { id: "q4", items: [{ question: "four?" }], askedAt: 1 }],
  ]);

  const reader: DocumentReader = {
    snapshot: (async (...args: unknown[]) => {
      const token = args[0];
      if (token === ProjectBoardDoc) return board;
      if (token === WorkerDoc) {
        const id = args[1] as WorkerId;
        if (id === "worker-111111") await w4Started.promise;
        if (id === "worker-444444") w4Started.resolve();
        return workersMap.get(id);
      }
      if (token === TicketDoc) {
        const id = args[1] as TicketId;
        if (id === "ticket-111111") await t4Started.promise;
        if (id === "ticket-444444") t4Started.resolve();
        return ticketsMap.get(id);
      }
      if (token === QuestionDoc) {
        const id = args[1] as QuestionId;
        if (id === "q1") await q4Started.promise;
        if (id === "q4") q4Started.resolve();
        return questionsMap.get(id);
      }
      return undefined;
    }) as DocumentReader["snapshot"],
    snapshotAsOf: (async () => undefined) as DocumentReader["snapshotAsOf"],
  };

  const [workers, tickets, questions] = await Promise.all([
    readWorkers(reader, BACKGROUND_CONTEXT),
    readTickets(reader, BACKGROUND_CONTEXT, board),
    readQuestions(reader, BACKGROUND_CONTEXT),
  ]);

  assert.deepEqual(
    workers.map((worker) => worker.id),
    ["worker-111111", "worker-333333", "worker-444444"],
  );
  assert.deepEqual(
    tickets.map((ticket) => ticket.id),
    ["ticket-111111", "ticket-222222", "ticket-444444"],
  );
  assert.deepEqual(
    questions.map((question) => question.id),
    ["q1", "q3", "q4"],
  );
});

test("ambiguous task ID prefix throws ProjectError('task_ambiguous') across worker task APIs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-ambiguous-task-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let spawnedWorkerId: WorkerId | undefined;
  faux.setResponses([
    () =>
      fauxAssistantMessage(
        [fauxToolCall("worker", { action: "spawn", name: "tasker", prompt: "seed tasks" })],
        { stopReason: "toolUse" },
      ),
    () => fauxAssistantMessage("spawned"),
    () =>
      fauxAssistantMessage(
        [
          fauxToolCall("worker", {
            action: "inspect",
            target: spawnedWorkerId ?? "worker-missing",
            include: "tasks",
            taskId: "1",
          }),
        ],
        { stopReason: "toolUse" },
      ),
    () => fauxAssistantMessage("inspected"),
  ]);

  const project = await openProject(new MemoryStorage(), {
    cwd: dir,
    models,
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
    maxActiveWorkers: 0,
    baseExtensionOptions: { globalDir: join(dir, "no-global") },
  });

  try {
    const sub = await project.send("create worker");
    await sub.wait(BACKGROUND_CONTEXT);

    const workers = await project.workers();
    const w1 = workers[0];
    assert.ok(w1 !== undefined);
    spawnedWorkerId = w1.id;

    await project.harness.commit(async (tx) => {
      const board = await tx.doc(TasksBoardDoc, w1.conversationId);
      board.nextSeq = 11;
      board.order.push("task-1", "task-2", "task-10");
      for (const id of ["task-1", "task-2", "task-10"] as const) {
        const record = await tx.doc(TaskRecordDoc, w1.conversationId, id, null);
        record.id = id;
        record.command = `echo ${id}`;
        record.status = "running";
        record.startedAt = 1;
      }
    }, BACKGROUND_CONTEXT);

    const resolvedExact = await project.resolveWorkerTask(w1.id, "task-1");
    assert.equal(resolvedExact.record.id, "task-1");

    const resolvedUniquePrefix = await resolveWorkerTask(project.harness as Harness, w1.id, "2");
    assert.equal(resolvedUniquePrefix.record.id, "task-2");

    const isAmbiguousError = (error: unknown): boolean =>
      error instanceof ProjectError &&
      error.code === "task_ambiguous" &&
      error.message.includes("task-1") &&
      error.message.includes("task-10");

    await assert.rejects(project.resolveWorkerTask(w1.id, "1"), isAmbiguousError);
    await assert.rejects(resolveWorkerTask(project.harness, w1.id, "1"), isAmbiguousError);
    await assert.rejects(project.readWorkerTaskOutput(w1.id, "1"), isAmbiguousError);
    await assert.rejects(
      project.subscribeWorkerTaskOutput(w1.id, "1", () => {}),
      isAmbiguousError,
    );
    await assert.rejects(project.killWorkerTask(w1.id, "1"), isAmbiguousError);

    await assert.rejects(
      project.readWorkerTaskOutput(w1.id, "missing"),
      (error: unknown) => error instanceof ProjectError && error.code === "task_not_found",
    );
    await assert.rejects(
      project.readWorkerTaskOutput("worker-999999" as WorkerId, "1"),
      (error: unknown) => error instanceof ProjectError && error.code === "worker_not_found",
    );

    const inspectSub = await project.send("inspect ambiguous task");
    await inspectSub.wait(BACKGROUND_CONTEXT);
    const page = await project.root.entries(
      { order: "ascending" },
      100,
      undefined,
      BACKGROUND_CONTEXT,
    );
    const toolResult = page.items
      .map((entry) => entry.model?.[0])
      .findLast((msg) => msg?.role === "toolResult" && msg.toolName === "worker");
    assert.equal(toolResult?.role, "toolResult");
    if (toolResult?.role === "toolResult") {
      assert.equal(toolResult.isError, true);
      const text = contentText(toolResult.content);
      assert.ok(text.includes('Ambiguous task id "1"'));
      assert.ok(text.includes("task-1"));
      assert.ok(text.includes("task-10"));
    }
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("buildWorkerMessageSubmission and findWorkerByConversationInTx unify submission drafting and tx worker lookup", async () => {
  const queued = buildWorkerMessageSubmission({
    queued: true,
    text: "queued note",
    requestId: "req-q",
    timestamp: 1234,
  });
  assert.deepEqual(queued, {
    requestId: "req-q",
    type: "write",
    entry: {
      kind: UserEntry.kind,
      model: [{ role: "user", content: "queued note", timestamp: 1234 }],
    },
  });

  const active = buildWorkerMessageSubmission({
    queued: false,
    text: "steer note",
    whenBusy: "steer",
    onAbort: "keep",
    requestId: "req-a",
  });
  assert.deepEqual(active, {
    requestId: "req-a",
    type: "input",
    content: "steer note",
    whenBusy: "steer",
    onAbort: "keep",
  });

  const defaultActive = buildWorkerMessageSubmission({ queued: false, text: "default note" });
  assert.deepEqual(defaultActive, {
    type: "input",
    content: "default note",
    whenBusy: "followUp",
  });

  const dir = await mkdtemp(join(tmpdir(), "eevee-core-tx-lookup-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    () =>
      fauxAssistantMessage(
        [fauxToolCall("worker", { action: "spawn", name: "lookup", prompt: "hi" })],
        {
          stopReason: "toolUse",
        },
      ),
    () => fauxAssistantMessage("spawned"),
  ]);

  const project = await openProject(new MemoryStorage(), {
    cwd: dir,
    models,
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
    maxActiveWorkers: 0,
    baseExtensionOptions: { globalDir: join(dir, "no-global") },
  });

  try {
    await (await project.send("spawn")).wait(BACKGROUND_CONTEXT);
    const workers = await project.workers();
    const w1 = workers[0];
    assert.ok(w1 !== undefined);

    const [found, missing] = await project.harness.commit(
      async (tx) => [
        await findWorkerByConversationInTx(tx, w1.conversationId),
        await findWorkerByConversationInTx(tx, 999 as ConversationId),
      ],
      BACKGROUND_CONTEXT,
    );
    assert.equal(found?.id, w1.id);
    assert.equal(found?.conversationId, w1.conversationId);
    assert.equal(missing, undefined);
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("killWorkerTask handles active live tasks, non-live durable tasks, non-durable records, and terminal tasks via killConversationTask", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-kill-paths-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  const nonLiveSleepTask = defineTask<{ readonly taskId: string }, { phase: "wait" }, null>({
    name: "test.non-live-sleep",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (_task, runtime, context) => {
        await runtime.sleepUntil(runtime.now() + 60_000, { phase: "wait" }, context);
      },
    },
    abort: async (task, runtime, context) => {
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(TaskRecordDoc, runtime.conversationId, task.input.taskId, null);
        doc.status = "cancelled";
        doc.cancelReason = "user";
        doc.endedAt = runtime.now();
        return { status: "terminal", outcome: { status: "aborted" } } as const;
      }, context);
    },
  });

  const longCmd = "sleep 60";
  const killBrain: FauxResponseFactory = (context) => {
    const last = context.messages.findLast((message) => message.role !== "system");
    if (last?.role === "user") {
      const text = contentText(last.content);
      if (text.includes("spawn")) {
        return fauxAssistantMessage(
          [fauxToolCall("worker", { action: "spawn", name: "killer", prompt: "start-bg" })],
          { stopReason: "toolUse" },
        );
      }
      if (text.includes("start-bg")) {
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: longCmd, background: true })],
          {
            stopReason: "toolUse",
          },
        );
      }
      if (text.includes("cancelled by the user")) {
        return fauxAssistantMessage("noted user cancel");
      }
      if (text.includes("noted user cancel")) {
        return fauxAssistantMessage("router noted");
      }
    }
    if (last?.role === "toolResult") {
      if (last.toolName === "worker") return fauxAssistantMessage("spawned killer");
      if (last.toolName === "bash") return fauxAssistantMessage("started bg");
    }
    throw new Error(`unexpected killWorkerTask context: ${JSON.stringify(context.messages)}`);
  };
  faux.setResponses(Array.from({ length: 12 }, () => killBrain));

  const project = await openProject(new MemoryStorage(), {
    cwd: dir,
    models,
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
    extensions: [defineExtension({ name: "test.non-live-sleep-ext", tasks: [nonLiveSleepTask] })],
    baseExtensionOptions: { globalDir: join(dir, "no-global") },
  });

  try {
    await (await project.send("spawn")).wait(BACKGROUND_CONTEXT);
    const w1 = (await project.workers())[0];
    assert.ok(w1 !== undefined);

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const tasks = await listConversationTasks(
        project.harness,
        w1.conversationId,
        BACKGROUND_CONTEXT,
      );
      const live = await project.harness.snapshot(LiveDoc, w1.conversationId, BACKGROUND_CONTEXT);
      if (tasks[0]?.status === "running" && live?.run === undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const killedLive = await project.killWorkerTask(w1.id, "task-1");
    assert.equal(killedLive.id, "task-1");
    assert.equal(killedLive.status, "cancelled");
    assert.equal(killedLive.cancelReason, "user");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    await assert.rejects(
      project.killWorkerTask(w1.id, "task-1"),
      (error: unknown) => error instanceof ProjectError && error.code === "task_not_running",
    );

    const durableTaskId = await project.harness.commit(async (tx) => {
      const id = await tx.createTask(
        nonLiveSleepTask,
        { taskId: "task-2" },
        {
          ownership: { kind: "conversation" },
          conversationId: w1.conversationId,
          background: true,
        },
      );
      const board = await tx.doc(TasksBoardDoc, w1.conversationId);
      board.nextSeq = 4;
      board.order.push("task-2", "task-3");

      const durableRec = await tx.doc(TaskRecordDoc, w1.conversationId, "task-2", null);
      durableRec.id = "task-2";
      durableRec.durableTaskId = id;
      durableRec.command = "sleep durable";
      durableRec.status = "running";
      durableRec.startedAt = 1;

      const orphanedRec = await tx.doc(TaskRecordDoc, w1.conversationId, "task-3", null);
      orphanedRec.id = "task-3";
      orphanedRec.command = "sleep non-durable";
      orphanedRec.status = "running";
      orphanedRec.startedAt = 1;
      return id;
    }, BACKGROUND_CONTEXT);

    const killedDurable = await killWorkerTask(project.harness, project.tasks, w1.id, "task-2");
    assert.equal(killedDurable.status, "cancelled");
    assert.equal(killedDurable.cancelReason, "user");
    const settled = await project.harness.waitForTask(durableTaskId, BACKGROUND_CONTEXT);
    assert.equal(settled.state.outcome.status, "aborted");

    const killedNonDurable = await killWorkerTask(project.harness, project.tasks, w1.id, "task-3");
    assert.equal(killedNonDurable.status, "cancelled");
    assert.equal(killedNonDurable.cancelReason, "user");
    assert.ok(killedNonDurable.endedAt !== undefined);
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("reconfigureRoles and ProjectPump handle multiple open and closed workers concurrently", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-multi-workers-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  const w1Gate = deferred();
  const w2Gate = deferred();
  const w1Started = deferred();
  const w2Started = deferred();

  const lastUserOrTool = (context: TranscriptContext): Message | undefined =>
    context.messages.findLast((message) => message.role !== "system");

  const textOf = (message: Message): string =>
    message.role === "user" || message.role === "assistant" || message.role === "toolResult"
      ? contentText(message.content)
      : "";

  const brain: FauxResponseFactory = (context) => {
    const last = lastUserOrTool(context);
    if (last?.role === "user") {
      const text = textOf(last);
      if (text.includes("spawn-four")) {
        return fauxAssistantMessage(
          [
            fauxToolCall("worker", { action: "spawn", name: "one", prompt: "run-w1" }),
            fauxToolCall("worker", { action: "spawn", name: "two", prompt: "run-w2" }),
            fauxToolCall("worker", { action: "spawn", name: "three", prompt: "run-w3" }),
            fauxToolCall("worker", { action: "spawn", name: "four", prompt: "run-w4" }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (text.includes("run-w1")) {
        w1Started.resolve();
        return w1Gate.promise.then(() =>
          fauxAssistantMessage("", { stopReason: "error", errorMessage: "w1-boom" }),
        );
      }
      if (text.includes("run-w2")) {
        w2Started.resolve();
        return w2Gate.promise.then(() => fauxAssistantMessage("w2-done"));
      }
      if (text.includes("run-w3")) {
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: "w3-boom" });
      }
      if (text.includes("run failed")) {
        return fauxAssistantMessage("router handled worker failure");
      }
      if (text.includes("w2-done")) {
        return fauxAssistantMessage("router handled w2 handoff");
      }
    }
    if (last?.role === "toolResult" && last.toolName === "worker") {
      return fauxAssistantMessage("spawned four");
    }
    return fauxAssistantMessage("ack");
  };
  faux.setResponses(Array.from({ length: 30 }, () => brain));

  let policy: ToolPolicy | undefined;
  const project = await openProject(new MemoryStorage(), {
    cwd: dir,
    models,
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
    maxActiveWorkers: 2,
    settings: { toolExecution: "sequential", retry: { enabled: false } },
    toolPolicy: () => policy,
    baseExtensionOptions: { globalDir: join(dir, "no-global") },
  });

  try {
    await (await project.send("spawn-four")).wait(BACKGROUND_CONTEXT);
    await Promise.all([w1Started.promise, w2Started.promise]);

    const initialWorkers = await project.workers();
    assert.equal(initialWorkers.length, 4);
    const [w1, w2, w3, w4] = initialWorkers;
    assert.ok(w1 && w2 && w3 && w4);
    assert.deepEqual(
      initialWorkers.map((worker) => worker.status),
      ["running", "running", "queued", "queued"],
    );

    await project.harness.commit(async (tx) => {
      const board = await tx.doc(ProjectBoardDoc);
      const kept = board.pendingStarts.filter((start) => start.workerId !== w4.id);
      board.pendingStarts.splice(0, board.pendingStarts.length, ...kept);
      const w4Doc = await tx.doc(WorkerDoc, w4.id, null);
      w4Doc.closedAt = Date.now();
    }, BACKGROUND_CONTEXT);

    policy = { router: { ls: false }, worker: { bash: false, grep: true } };
    await project.reconfigureTools();

    const rootAgent = await project.root.agent(BACKGROUND_CONTEXT);
    assert.equal(
      rootAgent.tools.some((tool) => tool.name === "ls"),
      false,
    );
    for (const worker of [w1, w2, w3]) {
      const conv = await project.harness.conversation(worker.conversationId, BACKGROUND_CONTEXT);
      assert.ok(conv !== undefined);
      const agent = await conv.agent(BACKGROUND_CONTEXT);
      assert.equal(
        agent.tools.some((tool) => tool.name === "bash"),
        false,
      );
      assert.equal(
        agent.tools.some((tool) => tool.name === "grep"),
        true,
      );
    }
    const w4Conv = await project.harness.conversation(w4.conversationId, BACKGROUND_CONTEXT);
    assert.ok(w4Conv !== undefined);
    const w4Agent = await w4Conv.agent(BACKGROUND_CONTEXT);
    assert.equal(
      w4Agent.tools.some((tool) => tool.name === "bash"),
      true,
      "closed worker must not be reconfigured",
    );

    w1Gate.resolve();
    w2Gate.resolve();

    const deadline = Date.now() + 15_000;
    for (;;) {
      const page = await project.root.entries(
        { order: "ascending" },
        200,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const failedNotices = page.items.filter(
        (entry) =>
          entry.kind === NOTICE_ENTRY_KIND &&
          (entry.data as { type?: string } | undefined)?.type === "worker_failed",
      );
      if (failedNotices.length === 2) break;
      assert.ok(Date.now() < deadline, "timed out waiting for w1 and w3 failure notices");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const pump = new ProjectPump(project.harness, {
      maxActiveWorkers: 2,
      context: BACKGROUND_CONTEXT,
    });
    try {
      await pump.reportRunFailures();
    } finally {
      pump.close();
      await pump.idle();
    }

    const finalPage = await project.root.entries(
      { order: "ascending" },
      200,
      undefined,
      BACKGROUND_CONTEXT,
    );
    const failedNotices = finalPage.items.filter(
      (entry) =>
        entry.kind === NOTICE_ENTRY_KIND &&
        (entry.data as { type?: string } | undefined)?.type === "worker_failed",
    );
    assert.deepEqual(
      failedNotices.map((entry) => (entry.data as { workerId?: string }).workerId),
      [w1.id, w3.id],
    );
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("reconfigureRoles and ProjectPump.reportRunFailures operate concurrently across open workers", async () => {
  const registry = createRegistry();
  registry.install(defineExtension({ name: BASE_EXTENSION }));
  registry.install(defineExtension({ name: AGENT_EXTENSIONS.codingTools }));
  registry.install(defineExtension({ name: "eevee.worker" }));
  registry.install(defineExtension({ name: "eevee.router" }));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  faux.setResponses([() => fauxAssistantMessage("ack-1"), () => fauxAssistantMessage("ack-2")]);
  const models = createModels();
  models.setProvider(faux.provider);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
  harness.resume();

  try {
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: faux.provider.id, modelId: MODEL_ID } },
    });
    const c1 = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );
    const c2 = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );
    const c3 = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );
    const c4 = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    const wIds = [
      "worker-111111" as WorkerId,
      "worker-222222" as WorkerId,
      "worker-333333" as WorkerId,
      "worker-444444" as WorkerId,
    ] as const;

    await harness.commit(async (tx) => {
      const board = await tx.doc(ProjectBoardDoc);
      board.workerOrder.push(...wIds);
      const entries = [
        { id: wIds[0], ticketId: "ticket-111111" as TicketId, conv: c1.id, closed: false },
        { id: wIds[1], ticketId: "ticket-222222" as TicketId, conv: c2.id, closed: false },
        { id: wIds[2], ticketId: "ticket-333333" as TicketId, conv: c3.id, closed: true },
        { id: wIds[3], ticketId: "ticket-444444" as TicketId, conv: c4.id, closed: false },
      ];
      for (const item of entries) {
        const doc = await tx.doc(WorkerDoc, item.id, null);
        doc.id = item.id;
        doc.ticketId = item.ticketId;
        doc.name = item.id;
        doc.cwd = "/tmp";
        doc.conversationId = item.conv;
        doc.createdAt = 1;
        if (item.closed) doc.closedAt = 2;
      }
    }, BACKGROUND_CONTEXT);

    const w4Started = deferred();
    const w4SnapshotReady = deferred();

    const concurrentHarness = new Proxy(harness, {
      get(target, prop) {
        if (prop === "snapshot") {
          return async (...args: unknown[]) => {
            if (args[0] === LiveDoc) {
              const convId = args[1] as ConversationId;
              if (convId === c1.id) await w4SnapshotReady.promise;
              if (convId === c4.id) w4SnapshotReady.resolve();
              return {
                runFailure:
                  convId === c2.id
                    ? { taskId: 2, inputs: [], reason: "aborted" }
                    : {
                        taskId: convId * 10,
                        inputs: [],
                        reason: "model_error",
                        detail: `err-${convId}`,
                      },
              };
            }
            return target.snapshot(...(args as Parameters<Harness["snapshot"]>));
          };
        }
        if (prop === "conversation") {
          return async (id: ConversationId, context: Parameters<Harness["conversation"]>[1]) => {
            if (id === c1.id) await w4Started.promise;
            if (id === c4.id) w4Started.resolve();
            return target.conversation(id, context);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const snapshot = registry.snapshot();
    await reconfigureRoles(
      concurrentHarness,
      root,
      snapshot,
      { worker: { bash: false } },
      BACKGROUND_CONTEXT,
    );
    const c1Agent = await harness.snapshot(AgentDoc, c1.id, BACKGROUND_CONTEXT);
    const c3Agent = await harness.snapshot(AgentDoc, c3.id, BACKGROUND_CONTEXT);
    const c4Agent = await harness.snapshot(AgentDoc, c4.id, BACKGROUND_CONTEXT);
    assert.deepEqual(c1Agent?.extensions, [
      BASE_EXTENSION,
      AGENT_EXTENSIONS.codingTools,
      "eevee.worker",
    ]);
    assert.deepEqual(c4Agent?.extensions, [
      BASE_EXTENSION,
      AGENT_EXTENSIONS.codingTools,
      "eevee.worker",
    ]);
    assert.equal(c3Agent?.extensions, undefined, "closed worker must not be configured");
    assert.equal(c3Agent?.tools, undefined, "closed worker must not be configured");

    const pump = new ProjectPump(concurrentHarness, { context: BACKGROUND_CONTEXT });
    try {
      await pump.reportRunFailures();
    } finally {
      pump.close();
      await pump.idle();
    }
    await root.waitForIdle(BACKGROUND_CONTEXT);

    const [w1Doc, w2Doc, w3Doc, w4Doc] = await Promise.all(
      wIds.map((id) => harness.snapshot(WorkerDoc, id, BACKGROUND_CONTEXT)),
    );
    assert.equal(w1Doc?.reportedFailure, c1.id * 10);
    assert.equal(w2Doc?.reportedFailure, undefined);
    assert.equal(w3Doc?.reportedFailure, undefined);
    assert.equal(w4Doc?.reportedFailure, c4.id * 10);

    const page = await root.entries({ order: "ascending" }, 20, undefined, BACKGROUND_CONTEXT);
    const failed = page.items.filter((entry) => entry.kind === NOTICE_ENTRY_KIND);
    assert.deepEqual(
      failed.map((entry) => (entry.data as { workerId?: string }).workerId),
      [wIds[0], wIds[3]],
    );
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("generateWorkerId, generateTicketId, and prefix/suffix resolvers handle exact, prefix, suffix, @mention, and ambiguity", () => {
  const seenWorkers = new Set<string>();
  for (let i = 0; i < 20; i++) {
    const id = generateWorkerId(seenWorkers);
    assert.match(id, /^worker-[a-z0-9]{6}$/);
    seenWorkers.add(id);
  }
  const seenTickets = new Set<string>();
  for (let i = 0; i < 20; i++) {
    const id = generateTicketId(seenTickets);
    assert.match(id, /^ticket-[a-z0-9]{6}$/);
    seenTickets.add(id);
  }

  const workers: WorkerDocState[] = [
    {
      id: "worker-ab1234",
      ticketId: "ticket-xy1111",
      name: "alpha",
      cwd: "/tmp",
      conversationId: 2 as ConversationId,
      createdAt: 1,
    },
    {
      id: "worker-ab5678",
      ticketId: "ticket-xy2222",
      name: "beta",
      cwd: "/tmp",
      conversationId: 3 as ConversationId,
      createdAt: 2,
    },
  ];
  const tickets: TicketDocState[] = [
    {
      id: "ticket-xy1111",
      workerId: "worker-ab1234",
      title: "Alpha ticket",
      body: "",
      todos: [],
      status: "open",
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "ticket-xy2222",
      workerId: "worker-ab5678",
      title: "Beta ticket",
      body: "",
      todos: [],
      status: "open",
      createdAt: 2,
      updatedAt: 2,
    },
    {
      id: "ticket-zz9999",
      title: "Draft ticket",
      body: "",
      todos: [],
      status: "draft",
      createdAt: 3,
      updatedAt: 3,
    },
  ];

  assert.deepEqual(resolveWorkerId(workers, "worker-ab1234"), {
    kind: "match",
    item: workers[0],
  });
  assert.deepEqual(resolveWorkerId(workers, "ab12"), {
    kind: "match",
    item: workers[0],
  });
  assert.equal(resolveWorkerId(workers, "ab").kind, "ambiguous");
  assert.equal(resolveWorkerId(workers, "missing").kind, "not_found");

  assert.deepEqual(resolveTicketId(tickets, "@ticket-zz9999"), {
    kind: "match",
    item: tickets[2],
  });
  assert.deepEqual(resolveTicketId(tickets, "zz99"), {
    kind: "match",
    item: tickets[2],
  });
  assert.equal(resolveTicketId(tickets, "xy").kind, "ambiguous");

  const byWorkerPrefix = resolveWorkerOrTicketTarget(workers, tickets, "ab56");
  assert.equal(byWorkerPrefix.kind, "match");
  if (byWorkerPrefix.kind === "match") {
    assert.equal(byWorkerPrefix.worker.id, "worker-ab5678");
    assert.equal(byWorkerPrefix.ticket?.id, "ticket-xy2222");
  }

  const byTicketId = resolveWorkerOrTicketTarget(workers, tickets, "@ticket-xy1111");
  assert.equal(byTicketId.kind, "match");
  if (byTicketId.kind === "match") {
    assert.equal(byTicketId.worker.id, "worker-ab1234");
  }

  const draftTarget = resolveWorkerOrTicketTarget(workers, tickets, "ticket-zz9999");
  assert.equal(draftTarget.kind, "no_worker");
});

test("findWorkerByConversation and findWorkerByConversationInTx use O(1) workerByConversation index and fall back for legacy boards", async () => {
  const allWorkers: Record<WorkerId, WorkerDocState> = {
    "worker-111111": {
      id: "worker-111111",
      ticketId: "ticket-111111",
      name: "one",
      cwd: "/tmp",
      conversationId: 11 as ConversationId,
      createdAt: 1,
    },
    "worker-222222": {
      id: "worker-222222",
      ticketId: "ticket-222222",
      name: "two",
      cwd: "/tmp",
      conversationId: 22 as ConversationId,
      createdAt: 2,
    },
    "worker-333333": {
      id: "worker-333333",
      ticketId: "ticket-333333",
      name: "three",
      cwd: "/tmp",
      conversationId: 33 as ConversationId,
      createdAt: 3,
    },
  };

  const indexedReads: WorkerId[] = [];
  const indexedBoard: ProjectBoardState = {
    nextQuestionSeq: 1,
    workerOrder: ["worker-111111", "worker-222222", "worker-333333"],
    ticketOrder: [],
    questionOrder: [],
    pendingStarts: [],
    workerByConversation: {
      "11": "worker-111111",
      "22": "worker-222222",
      "33": "worker-333333",
    },
  };
  const indexedReader: DocumentReader = {
    snapshot: (async (...args: unknown[]) => {
      if (args[0] === ProjectBoardDoc) return indexedBoard;
      if (args[0] === WorkerDoc) {
        const id = args[1] as WorkerId;
        indexedReads.push(id);
        return allWorkers[id];
      }
      return undefined;
    }) as DocumentReader["snapshot"],
    snapshotAsOf: (async () => undefined) as DocumentReader["snapshotAsOf"],
  };

  const hit = await findWorkerByConversation(
    indexedReader,
    33 as ConversationId,
    BACKGROUND_CONTEXT,
  );
  assert.equal(hit?.id, "worker-333333");
  assert.deepEqual(indexedReads, ["worker-333333"], "O(1) index must read only the target worker");

  const legacyReads: WorkerId[] = [];
  const legacyBoard: ProjectBoardState = {
    nextQuestionSeq: 1,
    workerOrder: ["worker-111111", "worker-222222", "worker-333333"],
    ticketOrder: [],
    questionOrder: [],
    pendingStarts: [],
  };
  const legacyReader: DocumentReader = {
    snapshot: (async (...args: unknown[]) => {
      if (args[0] === ProjectBoardDoc) return legacyBoard;
      if (args[0] === WorkerDoc) {
        const id = args[1] as WorkerId;
        legacyReads.push(id);
        return allWorkers[id];
      }
      return undefined;
    }) as DocumentReader["snapshot"],
    snapshotAsOf: (async () => undefined) as DocumentReader["snapshotAsOf"],
  };

  const legacyHit = await findWorkerByConversation(
    legacyReader,
    33 as ConversationId,
    BACKGROUND_CONTEXT,
  );
  assert.equal(legacyHit?.id, "worker-333333");
  assert.deepEqual(legacyReads, ["worker-111111", "worker-222222", "worker-333333"]);

  const dir = await mkdtemp(join(tmpdir(), "eevee-core-conv-index-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const project = await openProject(new MemoryStorage(), {
    cwd: dir,
    models,
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
    maxActiveWorkers: 0,
    baseExtensionOptions: { globalDir: join(dir, "no-global") },
  });

  try {
    const spawned = await project.spawnWorker({ title: "Indexed worker", name: "idx" });
    const board = await readBoard(project.harness, BACKGROUND_CONTEXT);
    assert.equal(board?.workerByConversation?.[String(spawned.conversationId)], spawned.workerId);

    const txIndexed = await project.harness.commit(
      (tx) => findWorkerByConversationInTx(tx, spawned.conversationId),
      BACKGROUND_CONTEXT,
    );
    assert.equal(txIndexed?.id, spawned.workerId);

    await project.harness.commit(async (tx) => {
      const b = await tx.doc(ProjectBoardDoc);
      delete b.workerByConversation;
    }, BACKGROUND_CONTEXT);

    const afterClear = await findWorkerByConversation(
      project.harness,
      spawned.conversationId,
      BACKGROUND_CONTEXT,
    );
    assert.equal(afterClear?.id, spawned.workerId);

    const txFallback = await project.harness.commit(
      (tx) => findWorkerByConversationInTx(tx, spawned.conversationId),
      BACKGROUND_CONTEXT,
    );
    assert.equal(txFallback?.id, spawned.workerId);
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("ProjectHandle.spawnWorker dispatches draft/inline workers and unified send rejects closed tickets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-handle-spawn-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }, { id: "faux-alt" }] });
  const models = createModels();
  models.setProvider(faux.provider);

  const brain: FauxResponseFactory = (context) => {
    const last = context.messages.findLast((m) => m.role !== "system");
    if (last?.role === "user") {
      const text = contentText(last.content);
      if (text.includes("direct-draft-briefing")) {
        return fauxAssistantMessage("draft worker completed");
      }
      if (text.includes("draft worker completed")) {
        return fauxAssistantMessage("router saw direct worker handoff");
      }
    }
    return fauxAssistantMessage("ack");
  };
  faux.setResponses(Array.from({ length: 12 }, () => brain));

  const project = await openProject(new MemoryStorage(), {
    cwd: dir,
    models,
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
    modelProfileList: () => [
      {
        id: "AltFast",
        model: { provider: faux.provider.id, modelId: "faux-alt", thinkingLevel: "low" },
        description: "Fast alternate profile",
      },
    ],
    maxActiveWorkers: 1,
    baseExtensionOptions: { globalDir: join(dir, "no-global") },
  });

  try {
    await assert.rejects(
      project.spawnWorker({}),
      (err: unknown) => err instanceof ProjectError && err.code === "invalid_ticket",
    );
    await assert.rejects(
      project.spawnWorker({ title: "Bad profile", profile: "MissingProfile" }),
      (err: unknown) => err instanceof ProjectError && err.code === "invalid_profile",
    );

    const draft = await project.createTicket({
      title: "Draft via handle",
      body: "Verify direct spawn",
      todos: [{ content: "step 1", status: "pending" }],
    });
    const spawned = await project.spawnWorker({
      ticketId: draft.id,
      name: "direct-runner",
      prompt: "direct-draft-briefing",
      profile: "altfast",
    });
    assert.equal(spawned.ticketId, draft.id);
    assert.equal(spawned.name, "direct-runner");
    assert.equal(spawned.profile, "AltFast");
    assert.equal(spawned.status, "queued");

    await assert.rejects(
      project.spawnWorker({ ticketId: draft.id, name: "dup" }),
      (err: unknown) => err instanceof ProjectError && err.code === "ticket_already_started",
    );

    const deadline = Date.now() + 10_000;
    for (;;) {
      const page = await project.root.entries(
        { order: "ascending" },
        50,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const handoff = page.items.find(
        (entry) =>
          entry.kind === NOTICE_ENTRY_KIND &&
          (entry.data as { workerId?: string } | undefined)?.workerId === spawned.workerId,
      );
      if (handoff !== undefined) break;
      assert.ok(Date.now() < deadline, "timed out waiting for direct spawn handoff");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    await project.harness.commit(async (tx) => {
      const ticket = await tx.doc(TicketDoc, draft.id, null);
      ticket.status = "done";
      ticket.closedAt = Date.now();
    }, BACKGROUND_CONTEXT);

    await assert.rejects(
      project.send(spawned.workerId, "late host send"),
      (err: unknown) => err instanceof ProjectError && err.code === "ticket_already_closed",
    );
    await assert.rejects(
      project.retry(spawned.workerId),
      (err: unknown) => err instanceof ProjectError && err.code === "ticket_already_closed",
    );
    await assert.rejects(
      sendWorkerMessage(project.harness, {
        target: spawned.workerId,
        message: "late router send",
      }),
      (err: unknown) => err instanceof ProjectError && err.code === "ticket_already_closed",
    );

    const inline = await project.spawnWorker({ title: "Inline ticket", name: "inline-worker" });
    await project.updateTicket(inline.ticketId, { status: "cancelled" });
    await assert.rejects(
      project.send(inline.workerId, "after full close"),
      (err: unknown) => err instanceof ProjectError && err.code === "worker_closed",
    );

    await assert.rejects(
      project.spawnWorker({ prompt: "   \n\t  " }),
      (err: unknown) => err instanceof ProjectError && err.code === "invalid_ticket",
    );

    const promptOnly = await project.spawnWorker({
      prompt: "\n  ## Fix flaky SSE reconnect race in ChatPage\nInspect retry timer cleanup.",
    });
    assert.equal(promptOnly.name, "Fix flaky SSE reconnect race in ChatPage");
    const ticketsAfter = await project.tickets();
    const derivedTicket = ticketsAfter.find((t) => t.id === promptOnly.ticketId);
    assert.equal(derivedTicket?.title, "Fix flaky SSE reconnect race in ChatPage");
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("reopening a project reconfigures open Worker compaction budgets while leaving closed Workers untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-worker-compaction-reopen-"));
  const faux = fauxProvider({
    models: [{ id: MODEL_ID, contextWindow: 500_000 }],
  });
  faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("done")));
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();

  let activeWorkerConvId: ConversationId | undefined;
  let closedWorkerConvId: ConversationId | undefined;

  const first = await openProject(storage, {
    cwd: dir,
    models,
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
    workerContextTokens: 400_000,
    workerKeepRecentRatio: 0.1,
    baseExtensionOptions: { globalDir: join(dir, "no-global") },
  });
  try {
    const wActive = await first.spawnWorker({ title: "Active worker", prompt: "step 1" });
    const wClosed = await first.spawnWorker({ title: "Closed worker", prompt: "step 2" });
    activeWorkerConvId = wActive.conversationId;
    closedWorkerConvId = wClosed.conversationId;

    const initialActiveState = await first.harness.snapshot(
      AgentDoc,
      activeWorkerConvId,
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(initialActiveState?.compaction, {
      reserveTokens: 100_000,
      keepRecentTokens: 40_000,
    });

    await first.updateTicket(wClosed.ticketId, { status: "cancelled" });
  } finally {
    await first.close();
  }

  const reopened = await openProject(storage, {
    cwd: dir,
    models,
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
    workerContextTokens: 200_000,
    workerKeepRecentRatio: 0.25,
    baseExtensionOptions: { globalDir: join(dir, "no-global") },
  });
  try {
    assert.ok(activeWorkerConvId !== undefined && closedWorkerConvId !== undefined);
    const updatedActiveState = await reopened.harness.snapshot(
      AgentDoc,
      activeWorkerConvId,
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(updatedActiveState?.compaction, {
      reserveTokens: 300_000,
      keepRecentTokens: 50_000,
    });

    const untouchedClosedState = await reopened.harness.snapshot(
      AgentDoc,
      closedWorkerConvId,
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(untouchedClosedState?.compaction, {
      reserveTokens: 100_000,
      keepRecentTokens: 40_000,
    });
  } finally {
    await reopened.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
