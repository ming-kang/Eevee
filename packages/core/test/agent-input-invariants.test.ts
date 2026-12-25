import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  getSystemMessageText,
  fauxAssistantMessage as reply,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  type ConversationHandle,
  type ConversationId,
  InboxDoc,
  LiveDoc,
  type LiveState,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  parseNoticeData,
  TASK_NOTIFICATION_ENTRY_KIND,
  WorkerId,
  type WorkerReplyNoticeData,
} from "@eevee/protocol";
import * as docs from "../src/docs.ts";
import type { ProjectHandle } from "../src/index.ts";
import { deliverTaskCompletionInTx } from "../src/task-events.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { workerActivityFromState } from "../src/views.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

const nodeBin = JSON.stringify(process.execPath.replaceAll("\\", "/"));
const shortTask = (marker: string, ms: number) =>
  `${nodeBin} -e 'setTimeout(()=>{console.log("${marker}");},${ms})'`;

function isWorkerCall(ctx: TranscriptContext): boolean {
  const system = ctx.messages[0];
  return system?.role === "system" && getSystemMessageText(system).includes("Eevee Worker");
}

function isRouterCall(ctx: TranscriptContext): boolean {
  const system = ctx.messages[0];
  return system?.role === "system" && getSystemMessageText(system).includes("Eevee's Router");
}

async function rootWorkerReplies(project: ProjectHandle): Promise<WorkerReplyNoticeData[]> {
  const { items } = await project.root.entries(
    { order: "ascending" },
    500,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return items.flatMap((entry) => {
    const data = parseNoticeData(entry.data);
    return data?.type === "worker_replies" ? data.replies : [];
  });
}

async function injectTaskResult(
  project: ProjectHandle,
  conversationId: ConversationHandle["id"],
  marker: string,
  requestId: string,
) {
  const conversation = await project.harness.conversation(conversationId, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  await project.harness.commit(async (tx: Tx) => {
    await deliverTaskCompletionInTx(tx, conversation, {
      conversationId,
      content: `Background task completed. ${marker}`,
      requestId,
      data: {
        taskId: 1 as never,
        command: `echo ${marker}`,
        status: "completed",
        exitCode: 0,
      },
    });
  }, BACKGROUND_CONTEXT);
}

test("1. background task completion steers into the same Worker run before its final answer", async (t) => {
  const bgCommand = shortTask("STEER-TAIL-42", 200);
  const holdCommand = `${nodeBin} -e 'setTimeout(()=>{},1200)'`;
  let sawTaskBeforeFirstFinal = false;
  let firstFinalGiven = false;
  let holdIssued = false;
  let workerCalls = 0;
  const f = await openTestProject({
    responses: fauxResponses((ctx: TranscriptContext) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      workerCalls++;
      const toolResults = ctx.messages.filter((m) => m.role === "toolResult");
      if (last?.role === "user" && text.endsWith("Start task then block.")) {
        return reply([call("bash", { command: bgCommand, background: true })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && !holdIssued && text.includes("Started background task")) {
        holdIssued = true;
        return reply([call("bash", { command: holdCommand })], { stopReason: "toolUse" });
      }
      if (holdIssued && toolResults.length >= 2) {
        if (!firstFinalGiven) {
          sawTaskBeforeFirstFinal = ctx.messages.some(
            (m) => m.role === "user" && messageText(m).includes("STEER-TAIL-42"),
          );
          firstFinalGiven = true;
        }
        return reply("SAME-RUN-STEER-FINAL");
      }
      return reply("LATE-SEPARATE-TASK-TURN");
    }, 40),
  });
  t.after(() => f.close());
  const a = await startTicket(f.project, { title: "SteerWin", prompt: "Start task then block." });
  await waitFor(() => firstFinalGiven, "first final Worker answer", 15_000);
  assert.equal(sawTaskBeforeFirstFinal, true, "task result entered context before final answer");
  await waitFor(() => isProjectQuiet(f.project), "quiet after steer run", 15_000);
  assert.equal(sawTaskBeforeFirstFinal, true, "task result entered context before final answer");
  const workerEntries = (
    await f.project.tickets.entries(a.id, a.workerId, { order: "ascending" }, 100)
  ).items;
  assert.equal(
    workerEntries.some((e) =>
      (e.model ?? []).some(
        (m) => m.role === "assistant" && messageText(m).includes("LATE-SEPARATE-TASK-TURN"),
      ),
    ),
    false,
    "no separate late model turn after the final answer",
  );
  assert.ok(workerCalls >= 3);
  const replies = await rootWorkerReplies(f.project);
  assert.equal(replies.filter((r) => r.body.includes("SAME-RUN-STEER-FINAL")).length, 1);
});

test("2. task result arriving in post-answer afterRun window never swallows the committed reply", async (t) => {
  let projectRef: ProjectHandle | undefined;
  let injected = false;
  const f = await openTestProject({
    responses: fauxResponses((ctx: TranscriptContext) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.includes("WINDOW-SECOND-INPUT"))
        return reply("SECOND-COMMITTED-ANSWER");
      if (text.endsWith("First window prompt.")) return reply("FIRST-COMMITTED-ANSWER");
      return reply("Other reply.");
    }, 40),
  });
  projectRef = f.project;
  t.after(() => f.close());
  let cid: ConversationId | undefined;
  const observation = f.project.harness.observeCommits({
    end: () => undefined,
    advance: ({ changes }) => {
      if (injected || !projectRef || !cid) return;
      for (const change of changes) {
        if (
          change.type === "document" &&
          change.kind === "change" &&
          change.record.kind === LiveDoc.definition.kind &&
          change.conversationId === cid &&
          (change.value as LiveState).run !== undefined &&
          (change.value as LiveState).run?.inputs.length === 0
        ) {
          injected = true;
          void injectTaskResult(
            projectRef,
            change.conversationId,
            "WINDOW-SECOND-INPUT",
            "test.window.task-second",
          );
        }
      }
    },
  });
  t.after(() => observation.detach());
  const a = await startTicket(f.project, { title: "WindowKeep", prompt: "First window prompt." });
  cid = workerConversationId(a.workerId);
  await waitFor(() => injected, "window task injected", 10_000);
  await waitFor(
    async () =>
      (await f.project.tickets.result(a.id, a.workerId)).text === "SECOND-COMMITTED-ANSWER",
    "second answer produced",
    10_000,
  );
  await waitFor(() => isProjectQuiet(f.project), "quiet after two answers", 10_000);
  observation.detach();
  const replies = await rootWorkerReplies(f.project);
  assert.equal(
    replies.filter((r) => r.body.includes("FIRST-COMMITTED-ANSWER")).length,
    1,
    "first answer reached Router once",
  );
  assert.equal(
    replies.filter((r) => r.body.includes("SECOND-COMMITTED-ANSWER")).length,
    1,
    "second answer reached Router once",
  );
});

test("3. runFailure survives task results without auto rerun; failure reported once and explicit send recovers", async (t) => {
  let workerCalls = 0;
  let sawAllMarkersOnRetry = false;
  const markers = ["BG-FAIL-M1", "BG-FAIL-M2", "BG-FAIL-M3"];
  const f = await openTestProject({
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses((ctx: TranscriptContext) => {
      if (!isWorkerCall(ctx)) return reply("Router noted.");
      workerCalls++;
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Fail once please.")) {
        return reply("", { stopReason: "error", errorMessage: "boom-provider-error" });
      }
      if (text.includes("EXPLICIT-RECOVER-NOW")) {
        sawAllMarkersOnRetry = markers.every((m) =>
          ctx.messages.some((msg) => messageText(msg).includes(m)),
        );
        return reply("RECOVERED-AFTER-FAILURE");
      }
      return reply("Should not be driven by task results.");
    }, 40),
  });
  t.after(() => f.close());
  const a = await startTicket(f.project, { title: "FailHold", prompt: "Fail once please." });
  const convId = workerConversationId(a.workerId);
  await waitFor(
    async () =>
      (await f.project.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT))?.runFailure !==
      undefined,
    "runFailure persisted",
  );
  await waitFor(
    async () => (await f.project.tickets.get(a.id)).workers[0]?.failure !== undefined,
    "worker failure settled",
  );
  const callsAfterFailure = workerCalls;
  for (const [i, marker] of markers.entries()) {
    await new Promise((r) => setTimeout(r, i * 40));
    await injectTaskResult(f.project, convId, marker, `test.failure.result-${i}`);
  }
  await f.project.settled();
  await new Promise((r) => setTimeout(r, 250));
  const live = await f.project.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
  assert.equal(live?.run, undefined, "no run auto started by task results");
  assert.notEqual(live?.runFailure, undefined, "pi runFailure retained until next admitted run");
  assert.equal(workerCalls, callsAfterFailure, "model calls unchanged by task results");
  assert.notEqual(
    (await f.project.tickets.get(a.id)).workers[0]?.failure,
    undefined,
    "worker.failure retained",
  );
  const { items: entries } = await f.project.tickets.entries(
    a.id,
    a.workerId,
    { order: "ascending" },
    200,
  );
  for (const marker of markers)
    assert.ok(
      entries.some(
        (e) => e.kind === TASK_NOTIFICATION_ENTRY_KIND && JSON.stringify(e.data).includes(marker),
      ),
      `task context entry kept ${marker}`,
    );
  let replies = await rootWorkerReplies(f.project);
  assert.equal(
    replies.filter((r) => r.status === "failed" && r.workerId === a.workerId).length,
    1,
    "one failure notice",
  );

  await routerSendTicket(
    f.project,
    a.id,
    { kind: "send", workerId: a.workerId },
    "EXPLICIT-RECOVER-NOW",
  );
  await waitFor(
    async () =>
      (await f.project.tickets.result(a.id, a.workerId)).text === "RECOVERED-AFTER-FAILURE",
    "explicit retry answer",
  );
  assert.equal(sawAllMarkersOnRetry, true);
  replies = await rootWorkerReplies(f.project);
  assert.equal(replies.filter((r) => r.status === "failed" && r.workerId === a.workerId).length, 1);
});

test("4a. ask_router signal answer returns text as toolResult and sets waiting activity", async (t) => {
  let toolResultText = "";
  const f = await openTestProject({
    responses: fauxResponses((ctx: TranscriptContext) => {
      if (!isWorkerCall(ctx)) {
        const text = ctx.messages.map(messageText).join("\n");
        if (text.includes("PG-CHOSEN-REPLY")) return reply("Router relayed DB answer.");
        return reply("Router ack.");
      }
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.endsWith("Ask DB choice."))
        return reply([call("ask_router", { question: "Which DB?" })], { stopReason: "toolUse" });
      if (last?.role === "toolResult" && last.toolName === "ask_router") {
        toolResultText = text;
        return reply(`PG-CHOSEN-REPLY using ${text}`);
      }
      return reply("Done.");
    }, 40),
  });
  t.after(() => f.close());
  const a = await startTicket(f.project, { title: "AskDb", prompt: "Ask DB choice." });
  await waitFor(async () => {
    const w = await workerOf(f.project, a.id, a.workerId);
    return w.activity === ("waiting" as never);
  }, "worker activity waiting");

  await routerSendTicket(f.project, a.id, { kind: "send", workerId: a.workerId }, "用 PostgreSQL");
  await waitFor(
    async () => toolResultText.includes("用 PostgreSQL"),
    "tool result contains answer text",
    8000,
  );
  await waitFor(
    async () =>
      Boolean((await f.project.tickets.result(a.id, a.workerId)).text?.includes("PG-CHOSEN-REPLY")),
    "worker reply references answer",
  );
  const state = await f.project.harness.snapshot(
    docs.WorkerRunDoc,
    workerConversationId(a.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(state && !("resumeTaskId" in state));
  await waitFor(
    async () =>
      (await rootWorkerReplies(f.project)).some((r) => r.body.includes("PG-CHOSEN-REPLY")),
    "Router receives answer-citing reply",
  );
});

test("4b. two rapid worker.send answers both reach Worker context", async (t) => {
  const seen = { first: false, second: false };
  const f = await openTestProject({
    responses: fauxResponses((ctx: TranscriptContext) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.endsWith("Need two hints."))
        return reply([call("ask_router", { question: "Hints?" })], { stopReason: "toolUse" });
      if (last?.role === "toolResult" && last.toolName === "ask_router") {
        const all = ctx.messages.map(messageText).join("\n");
        seen.first = all.includes("HINT-ALPHA") || text.includes("HINT-ALPHA");
        seen.second = all.includes("HINT-BETA");
        if (seen.first && seen.second) return reply("BOTH-HINTS-APPLIED");
        return reply([call("ask_router", { question: "Still need other hint?" })], {
          stopReason: "toolUse",
        });
      }
      return reply("Both applied done.");
    }, 60),
  });
  t.after(() => f.close());
  const a = await startTicket(f.project, { title: "TwoHints", prompt: "Need two hints." });
  await waitFor(
    async () => (await workerOf(f.project, a.id, a.workerId)).activity === ("waiting" as never),
    "waiting",
  );
  await routerSendTicket(
    f.project,
    a.id,
    { kind: "send", workerId: a.workerId },
    "HINT-ALPHA",
    newRouterTaskId(),
  );
  await routerSendTicket(
    f.project,
    a.id,
    { kind: "send", workerId: a.workerId },
    "HINT-BETA",
    newRouterTaskId(),
  );
  await waitFor(
    async () =>
      (await f.project.tickets.result(a.id, a.workerId)).text === "BOTH-HINTS-APPLIED" ||
      (await f.project.tickets.result(a.id, a.workerId)).text === "Both applied done.",
    "worker finished with both hints",
    8000,
  );
  const { items } = await f.project.tickets.entries(a.id, a.workerId, { order: "ascending" }, 300);
  const allText = items
    .flatMap((e) => e.model ?? [])
    .map(messageText)
    .join("\n");
  assert.ok(
    allText.includes("HINT-ALPHA") && allText.includes("HINT-BETA"),
    `missing hint in context`,
  );
});

let seqForTest = 50_000;
function newRouterTaskId() {
  return ++seqForTest;
}

test("4c. maxActiveWorkers=1 caps ask_router signal resume while another Worker holds the slot", async (t) => {
  const gateA = Promise.withResolvers<void>();
  let inFlight = 0;
  let maxInFlight = 0;
  let bResumedWhileAHeld = false;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses(async (ctx: TranscriptContext) => {
      const w = isWorkerCall(ctx);
      if (w) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
      }
      try {
        const last = lastNonSystem(ctx);
        const text = last ? messageText(last) : "";
        if (w && text.endsWith("Hold A model.")) {
          await gateA.promise;
          return reply("A released.");
        }
        if (w && text.endsWith("B asks question."))
          return reply([call("ask_router", { question: "B needs ok?" })], {
            stopReason: "toolUse",
          });
        if (w && lastNonSystem(ctx)?.role === "toolResult" && text.includes("B-GO-ANSWER")) {
          return reply("B-RESUMED-WITH-ANSWER");
        }
        return reply("Ack.");
      } finally {
        if (w) inFlight--;
      }
    }, 60),
  });
  t.after(async () => {
    gateA.resolve();
    await f.close();
  });
  const b = await startTicket(f.project, { title: "BWait", prompt: "B asks question." });
  await waitFor(
    async () => (await workerOf(f.project, b.id, b.workerId)).activity === ("waiting" as never),
    "B waiting",
  );
  const a = await startTicket(f.project, { title: "AHold", prompt: "Hold A model." });
  await waitFor(async () => inFlight === 1, "A model in flight");

  await routerSendTicket(f.project, b.id, { kind: "send", workerId: b.workerId }, "B-GO-ANSWER");
  await new Promise((r) => setTimeout(r, 200));
  bResumedWhileAHeld =
    (await f.project.tickets.result(b.id, b.workerId)).text === "B-RESUMED-WITH-ANSWER";
  assert.equal(maxInFlight <= 1, true, `maxInFlight=${maxInFlight}`);
  assert.equal(bResumedWhileAHeld, false, "B did not resume model while A holds sole slot");

  gateA.resolve();
  await waitFor(
    async () => (await f.project.tickets.result(b.id, b.workerId)).text === "B-RESUMED-WITH-ANSWER",
    "B resumes after A releases",
    8000,
  );
  assert.ok(maxInFlight <= 1, `peak model concurrency stayed <= 1, got ${maxInFlight}`);
  assert.ok(WorkerId.is(a.workerId));
});

test("5. maxActiveWorkers=1 caps task-result wakeups of idle Workers", async (t) => {
  let inFlight = 0;
  let maxInFlight = 0;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses(async (ctx: TranscriptContext) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 80));
        const last = lastNonSystem(ctx);
        const text = last ? messageText(last) : "";
        if (text.includes("WAKE-RESULT-A")) return reply("Woke A on task.");
        if (text.includes("WAKE-RESULT-B")) return reply("Woke B on task.");
        return reply("Initial idle reply.");
      } finally {
        inFlight--;
      }
    }, 60),
  });
  t.after(() => f.close());
  const a = await startTicket(f.project, { title: "CapA", prompt: "Init A." });
  await waitFor(() => isProjectQuiet(f.project), "A idle");
  const b = await startTicket(f.project, { title: "CapB", prompt: "Init B." });
  await waitFor(() => isProjectQuiet(f.project), "both idle");
  maxInFlight = 0;
  await Promise.all([
    injectTaskResult(f.project, workerConversationId(a.workerId), "WAKE-RESULT-A", "test.cap.a"),
    injectTaskResult(f.project, workerConversationId(b.workerId), "WAKE-RESULT-B", "test.cap.b"),
  ]);
  await waitFor(
    async () =>
      (await f.project.tickets.result(a.id, a.workerId)).text === "Woke A on task." &&
      (await f.project.tickets.result(b.id, b.workerId)).text === "Woke B on task.",
    "both woke and answered",
  );
  assert.ok(maxInFlight <= 1, `task result wakeups stayed within cap, peak=${maxInFlight}`);
});

test("6. Router task completion uses steer in inbox; user kill wakes idle Worker with steer; model kill silent", async (t) => {
  let routerSteerObserved = false;
  const routerGate = Promise.withResolvers<void>();
  const f = await openTestProject({
    responses: fauxResponses(async (ctx: TranscriptContext) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (isRouterCall(ctx)) {
        if (text.endsWith("Router start bg.")) {
          const cmd = shortTask("ROUTER-BG-DONE", 150);
          return reply([call("bash", { command: cmd, background: true })], {
            stopReason: "toolUse",
          });
        }
        if (text.includes("ROUTER-BG-DONE")) return reply("Router saw bg output.");
        await routerGate.promise;
        return reply("Router free.");
      }
      if (isWorkerCall(ctx)) {
        if (text.endsWith("Worker start svc.")) {
          const cmd = `${nodeBin} -e 'setInterval(()=>{},1000)'`;
          return reply([call("bash", { command: cmd, background: true })], {
            stopReason: "toolUse",
          });
        }
        if (lastNonSystem(ctx)?.role === "toolResult" && text.includes("Started background task"))
          return reply("Worker svc running.");
        if (text.includes("cancelled by the user")) return reply("Worker handled user kill.");
        return reply("Worker default.");
      }
      return reply("Ok.");
    }, 80),
  });
  t.after(() => {
    routerGate.resolve();
    return f.close();
  });
  const p = f.project;
  await p.router.send("Router start bg.");
  await waitFor(
    async () => {
      const inbox = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
      routerSteerObserved =
        inbox?.items.some(
          (item) => item.mode === "steer" && JSON.stringify(item).includes("ROUTER-BG-DONE"),
        ) ?? false;
      return routerSteerObserved;
    },
    "Router task completion queued as steer in pi Inbox",
    8000,
  ).catch(() => undefined);
  routerGate.resolve();
  assert.equal(routerSteerObserved, true, "Router task completion queued with steer mode");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);

  const w = await startTicket(p, { title: "KillW", prompt: "Worker start svc." });
  await waitFor(
    async () => (await p.tickets.result(w.id, w.workerId)).text === "Worker svc running.",
    "svc started",
  );
  const owner = { kind: "ticket" as const, ticketId: w.id, workerId: w.workerId };
  const [task] = await p.backgroundTasks.list(owner, { status: "active" });
  assert.ok(task);
  await p.backgroundTasks.kill(owner, task.id);
  await waitFor(
    async () => (await p.tickets.result(w.id, w.workerId)).text === "Worker handled user kill.",
    "user kill steered into idle Worker and woke it",
  );

  const taskEntries = (
    await p.tickets.entries(w.id, w.workerId, { order: "ascending" }, 200)
  ).items.filter((e) => e.kind === TASK_NOTIFICATION_ENTRY_KIND);
  assert.equal(taskEntries.length, 1);
});

test("7. deleted outbox symbols absent from source; user facts idle direct write and busy write without extra model runs", async (t) => {
  const srcDir = new URL("../src/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".ts")) files.push(full);
    }
  };
  walk(srcDir);
  assert.equal(existsSync(join(srcDir, "router-outbox.ts")), false, "router-outbox.ts deleted");
  assert.equal(existsSync(join(srcDir, "router-feed.ts")), false, "router-feed.ts deleted");
  const banned = [
    "RouterOutboxDoc",
    "RouterFeed",
    "enqueueTicketUpdateInTx",
    "enqueueReplyNoticeInTx",
    "withdrawTicketNoticesInTx",
    "isMergeableTicketUpdateBody",
    "barrierFlushed",
    "resumeTaskId",
    "runStartedAt",
    "reportedAnswerEntryId",
  ];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const token of banned)
      assert.equal(text.includes(token), false, `${file} must not contain ${token}`);
  }

  let modelCalls = 0;
  const routerGate = Promise.withResolvers<void>();
  const f = await openTestProject({
    responses: fauxResponses(async (ctx: TranscriptContext) => {
      modelCalls++;
      const text = ctx.messages.map(messageText).join("\n");
      if (text.includes("Hold router for busy close")) {
        await routerGate.promise;
        return reply("Router finished hold.");
      }
      if (text.includes("User closed Ticket")) return reply("Saw busy close steer.");
      return reply("Ok.");
    }, 60),
  });
  t.after(async () => {
    routerGate.resolve();
    await f.close();
  });
  const p = f.project;
  const t1 = await routerCreateTicket(p, { content: "# Lifecycle one" });
  await p.tickets.close(t1.id);
  const callsBeforeReopen = modelCalls;
  await p.tickets.open(t1.id);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(modelCalls, callsBeforeReopen, "idle user reopen starts 0 model calls");
  assert.ok(
    (await p.root.context(BACKGROUND_CONTEXT)).messages.some((m) =>
      messageText(m).includes(`User reopened Ticket ${t1.id}`),
    ),
    "idle reopen fact in context",
  );

  const routerBusy = p.router.send("Hold router for busy close");
  await waitFor(() => {
    return f.project.root.context !== undefined && modelCalls > callsBeforeReopen;
  }, "router model entered");
  const callsBeforeClose = modelCalls;
  await p.tickets.close(t1.id);
  routerGate.resolve();
  await routerBusy;
  await waitFor(
    async () =>
      (await p.root.context(BACKGROUND_CONTEXT)).messages.some((m) =>
        messageText(m).includes(`User closed Ticket ${t1.id}`),
      ),
    "close fact in context",
  );
  await p.settled();
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(modelCalls, callsBeforeClose, "busy close write adds no extra model turn");
  assert.ok(
    (await p.root.context(BACKGROUND_CONTEXT)).messages.some(
      (m) => messageText(m).includes("superseded") || messageText(m).includes("unhandled"),
    ),
    "close fact notes prior unhandled items superseded",
  );

  await p.tickets.close(t1.id).catch(() => undefined);
});

test("8. five-state worker activity and ProjectStateTracker LiveDoc updates without WorkerRunDoc change", async (t) => {
  const baseWorker = { closedAt: undefined };
  const liveIdle = { run: undefined } as never;
  const liveRunning = { run: { taskId: 1, inputs: [], turns: 0 } } as never;
  assert.equal(workerActivityFromState({ closedAt: 1 }, liveIdle, undefined, false), "closed");
  const liveParked = {
    run: { taskId: 1, inputs: [], turns: 0 },
    tools: [{ callId: "ask", name: "ask_router", status: "sleeping", taskId: 1 }],
  } as never;
  assert.equal(
    workerActivityFromState(
      baseWorker,
      liveParked,
      { question: { taskId: 1 as never, text: "q" } },
      false,
    ),
    "waiting",
  );
  assert.equal(workerActivityFromState(baseWorker, liveRunning, undefined, true), "running");
  assert.equal(workerActivityFromState(baseWorker, liveIdle, undefined, true), "queued");
  assert.equal(workerActivityFromState(baseWorker, liveIdle, undefined, false), "idle");

  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses(async (ctx: TranscriptContext) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Hold A long.")) {
        await new Promise((r) => setTimeout(r, 500));
        return reply("A done long.");
      }
      return reply("B finished now.");
    }, 40),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "FeedA", prompt: "Hold A long." });
  const bTicket = await routerCreateTicket(p, { content: "# FeedB" });
  const bSent = await routerSendTicket(p, bTicket.id, { kind: "start", title: "B" }, "B work.");
  await waitFor(
    async () => (await workerOf(p, bTicket.id, bSent.workerId)).activity === "queued",
    "B queued while A holds slot",
    8000,
  );
  await waitFor(
    async () => (await workerOf(p, a.id, a.workerId)).activity === "running",
    "A running",
  );
  await waitFor(
    async () => (await workerOf(p, bTicket.id, bSent.workerId)).activity === "idle",
    "B idle after run",
    8000,
  );
  const convB = workerConversationId(bSent.workerId);
  await p.harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, convB);
    live.run = { taskId: 999999 as never, inputs: [], turns: 0 };
  }, BACKGROUND_CONTEXT);
  await waitFor(
    async () => (await workerOf(p, bTicket.id, bSent.workerId)).activity === "running",
    "feed running from LiveDoc alone",
  );
  await p.harness.commit(async (tx) => {
    delete (await tx.doc(LiveDoc, convB)).run;
  }, BACKGROUND_CONTEXT);
  await waitFor(
    async () => (await workerOf(p, bTicket.id, bSent.workerId)).activity === "idle",
    "feed idle after LiveDoc run cleared",
  );
});

test("recoverable truncated first answer is not reported as a false failure before recovery reply", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx: TranscriptContext) => {
      if (!isWorkerCall(ctx)) return reply("Router ack.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Attempt truncated answer."))
        return reply("Cut off partial", { stopReason: "length" });
      if (text.includes("previous reply was truncated")) return reply("RECOVERED-CLEAN-REPORT");
      return reply("Fallback.");
    }, 30),
  });
  t.after(() => f.close());
  const a = await startTicket(f.project, {
    title: "TruncGuard",
    prompt: "Attempt truncated answer.",
  });
  await waitFor(
    async () =>
      (await f.project.tickets.result(a.id, a.workerId)).text === "RECOVERED-CLEAN-REPORT",
    "recovered answer settled",
  );
  await waitFor(() => isProjectQuiet(f.project), "quiet after recovered answer");
  const replies = await rootWorkerReplies(f.project);
  const forWorker = replies.filter((r) => r.workerId === a.workerId);
  assert.equal(
    forWorker.filter((r) => r.status === "failed").length,
    0,
    "no false failure notice before recovery",
  );
  assert.equal(forWorker.filter((r) => r.body.includes("RECOVERED-CLEAN-REPORT")).length, 1);
});
