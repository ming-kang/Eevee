import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  type Conversation,
  type ConversationId,
  type EntryRecord,
  InboxDoc,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { type RunningCommand, TaskManager } from "@eevee/agent";
import {
  NOTICE_ENTRY_KIND,
  openProject,
  ProjectError,
  type ProjectHandle,
  readTicketTaskOutput,
  subscribeTicketTaskStream,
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

function entryText(entry: EntryRecord): string {
  const message = entry.model?.[0];
  return message === undefined ? "" : messageText(message);
}

async function entries(conversation: Conversation): Promise<EntryRecord[]> {
  const page = await conversation.entries(
    { order: "ascending" },
    500,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return [...page.items];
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

test("failure and retry: only legal when failed, bumps epoch, invalidates stale failure notice, expires failure Inbox item", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-failure-retry-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let releaseRouter: (() => void) | undefined;
  let routerBusy = false;
  let workerAttempts = 0;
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
      settings: { retry: { enabled: false } },
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global") },
    });

    const brain: FauxResponseFactory = async (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("hold-router-for-failure")) {
          routerBusy = true;
          await new Promise<void>((resolve) => {
            releaseRouter = resolve;
          });
          return fauxAssistantMessage("router-resumed");
        }
        if (text.includes("flaky-worker-task")) {
          workerAttempts += 1;
          if (workerAttempts === 1) {
            return fauxAssistantMessage("upstream 500", {
              stopReason: "error",
              errorMessage: "upstream 500",
            });
          }
          return fauxAssistantMessage("recovered-on-retry");
        }
        if (text.includes("recovered-on-retry")) {
          return fauxAssistantMessage("router-saw-retry-handoff");
        }
      }
      return fauxAssistantMessage("ack");
    };
    faux.setResponses(Array.from({ length: 20 }, () => brain));

    const draft = await project.tickets.create({
      title: "Flaky Task",
      body: "flaky-worker-task",
    });
    await assert.rejects(
      project.tickets.retry(draft.ticket.id),
      (err) => err instanceof ProjectError && err.code === "invalid_action",
    );

    await project.router.send("hold-router-for-failure");
    await waitFor(() => routerBusy, "router busy");

    await project.tickets.start(draft.ticket.id);

    let failedNoticeSubId: SubmissionId | undefined;
    await waitFor(async () => {
      const view = await project?.tickets.get(draft.ticket.id);
      if (view?.activity !== "failed") return false;
      const inbox = await project?.harness.snapshot(InboxDoc, project.root.id, BACKGROUND_CONTEXT);
      const found = inbox?.items.find(
        (item) =>
          item.mode !== "write" &&
          item.entry?.kind === NOTICE_ENTRY_KIND &&
          (item.entry.data as { type?: string; ticketId?: string; epoch?: number } | undefined)
            ?.type === "execution_failed" &&
          (item.entry.data as { ticketId?: string } | undefined)?.ticketId === draft.ticket.id,
      );
      failedNoticeSubId = found?.id;
      return failedNoticeSubId !== undefined;
    }, "worker failed and execution_failed notice queued in Router InboxDoc");

    const failedView = await project.tickets.get(draft.ticket.id);
    assert.equal(failedView.activity, "failed");
    assert.equal(failedView.runFailure?.reason, "model_error");
    assert.equal(failedView.ticket.execution?.epoch, 1);

    const failureInbox = await project.inbox.create({
      kind: "failure",
      ticketId: draft.ticket.id,
      message: "Worker hit upstream 500",
    });
    const questionInbox = await project.inbox.create({
      kind: "question",
      ticketId: draft.ticket.id,
      items: [{ question: "Keep retrying?" }],
    });

    const retried = await project.tickets.retry(draft.ticket.id);
    assert.equal(retried.ticket.execution?.epoch, 2);

    const inboxAfterRetry = await project.harness.snapshot(
      InboxDoc,
      project.root.id,
      BACKGROUND_CONTEXT,
    );
    assert.equal(
      inboxAfterRetry?.items.some((item) => item.id === failedNoticeSubId),
      false,
      "stale execution_failed notice must be removed on retry",
    );
    assert.ok(failedNoticeSubId !== undefined);
    const failedSubStatus = await (
      await project.harness.submission(failedNoticeSubId, BACKGROUND_CONTEXT)
    )?.status(BACKGROUND_CONTEXT);
    assert.equal(failedSubStatus?.status, "unanswered");
    if (failedSubStatus?.status === "unanswered") {
      assert.equal(failedSubStatus.reason, "invalidated");
    }

    const inboxList = await project.inbox.list();
    assert.equal(
      inboxList.find((item) => item.id === failureInbox.id)?.status,
      "expired",
      "pending failure Inbox item must expire on retry",
    );
    assert.equal(
      inboxList.find((item) => item.id === questionInbox.id)?.status,
      "pending",
      "non-failure Inbox items must stay pending on retry",
    );

    releaseRouter?.();
    await waitFor(
      async () =>
        (await entries(project?.root as Conversation)).some((e) =>
          entryText(e).includes("router-saw-retry-handoff"),
        ),
      "router received epoch 2 handoff",
    );
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    const rootEntries = await entries(project.root);
    const notices = rootEntries.filter((e) => e.kind === NOTICE_ENTRY_KIND);
    assert.equal(
      notices.some((e) => (e.data as { type?: string } | undefined)?.type === "execution_failed"),
      false,
      "stale execution_failed notice must never reach Router transcript",
    );
    const handoffNotice = notices.find(
      (e) => (e.data as { type?: string } | undefined)?.type === "handoff",
    );
    assert.equal((handoffNotice?.data as { epoch?: number } | undefined)?.epoch, 2);

    await assert.rejects(
      project.tickets.retry(draft.ticket.id),
      (err) => err instanceof ProjectError && err.code === "invalid_action",
      "retry on idle ticket must reject with invalid_action",
    );
  } finally {
    releaseRouter?.();
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("retry rejects after pause (aborted is not failed) and router.retry works strictly on failed Router", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-retry-rules-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let releaseWorker: (() => void) | undefined;
  let workerRunning = false;
  let routerFailCount = 0;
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
      settings: { retry: { enabled: false } },
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global") },
    });

    const brain: FauxResponseFactory = async (context, options) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("pauseable-job")) {
          workerRunning = true;
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted) {
              resolve();
              return;
            }
            const onAbort = () => resolve();
            options?.signal?.addEventListener("abort", onAbort, { once: true });
            releaseWorker = () => {
              options?.signal?.removeEventListener("abort", onAbort);
              resolve();
            };
          });
          return fauxAssistantMessage("never");
        }
        if (text.includes("trigger-router-failure")) {
          routerFailCount += 1;
          if (routerFailCount === 1) {
            return fauxAssistantMessage("router boom", {
              stopReason: "error",
              errorMessage: "router boom",
            });
          }
          return fauxAssistantMessage("router recovered");
        }
      }
      return fauxAssistantMessage("ack");
    };
    faux.setResponses(Array.from({ length: 20 }, () => brain));

    await assert.rejects(
      project.router.retry(),
      (err) => err instanceof ProjectError && err.code === "invalid_action",
    );

    const draft = await project.tickets.create({ title: "Pauseable", body: "pauseable-job" });
    await project.tickets.start(draft.ticket.id);
    await waitFor(() => workerRunning, "worker running");

    const paused = await project.tickets.pause(draft.ticket.id);
    assert.equal(paused.activity, "idle", "paused ticket must be idle, not failed");
    await assert.rejects(
      project.tickets.retry(draft.ticket.id),
      (err) => err instanceof ProjectError && err.code === "invalid_action",
    );

    await project.router.send("trigger-router-failure");
    await waitFor(
      async () => (await project?.state())?.router.activity === "failed",
      "router entered failed state",
    );
    const failedState = await project.state();
    assert.equal(failedState.router.runFailure?.reason, "model_error");

    await project.router.retry();
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    const recoveredState = await project.state();
    assert.equal(recoveredState.router.activity, "idle");
    assert.ok((await entries(project.root)).some((e) => entryText(e).includes("router recovered")));
  } finally {
    releaseWorker?.();
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Inbox question, review, and failure items drive needs_you <-> active and deliver answer/dismiss notices", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-inbox-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  const routerSaw: string[] = [];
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

    faux.setResponses(
      Array.from({ length: 20 }, () => (context: TranscriptContext) => {
        const last = lastMessage(context);
        if (last?.role === "user") {
          const text = messageText(last);
          routerSaw.push(text);
          if (text.includes("ask-review-via-tool")) {
            return fauxAssistantMessage(
              [
                fauxToolCall("ask_user", {
                  kind: "review",
                  ticketId: ticket.ticket.id,
                  summary: "Please review the diff",
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
        }
        return fauxAssistantMessage("router-ack");
      }),
    );

    const draft = await project.tickets.create({ title: "Inbox linked ticket" });
    const ticket = await project.tickets.start(draft.ticket.id);
    assert.equal(ticket.displayStatus, "active");

    await project.router.send("ask-review-via-tool");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    const afterReview = await project.tickets.get(ticket.ticket.id);
    assert.equal(afterReview.displayStatus, "needs_you");
    assert.equal(afterReview.pendingInboxCount, 1);

    const qItem = await project.inbox.create({
      kind: "question",
      ticketId: ticket.ticket.id,
      items: [{ question: "A?" }, { question: "B?" }],
    });
    const fItem = await project.inbox.create({
      kind: "failure",
      ticketId: ticket.ticket.id,
      message: "Lint failed",
      detail: "exit 1",
    });

    await assert.rejects(
      project.inbox.answer("inb-999", { response: "hi" }),
      (err) => err instanceof ProjectError && err.code === "inbox_not_found",
    );
    await assert.rejects(
      project.inbox.answer(qItem.id, { answers: ["only-one"] }),
      (err) => err instanceof ProjectError && err.code === "invalid_answer",
    );
    await assert.rejects(
      project.inbox.answer(qItem.id, { response: "wrong-shape" }),
      (err) => err instanceof ProjectError && err.code === "invalid_answer",
    );
    await assert.rejects(
      project.inbox.answer("inb-1", { answers: ["wrong-shape"] }),
      (err) => err instanceof ProjectError && err.code === "invalid_answer",
    );

    const answeredReview = await project.inbox.answer("inb-1", { response: "Looks good" });
    assert.equal(answeredReview.status, "answered");
    await assert.rejects(
      project.inbox.answer("inb-1", { response: "Again" }),
      (err) => err instanceof ProjectError && err.code === "inbox_closed",
    );

    const answeredQ = await project.inbox.answer(qItem.id, { answers: ["yes", "no"] });
    assert.equal(answeredQ.status, "answered");

    const stillNeedsYou = await project.tickets.get(ticket.ticket.id);
    assert.equal(stillNeedsYou.displayStatus, "needs_you");
    assert.equal(stillNeedsYou.pendingInboxCount, 1);

    const dismissedF = await project.inbox.dismiss(fItem.id);
    assert.equal(dismissedF.status, "dismissed");
    await assert.rejects(
      project.inbox.dismiss(fItem.id),
      (err) => err instanceof ProjectError && err.code === "inbox_closed",
    );

    const backToActive = await project.tickets.get(ticket.ticket.id);
    assert.equal(backToActive.displayStatus, "active");
    assert.equal(backToActive.pendingInboxCount, 0);

    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    const rootNotices = (await entries(project.root)).filter((e) => e.kind === NOTICE_ENTRY_KIND);
    const types = rootNotices.map((e) => (e.data as { type?: string } | undefined)?.type);
    assert.deepEqual(types, ["inbox_answered", "inbox_answered", "inbox_dismissed"]);
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("ticket task ops (listTasks, listProjectTasks, readTask, subscribeTaskStream, killTask, ticket(logs))", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-tasks-"));
  await writeFile(
    join(dir, "emit.mjs"),
    "console.log('alpha line'); console.log('ERROR: needle match'); setTimeout(() => { console.log('omega line'); }, 220);",
  );
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let logsToolOutput = "";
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
        limits: { backgroundAfterMs: 80 },
      }),
      models: () => models,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global") },
    });

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("run-emit-script")) {
          return fauxAssistantMessage([fauxToolCall("bash", { command: "node emit.mjs" })], {
            stopReason: "toolUse",
          });
        }
        if (text.includes("omega line")) {
          return fauxAssistantMessage("emit finished");
        }
        if (text.includes("inspect-logs-for:")) {
          const tid = /ticket-[a-z0-9]{6}/.exec(text)?.[0] ?? "";
          return fauxAssistantMessage(
            [
              fauxToolCall("ticket", {
                action: "logs",
                ticketId: tid,
                taskId: "task-1",
                filter: "needle",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
      }
      if (last?.role === "toolResult") {
        if (last.toolName === "bash") return fauxAssistantMessage("launched emit");
        if (last.toolName === "ticket") {
          logsToolOutput = messageText(last);
          return fauxAssistantMessage("inspected logs");
        }
      }
      return fauxAssistantMessage("ack");
    };
    faux.setResponses(Array.from({ length: 20 }, () => brain));

    const draft = await project.tickets.create({ title: "Emit task", body: "run-emit-script" });
    const started = await project.tickets.start(draft.ticket.id);
    assert.ok(started.ticket.execution);

    await waitFor(
      async () =>
        (await project?.tickets.listTasks(draft.ticket.id, { status: "finished" }))?.length === 1,
      "task-1 finished",
    );

    const projectTasks = await project.tickets.listProjectTasks();
    assert.equal(projectTasks.length, 1);
    assert.equal(projectTasks[0]?.ticketId, draft.ticket.id);
    assert.equal(projectTasks[0]?.id, "task-1");

    const filtered = await project.tickets.readTask(draft.ticket.id, "task-1", {
      filter: "needle",
    });
    assert.ok(filtered.output.text.includes("ERROR: needle match"));
    assert.equal(filtered.output.matchedLines, 1);

    const stream = await project.tickets.subscribeTaskStream(draft.ticket.id, "task-1");
    const snap = stream.snapshot;
    assert.equal(snap.task.id, "task-1");
    assert.ok(snap.output.text.includes("omega line"));
    stream.close();

    await assert.rejects(
      project.tickets.killTask(draft.ticket.id, "task-1"),
      (err) => err instanceof ProjectError && err.code === "task_not_running",
    );

    const convId = started.ticket.execution.conversationId as ConversationId;
    const workerConv = await project.harness.conversation(convId, BACKGROUND_CONTEXT);
    await workerConv?.waitForIdle(BACKGROUND_CONTEXT);
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    await project.router.send(`inspect-logs-for: ${draft.ticket.id}`);
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(logsToolOutput.includes("ERROR: needle match"));
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("readTicketTaskOutput reads byte ranges post-restart from disk and throws log_unavailable when log is deleted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-log-restart-"));
  const logDir = join(dir, "task-logs");
  await writeFile(
    join(dir, "chunked.mjs"),
    "for (let i = 1; i <= 35; i++) console.log('row-' + String(i).padStart(2, '0') + '-' + 'p'.repeat(16));",
  );
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  const brain: FauxResponseFactory = (context) => {
    const last = lastMessage(context);
    if (last?.role === "user") {
      const text = messageText(last);
      if (text.includes("run-chunked-script")) {
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: "node chunked.mjs", background: true })],
          { stopReason: "toolUse" },
        );
      }
      if (text.includes("Background task")) {
        return fauxAssistantMessage("chunked done");
      }
    }
    if (last?.role === "toolResult" && last.toolName === "bash") {
      return fauxAssistantMessage("started chunked");
    }
    return fauxAssistantMessage("ack");
  };
  faux.setResponses(Array.from({ length: 15 }, () => brain));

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
      taskLogPath: (convId, taskId) => join(logDir, `${convId}-${taskId}.log`),
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global") },
    });

    const draft = await project.tickets.create({
      title: "Chunked log reader",
      body: "run-chunked-script",
    });
    await project.tickets.start(draft.ticket.id);

    await waitFor(
      async () =>
        (await project?.tickets.listTasks(draft.ticket.id, { status: "finished" }))?.length === 1,
      "chunked task-1 finished",
    );

    const tasks = await project.tickets.listTasks(draft.ticket.id);
    const task1 = tasks[0];
    assert.ok(task1?.logPath);
    assert.ok(typeof task1.lastOutputAt === "number" && task1.lastOutputAt > 0);

    const viewBeforeOverlay = await project.tickets.get(draft.ticket.id);
    const convId = viewBeforeOverlay.ticket.execution?.conversationId as ConversationId;
    assert.ok(convId !== undefined);
    const liveOverrideTs = (task1.lastOutputAt ?? 0) + 5_000;
    const liveOverlayStub: RunningCommand = {
      shell: "bash",
      command: task1.command,
      rewrittenNul: false,
      settled: false,
      ready: Promise.resolve(),
      killed: false,
      lastOutputAt: liveOverrideTs,
      done: new Promise(() => {}),
      output: () => ({ text: "", totalBytes: 0, droppedBytes: 0 }),
      outputBytes: () => ({ bytes: Buffer.alloc(0), totalBytes: 0, droppedBytes: 0 }),
      onOutput: () => () => {},
      kill: () => {},
      detachCancel: () => {},
    };
    project.tasks.attach(convId, "task-1", liveOverlayStub);
    try {
      const overlaidTicketTasks = await project.tickets.listTasks(draft.ticket.id);
      assert.equal(overlaidTicketTasks[0]?.lastOutputAt, liveOverrideTs);
      const overlaidProjectTasks = await project.tickets.listProjectTasks();
      assert.equal(overlaidProjectTasks[0]?.lastOutputAt, liveOverrideTs);
      const overlaidRead = await project.tickets.readTask(draft.ticket.id, "task-1");
      assert.equal(overlaidRead.task.lastOutputAt, liveOverrideTs);
      const overlaidView = await project.tickets.get(draft.ticket.id);
      assert.equal(overlaidView.tasks[0]?.lastOutputAt, liveOverrideTs);
      const overlaidState = await project.state();
      const stateTicket = overlaidState.tickets.find((t) => t.ticket.id === draft.ticket.id);
      assert.equal(stateTicket?.tasks[0]?.lastOutputAt, liveOverrideTs);
    } finally {
      project.tasks.delete(convId, "task-1", false);
    }

    const freshManager = new TaskManager();
    const head1 = await readTicketTaskOutput(
      project.harness,
      freshManager,
      draft.ticket.id,
      "task-1",
      { mode: "head", bytes: 256 },
    );
    assert.equal(head1.output.fromByte, 0);
    assert.equal(head1.output.endByte, 256);
    assert.ok(head1.output.text.startsWith("row-01-"), head1.output.text);

    const head2 = await readTicketTaskOutput(
      project.harness,
      freshManager,
      draft.ticket.id,
      "task-1",
      { mode: "head", sinceBytes: head1.output.endByte, bytes: 256 },
    );
    assert.equal(head2.output.fromByte, 256);
    assert.equal(head2.output.endByte, 512);

    const back = await readTicketTaskOutput(
      project.harness,
      freshManager,
      draft.ticket.id,
      "task-1",
      { mode: "tail", bytes: 256, endByte: head2.output.endByte },
    );
    assert.equal(back.output.fromByte, 256);
    assert.equal(back.output.endByte, 512);
    assert.equal(back.output.text, head2.output.text);

    await rm(task1.logPath, { force: true });

    await assert.rejects(
      readTicketTaskOutput(project.harness, freshManager, draft.ticket.id, "task-1"),
      (err) => err instanceof ProjectError && err.code === "log_unavailable",
    );
    await assert.rejects(
      subscribeTicketTaskStream(project.harness, freshManager, draft.ticket.id, "task-1"),
      (err) => err instanceof ProjectError && err.code === "log_unavailable",
    );
    await freshManager.close();
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
