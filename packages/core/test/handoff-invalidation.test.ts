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
import {
  HANDOFF_MAX_CHARS,
  NOTICE_ENTRY_KIND,
  openProject,
  type ProjectHandle,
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

test("Natural Handoff: no worker collab tools, silent while bg task running, delivers once with full metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-handoff-bg-"));
  await writeFile(
    join(dir, "slow.mjs"),
    "console.log('started'); setTimeout(() => { console.log('bg-finished'); }, 350);",
  );
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let sawBgLaunch = false;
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
        limits: { backgroundAfterMs: 120 },
      }),
      models: () => models,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global") },
    });

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("run-bg-job")) {
          return fauxAssistantMessage([fauxToolCall("bash", { command: "node slow.mjs" })], {
            stopReason: "toolUse",
          });
        }
        if (text.includes("bg-finished")) {
          return fauxAssistantMessage("all-done-after-bg");
        }
        if (text.includes("all-done-after-bg")) {
          return fauxAssistantMessage("router-got-final-handoff");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        sawBgLaunch = true;
        return fauxAssistantMessage("interim reply while bg task runs");
      }
      throw new Error(`unexpected context: ${JSON.stringify(context.messages)}`);
    };
    faux.setResponses(Array.from({ length: 20 }, () => brain));

    const draft = await project.tickets.create({ title: "BG Job", body: "run-bg-job" });
    const started = await project.tickets.start(draft.ticket.id);
    assert.ok(started.ticket.execution);
    const convId = started.ticket.execution.conversationId as ConversationId;
    const workerConv = await project.harness.conversation(convId, BACKGROUND_CONTEXT);
    assert.ok(workerConv);

    const workerAgent = await workerConv.agent(BACKGROUND_CONTEXT);
    const workerToolNames = workerAgent.tools.map((t) => t.name);
    assert.ok(workerToolNames.includes("ticket"));
    assert.equal(workerToolNames.includes("ask_user"), false);
    assert.equal(workerToolNames.includes("worker"), false);

    await waitFor(() => sawBgLaunch, "worker launched bg task");
    await workerConv.waitForIdle(BACKGROUND_CONTEXT);

    const midView = await project.tickets.get(draft.ticket.id);
    assert.equal(midView.activity, "running");
    assert.equal(midView.activeTaskCount, 1);

    const midNotices = (await entries(project.root)).filter((e) => e.kind === NOTICE_ENTRY_KIND);
    assert.equal(midNotices.length, 0, "must stay silent while bg task is active");

    await waitFor(
      async () =>
        (await entries(project?.root as Conversation)).some((e) =>
          entryText(e).includes("router-got-final-handoff"),
        ),
      "final handoff delivered to router",
    );

    const finalNotices = (await entries(project.root)).filter((e) => e.kind === NOTICE_ENTRY_KIND);
    assert.equal(finalNotices.length, 1, "handoff must be delivered exactly once");
    const data = finalNotices[0]?.data as Record<string, unknown> | undefined;
    assert.equal(data?.type, "handoff");
    assert.equal(data?.ticketId, draft.ticket.id);
    assert.equal(data?.ticketTitle, "BG Job");
    assert.equal(data?.epoch, 1);
    assert.equal(data?.conversationId, convId);
    assert.equal(typeof data?.answerEntryId, "number");
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Natural Handoff truncates overly long answers and points to ticket(logs)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-handoff-trunc-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  const longReply = "A".repeat(HANDOFF_MAX_CHARS + 500);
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

    faux.setResponses(
      Array.from({ length: 10 }, () => (context: TranscriptContext) => {
        const last = lastMessage(context);
        if (last?.role === "user" && messageText(last).includes("long-reply-job")) {
          return fauxAssistantMessage(longReply);
        }
        return fauxAssistantMessage("router-ack-truncated");
      }),
    );

    const draft = await project.tickets.create({ title: "Long", body: "long-reply-job" });
    await project.tickets.start(draft.ticket.id);

    await waitFor(
      async () =>
        (await entries(project?.root as Conversation)).some((e) =>
          entryText(e).includes("router-ack-truncated"),
        ),
      "truncated handoff processed by router",
    );

    const notice = (await entries(project.root)).find((e) => e.kind === NOTICE_ENTRY_KIND);
    assert.ok(notice);
    const text = entryText(notice);
    assert.ok(text.includes(`Answer truncated to ${HANDOFF_MAX_CHARS} characters`));
    assert.ok(text.includes(`ticket({ action: "logs", ticketId: "${draft.ticket.id}" })`));
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("cancel and accept atomically invalidate queued Handoff in Router InboxDoc and expire pending Inbox items", async () => {
  for (const closeAction of ["cancel", "accept"] as const) {
    const dir = await mkdtemp(join(tmpdir(), `eevee-core-invalidate-${closeAction}-`));
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    let releaseRouter: (() => void) | undefined;
    let routerBusy = false;
    const routerSeenUserTexts: string[] = [];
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
          if (text.includes("hold-router-busy")) {
            routerBusy = true;
            await new Promise<void>((resolve) => {
              releaseRouter = resolve;
            });
            return fauxAssistantMessage("router-unblocked");
          }
          if (text.includes("produce-handoff-while-router-busy")) {
            return fauxAssistantMessage("HANDOFF_SECRET_PAYLOAD");
          }
          routerSeenUserTexts.push(text);
        }
        return fauxAssistantMessage("unexpected-extra-turn");
      };
      faux.setResponses(Array.from({ length: 20 }, () => brain));

      const draft = await project.tickets.create({
        title: "Invalidate me",
        body: "produce-handoff-while-router-busy",
      });
      await project.inbox.create({
        kind: "review",
        ticketId: draft.ticket.id,
        summary: "Pending review for ticket",
      });
      await project.inbox.create({
        kind: "question",
        ticketId: draft.ticket.id,
        items: [{ question: "Pending question for ticket?" }],
      });

      await project.router.send("hold-router-busy");
      await waitFor(() => routerBusy, "router entered busy model call");

      await project.tickets.start(draft.ticket.id);

      let queuedHandoffSubId: SubmissionId | undefined;
      await waitFor(async () => {
        const inbox = await project?.harness.snapshot(
          InboxDoc,
          project.root.id,
          BACKGROUND_CONTEXT,
        );
        const found = inbox?.items.find(
          (item) =>
            item.mode !== "write" &&
            item.entry?.kind === NOTICE_ENTRY_KIND &&
            (item.entry.data as { type?: string; ticketId?: string } | undefined)?.type ===
              "handoff" &&
            (item.entry.data as { ticketId?: string } | undefined)?.ticketId === draft.ticket.id,
        );
        queuedHandoffSubId = found?.id;
        return queuedHandoffSubId !== undefined;
      }, "handoff queued in Router InboxDoc");

      const closed =
        closeAction === "cancel"
          ? await project.tickets.cancel(draft.ticket.id, { note: "No longer needed" })
          : await project.tickets.accept(draft.ticket.id, { note: "Accepted directly" });

      assert.equal(closed.ticket.status, closeAction === "cancel" ? "cancelled" : "done");
      assert.equal(closed.pendingInboxCount, 0);

      const routerInboxAfterClose = await project.harness.snapshot(
        InboxDoc,
        project.root.id,
        BACKGROUND_CONTEXT,
      );
      assert.equal(
        routerInboxAfterClose?.items.some((item) => item.id === queuedHandoffSubId),
        false,
        "queued handoff must be removed from Router InboxDoc atomically",
      );

      assert.ok(queuedHandoffSubId !== undefined);
      const subStatus = await (
        await project.harness.submission(queuedHandoffSubId, BACKGROUND_CONTEXT)
      )?.status(BACKGROUND_CONTEXT);
      assert.equal(subStatus?.status, "unanswered");
      if (subStatus?.status === "unanswered") {
        assert.equal(subStatus.reason, "invalidated");
      }

      const inboxItems = await project.inbox.list();
      assert.equal(inboxItems.length, 2);
      assert.ok(inboxItems.every((item) => item.status === "expired"));

      releaseRouter?.();
      await project.root.waitForIdle(BACKGROUND_CONTEXT);

      const rootEntries = await entries(project.root);
      assert.equal(
        rootEntries.some((e) => entryText(e).includes("HANDOFF_SECRET_PAYLOAD")),
        false,
        "Router must never receive invalidated handoff after recovering",
      );
      assert.equal(routerSeenUserTexts.length, 0);
    } finally {
      releaseRouter?.();
      await project?.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

test("cancel kills background tasks silently, pause spares background tasks, and killTask delivers steer notice", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-pause-cancel-kill-"));
  await writeFile(
    join(dir, "sleep.mjs"),
    "console.log('sleeping'); setTimeout(() => { console.log('woke'); }, 15000);",
  );
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let releaseSecondTurn: (() => void) | undefined;
  let inSecondTurn = false;
  let sawKilledNotice = false;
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
        limits: { backgroundAfterMs: 120 },
      }),
      models: () => models,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global") },
    });

    const brain: FauxResponseFactory = async (context, options) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("start-bg-1") || text.includes("start-bg-2")) {
          return fauxAssistantMessage([fauxToolCall("bash", { command: "node sleep.mjs" })], {
            stopReason: "toolUse",
          });
        }
        if (text.includes("pause-me-now")) {
          inSecondTurn = true;
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted) {
              resolve();
              return;
            }
            const onAbort = () => resolve();
            options?.signal?.addEventListener("abort", onAbort, { once: true });
            releaseSecondTurn = () => {
              options?.signal?.removeEventListener("abort", onAbort);
              resolve();
            };
          });
          return fauxAssistantMessage("never reached");
        }
        if (text.includes("cancelled") && text.includes("task-1")) {
          sawKilledNotice = true;
          return fauxAssistantMessage("acknowledged task kill");
        }
        if (text.includes("acknowledged task kill")) {
          return fauxAssistantMessage("router saw kill handoff");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return fauxAssistantMessage("bg task running");
      }
      return fauxAssistantMessage("ack");
    };
    faux.setResponses(Array.from({ length: 20 }, () => brain));

    const t1 = await project.tickets.create({ title: "Pause & Kill", body: "start-bg-1" });
    await project.tickets.start(t1.ticket.id);
    await waitFor(
      async () =>
        (await project?.tickets.listTasks(t1.ticket.id, { status: "active" }))?.length === 1,
      "t1 active bg task",
    );

    await project.tickets.send(t1.ticket.id, { content: "pause-me-now" });
    await waitFor(() => inSecondTurn, "t1 entered second turn");

    const paused = await project.tickets.pause(t1.ticket.id);
    assert.equal(paused.activeTaskCount, 1, "pause must preserve active background tasks");
    assert.equal(paused.activity, "running");

    const killed = await project.tickets.killTask(t1.ticket.id, "task-1");
    assert.equal(killed.status, "cancelled");
    await waitFor(() => sawKilledNotice, "killTask delivered cancelled-by-user notice to worker");

    const t2 = await project.tickets.create({ title: "Cancel Silent", body: "start-bg-2" });
    const started2 = await project.tickets.start(t2.ticket.id);
    assert.ok(started2.ticket.execution);
    await waitFor(
      async () =>
        (await project?.tickets.listTasks(t2.ticket.id, { status: "active" }))?.length === 1,
      "t2 active bg task",
    );

    const cancelled2 = await project.tickets.cancel(t2.ticket.id);
    assert.equal(cancelled2.ticket.status, "cancelled");
    assert.equal(cancelled2.activeTaskCount, 0, "cancel must terminate background tasks");

    const t2Conv = await project.harness.conversation(
      started2.ticket.execution.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(t2Conv);
    const t2Entries = await entries(t2Conv);
    assert.equal(
      t2Entries.some((e) => entryText(e).includes("acknowledged task kill")),
      false,
    );
  } finally {
    releaseSecondTurn?.();
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("multiple concurrent handoffs batch into one Router run and router.pause preserves onAbort:keep notices", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-batch-handoff-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let releaseRouter: (() => void) | undefined;
  let routerBusy = false;
  let batchedRouterRunCount = 0;
  let sawBothInOneTurn = false;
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

    const brain: FauxResponseFactory = async (context, options) => {
      const last = lastMessage(context);
      const serialized = JSON.stringify(context.messages);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("busy-router-turn")) {
          routerBusy = true;
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted) {
              resolve();
              return;
            }
            const onAbort = () => resolve();
            options?.signal?.addEventListener("abort", onAbort, { once: true });
            releaseRouter = () => {
              options?.signal?.removeEventListener("abort", onAbort);
              resolve();
            };
          });
          return fauxAssistantMessage("busy-done");
        }
        if (text.includes("job-alpha")) return fauxAssistantMessage("RESULT_ALPHA");
        if (text.includes("job-beta")) return fauxAssistantMessage("RESULT_BETA");
        if (serialized.includes("RESULT_ALPHA") || serialized.includes("RESULT_BETA")) {
          batchedRouterRunCount += 1;
          if (serialized.includes("RESULT_ALPHA") && serialized.includes("RESULT_BETA")) {
            sawBothInOneTurn = true;
          }
          return fauxAssistantMessage("saw-batched-handoffs");
        }
      }
      return fauxAssistantMessage("ack");
    };
    faux.setResponses(Array.from({ length: 20 }, () => brain));

    await project.router.send("busy-router-turn");
    await waitFor(() => routerBusy, "router busy");

    const tA = await project.tickets.create({ title: "Alpha", body: "job-alpha" });
    const tB = await project.tickets.create({ title: "Beta", body: "job-beta" });
    await project.tickets.start(tA.ticket.id);
    await project.tickets.start(tB.ticket.id);

    await waitFor(async () => {
      const inbox = await project?.harness.snapshot(InboxDoc, project.root.id, BACKGROUND_CONTEXT);
      return (inbox?.items.length ?? 0) === 2;
    }, "both handoffs queued in Router InboxDoc");

    await project.router.pause();
    const inboxAfterPause = await project.harness.snapshot(
      InboxDoc,
      project.root.id,
      BACKGROUND_CONTEXT,
    );
    assert.equal(
      inboxAfterPause?.items.length,
      2,
      "router.pause() must keep onAbort:keep worker notices",
    );

    await project.router.send("resume-router");
    await waitFor(() => sawBothInOneTurn, "both handoffs delivered together on next run");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    assert.equal(batchedRouterRunCount, 1);
  } finally {
    releaseRouter?.();
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
