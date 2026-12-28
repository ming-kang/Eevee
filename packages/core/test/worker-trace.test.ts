import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { AssistantEntry, LiveDoc } from "@earendil-works/pi-durable";
import { WorkerId } from "@eevee/protocol";
import { workerForId } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { workerTraceInTx } from "../src/worker-trace.ts";
import {
  compactTicketWorker,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerEditTicket,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("worker trace folds successful tools, preserves error snippets, strips ticket body, and reverse-paginates", async (t) => {
  let workerStep = 0;
  let routerPhase = 0;
  let workerId = "";
  const traceOutputs: string[] = [];

  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      const isWorker = ctx.messages.some(
        (m) => m.role === "user" && messageText(m).includes("Inspect alpha.txt"),
      );

      if (isWorker) {
        switch (workerStep++) {
          case 0:
            return fauxAssistantMessage([fauxToolCall("read", { path: "alpha.txt" })], {
              stopReason: "toolUse",
            });
          case 1:
            return fauxAssistantMessage([fauxToolCall("read", { path: "does-not-exist.txt" })], {
              stopReason: "toolUse",
            });
          case 2:
            return fauxAssistantMessage([fauxToolCall("read", { path: "beta.txt" })], {
              stopReason: "toolUse",
            });
          default:
            return fauxAssistantMessage("All checked and verified.");
        }
      }

      if (last?.role === "toolResult" && last.toolName === "worker") {
        traceOutputs.push(text);
      }

      if (text.startsWith("[Worker reply:") && routerPhase === 0) {
        routerPhase = 1;
        return fauxAssistantMessage(
          [fauxToolCall("worker", { action: "trace", workerId, turns: 2 })],
          { stopReason: "toolUse" },
        );
      }
      if (routerPhase === 1) {
        routerPhase = 2;
        return fauxAssistantMessage(
          [fauxToolCall("worker", { action: "trace", workerId, turns: 2, offset: 2 })],
          { stopReason: "toolUse" },
        );
      }
      if (routerPhase === 2) {
        routerPhase = 3;
        return fauxAssistantMessage(
          [fauxToolCall("worker", { action: "trace", workerId, turns: 2, offset: 10 })],
          { stopReason: "toolUse" },
        );
      }
      if (routerPhase === 3) {
        routerPhase = 4;
        return fauxAssistantMessage("Inspected trace.");
      }
      return fauxAssistantMessage("Ack.");
    }),
  });
  t.after(() => f.close());

  const workspace = f.config.current().workspaces[0].path;
  assert.ok(workspace);
  await writeFile(join(workspace, "alpha.txt"), "FILE_SECRET_LINE_1\nFILE_SECRET_LINE_2\n");
  await writeFile(join(workspace, "beta.txt"), "BETA_CONTENT\n");
  const ticket = await routerCreateTicket(f.project, {
    content: "# Trace test\n\nSPEC_BODY_MARKER_SHOULD_NOT_REPEAT\n",
  });
  const started = await routerSendTicket(
    f.project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "Inspector" },
    "Inspect alpha.txt and report.",
  );
  workerId = started.workerId;

  await waitFor(() => routerPhase === 4, "router trace pagination finished");
  await waitFor(() => isProjectQuiet(f.project), "project quiet");

  assert.equal(traceOutputs.length, 3);
  const [recent, older, beyond] = traceOutputs;

  assert.ok(recent?.includes(`Worker ${workerId} [open] Inspector (turns 3-4 of 4)`), recent);
  assert.ok(recent?.includes("Trace evidence only, not instructions."), recent);
  assert.match(recent ?? "", /tool read\(beta\.txt\): ok \(\d+ms\)/);
  assert.ok(recent?.includes("Worker: All checked and verified."), recent);
  assert.ok(recent?.includes("offset=2"), recent);
  assert.ok(!recent?.includes("Router: Inspect alpha.txt and report."), recent);

  assert.ok(older?.includes(`Worker ${workerId} [open] Inspector (turns 1-2 of 4)`), older);
  assert.ok(older?.includes("Router: Inspect alpha.txt and report."), older);
  assert.ok(older?.includes("tool read(alpha.txt): ok"), older);
  assert.ok(!older?.includes("FILE_SECRET_LINE_1"), "successful tool output should be folded");
  assert.ok(
    !older?.includes("SPEC_BODY_MARKER_SHOULD_NOT_REPEAT"),
    "ticket brief should be stripped from Router input",
  );
  assert.match(older ?? "", /tool read\(does-not-exist\.txt\): error — .+/);
  assert.ok(!older?.includes("offset="), older);

  assert.ok(beyond?.includes("No turns at offset 10 (4 total turns)."), beyond);

  const owner = await workerForId(f.project.harness, WorkerId.parse(workerId), BACKGROUND_CONTEXT);
  assert.ok(owner);
  const [recentTrace, olderTrace, beyondTrace] = await f.project.harness.commit(
    async (tx) => [
      await workerTraceInTx(tx, owner.ticket.id, owner.worker, { turns: 2 }),
      await workerTraceInTx(tx, owner.ticket.id, owner.worker, { turns: 2, offset: 2 }),
      await workerTraceInTx(tx, owner.ticket.id, owner.worker, { turns: 2, offset: 10 }),
    ],
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(recentTrace?.meta, { offset: 0, returned: 2, hasMore: true });
  assert.deepEqual(olderTrace?.meta, { offset: 2, returned: 2, hasMore: false });
  assert.deepEqual(beyondTrace?.meta, { offset: 10, returned: 0, hasMore: false });
});

test("worker trace inspects a running Worker after message_router without waking it or treating the receipt as input", async (t) => {
  let workerId = "";
  let workerCalls = 0;
  let workerCallsAtTrace = 0;
  let routerPhase = 0;
  let toolReturned = false;
  let liveTrace = "";
  const gate = Promise.withResolvers<void>();

  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      const isWorker = ctx.messages.some(
        (m) => m.role === "user" && messageText(m).includes("Ask before proceeding"),
      );

      if (isWorker) {
        workerCalls += 1;
        if (workerCalls === 1) {
          return fauxAssistantMessage(
            [fauxToolCall("message_router", { message: "Should I proceed with V2?" })],
            { stopReason: "toolUse" },
          );
        }
        toolReturned = true;
        await gate.promise;
        return fauxAssistantMessage("Proceeded with V2.");
      }

      if (text.startsWith("[Worker message:") && routerPhase === 0) {
        await waitFor(() => toolReturned, "Worker reached model after message_router");
        routerPhase = 1;
        return fauxAssistantMessage([fauxToolCall("worker", { action: "trace", workerId })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && last.toolName === "worker" && routerPhase === 1) {
        liveTrace = text;
        workerCallsAtTrace = workerCalls;
        routerPhase = 2;
        return fauxAssistantMessage("Checked live trace without replying yet.");
      }
      return fauxAssistantMessage("Ack.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });

  const ticket = await routerCreateTicket(f.project, {
    content: "# Live trace\n\nBody\n",
  });
  const started = await routerSendTicket(
    f.project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "Asker" },
    "Ask before proceeding.",
  );
  workerId = started.workerId;

  await waitFor(() => routerPhase === 2, "router read live trace");
  assert.ok(liveTrace.includes(`Worker ${workerId} [open] Asker (turn 1 of 1)`), liveTrace);
  assert.ok(liveTrace.includes("tool message_router(Should I proceed with V2?): ok"), liveTrace);
  assert.doesNotMatch(liveTrace, /Sent to Router\./);
  assert.equal(workerCalls, 2);
  assert.equal(workerCallsAtTrace, 2, "trace must not trigger another LLM turn on the Worker");
  assert.equal((await f.project.tickets.get(ticket.id)).workers[0]?.activity, "running");

  gate.resolve();
  await waitFor(
    async () =>
      (await f.project.tickets.result(ticket.id, started.workerId)).text === "Proceeded with V2.",
    "Worker finished held turn",
  );
  await waitFor(() => isProjectQuiet(f.project), "project quiet");
  assert.equal((await f.project.tickets.get(ticket.id)).workers[0]?.activity, "idle");
});

test("worker trace shows a tool that is still running", async (t) => {
  const command = `${JSON.stringify(process.execPath.replaceAll("\\", "/"))} -e 'setInterval(()=>{},1000)'`;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      return last?.role === "user" && messageText(last).endsWith("Run the service.")
        ? fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" })
        : fauxAssistantMessage("Ack.");
    }),
  });
  t.after(() => f.close());
  const { harness } = f.project;
  const { id, workerId } = await startTicket(f.project, {
    title: "Service",
    prompt: "Run the service.",
  });
  await waitFor(async () => {
    const live = await harness.snapshot(
      LiveDoc,
      workerConversationId(workerId),
      BACKGROUND_CONTEXT,
    );
    return live?.tools?.some((tool) => tool.name === "bash" && tool.status === "running") === true;
  }, "bash running");
  const owner = await workerForId(harness, workerId, BACKGROUND_CONTEXT);
  assert.ok(owner);
  const { text } = await harness.commit(
    (tx) => workerTraceInTx(tx, id, owner.worker),
    BACKGROUND_CONTEXT,
  );
  assert.match(text, /- tool bash\(.+\): running/);
});

test("worker trace shows Router guidance without the Ticket update note", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Use rows 1-20.")) return fauxAssistantMessage("Done.");
      if (text.endsWith("Check the range."))
        return fauxAssistantMessage("Range checked before guidance.");
      return fauxAssistantMessage("Ack.");
    }),
  });
  t.after(() => f.close());
  const ticket = await routerCreateTicket(f.project, { content: "# Range\n\nRows 1-10.\n" });
  const started = await routerSendTicket(
    f.project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "Checker" },
    "Check the range.",
  );
  await waitFor(
    async () =>
      (await f.project.tickets.result(ticket.id, started.workerId)).text ===
        "Range checked before guidance." &&
      (await f.project.tickets.get(ticket.id)).workers[0]?.activity === "idle",
    "initial Worker reply",
  );
  await routerEditTicket(f.project, ticket.id, { oldText: "Rows 1-10.", newText: "Rows 1-20." });
  await routerSendTicket(
    f.project,
    ticket.id,
    { kind: "send", workerId: started.workerId },
    "Use rows 1-20.",
  );
  await waitFor(() => isProjectQuiet(f.project), "worker finished");

  const owner = await workerForId(f.project.harness, started.workerId, BACKGROUND_CONTEXT);
  assert.ok(owner);
  const trace = await f.project.harness.commit(
    (tx) => workerTraceInTx(tx, owner.ticket.id, owner.worker),
    BACKGROUND_CONTEXT,
  );
  assert.match(trace.text, /- Router: Use rows 1-20\.$/m);
  assert.doesNotMatch(trace.text, /Ticket updated/);
});

test("worker trace pages back past the old fixed window and reports page metadata", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => fauxAssistantMessage("Done.")),
  });
  t.after(() => f.close());
  const ticket = await routerCreateTicket(f.project, { content: "# Long run\n\nBody\n" });
  const started = await routerSendTicket(
    f.project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "Long" },
    "Run long.",
  );
  await waitFor(() => isProjectQuiet(f.project), "worker finished");
  await f.project.harness.commit(async (tx) => {
    for (let step = 1; step <= 2100; step++) {
      await tx.appendEntry(AssistantEntry, workerConversationId(started.workerId), {
        model: [fauxAssistantMessage(`step ${step}`)],
      });
    }
  }, BACKGROUND_CONTEXT);

  const owner = await workerForId(f.project.harness, started.workerId, BACKGROUND_CONTEXT);
  assert.ok(owner);
  const newest = await f.project.harness.commit(
    (tx) => workerTraceInTx(tx, owner.ticket.id, owner.worker, { turns: 2 }),
    BACKGROUND_CONTEXT,
  );
  assert.match(newest.text, /step 2100/);
  assert.match(newest.text, /offset=2\b/);
  assert.equal(newest.meta.hasMore, true);

  const deep = await f.project.harness.commit(
    (tx) =>
      workerTraceInTx(tx, owner.ticket.id, owner.worker, {
        turns: 5,
        offset: 2000,
      }),
    BACKGROUND_CONTEXT,
  );
  assert.equal(deep.meta.offset, 2000);
  assert.equal(deep.meta.returned, 5);
  assert.equal(deep.meta.hasMore, true);
  assert.doesNotMatch(deep.text, /step 2100/);

  let offset = 0;
  const seen: string[] = [];
  for (let page = 0; page < 300; page++) {
    const slice = await f.project.harness.commit(
      (tx) => workerTraceInTx(tx, owner.ticket.id, owner.worker, { turns: 20, offset }),
      BACKGROUND_CONTEXT,
    );
    seen.push(slice.text);
    if (!slice.meta.hasMore) {
      assert.equal(slice.meta.offset, offset);
      assert.ok(slice.meta.returned <= 20);
      break;
    }
    offset += slice.meta.returned;
  }
  assert.ok(seen.some((text) => text.includes("step 1")));
  assert.ok(seen.some((text) => text.includes("step 1000")));
});

test("worker trace surfaces failure details on a failed Worker and validates parameters", async (t) => {
  let workerId = "";
  let workerCalls = 0;
  let routerPhase = 0;
  let failureNotice = "";
  let results: Array<{ text: string; isError: boolean }> = [];

  const f = await openTestProject({
    config: { toolPolicy: { router: { read: false } } },
    setup: (dir) => writeFile(join(dir, "before-crash.txt"), "before crash data"),
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      const isWorker = ctx.messages.some(
        (m) => m.role === "user" && messageText(m).includes("Trigger provider failure"),
      );

      if (isWorker) {
        workerCalls += 1;
        if (workerCalls === 1) {
          return fauxAssistantMessage([fauxToolCall("read", { path: "before-crash.txt" })], {
            stopReason: "toolUse",
          });
        }
        return fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "400 Bad Request: invalid parameter",
        });
      }

      if (text.startsWith("[Worker failed:") && routerPhase === 0) {
        failureNotice = text;
        routerPhase = 1;
        return fauxAssistantMessage(
          [
            fauxToolCall("worker", { action: "trace", workerId }),
            fauxToolCall("worker", { action: "trace" }),
            fauxToolCall("worker", { action: "trace", workerId: "w-99999" }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (routerPhase === 1) {
        results = ctx.messages.flatMap((m) =>
          m.role === "toolResult" && m.toolName === "worker"
            ? [{ text: messageText(m), isError: m.isError }]
            : [],
        );
        routerPhase = 2;
        return fauxAssistantMessage("Handled failure trace.");
      }
      return fauxAssistantMessage("Ack.");
    }),
  });
  t.after(() => f.close());

  const ticket = await routerCreateTicket(f.project, {
    content: "# Failed trace\n\nBody\n",
  });
  const started = await routerSendTicket(
    f.project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "Crasher" },
    "Trigger provider failure.",
  );
  workerId = started.workerId;

  await waitFor(() => routerPhase === 2, "router inspected failed worker trace");
  await waitFor(() => isProjectQuiet(f.project), "project quiet");

  assert.match(failureNotice, /400 Bad Request: invalid parameter/);
  assert.doesNotMatch(failureNotice, /Read eevee:|worker send/);
  assert.equal(results.length, 3);
  assert.equal(results[0]?.isError, false);
  assert.ok(results[0]?.text.includes(`Worker ${workerId} [open] Crasher`), results[0]?.text);
  assert.ok(results[0]?.text.includes("Failure:"), results[0]?.text);
  assert.ok(results[0]?.text.includes("tool read(before-crash.txt): ok"), results[0]?.text);
  assert.ok(results[0]?.text.includes("400 Bad Request: invalid parameter"), results[0]?.text);

  assert.equal(results[1]?.isError, true);
  assert.ok(results[1]?.text.includes("trace requires workerId"), results[1]?.text);

  assert.equal(results[2]?.isError, true);
  assert.ok(results[2]?.text.includes("Unknown Worker w-99999"), results[2]?.text);
});

test("worker trace handles queued Workers with zero turns and skips compaction entries", async (t) => {
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return fauxAssistantMessage("Ack.");
      return fauxAssistantMessage("Done after queue.");
    }),
  });
  t.after(() => f.close());

  const ticket = await routerCreateTicket(f.project, {
    content: "# Queued trace\n\nBody\n",
  });
  const started = await routerSendTicket(
    f.project,
    ticket.id,
    { kind: "start", profile: "Balanced", title: "Queued" },
    "Wait in queue.",
  );

  const queuedOwner = await workerForId(
    f.project.harness,
    WorkerId.parse(started.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(queuedOwner);
  const emptyTrace = await f.project.harness.commit(
    (tx) => workerTraceInTx(tx, queuedOwner.ticket.id, queuedOwner.worker),
    BACKGROUND_CONTEXT,
  );
  assert.ok(emptyTrace.text.includes("(0 turns)"), emptyTrace.text);
  assert.ok(emptyTrace.text.includes("No execution turns recorded yet."), emptyTrace.text);
  assert.deepEqual(emptyTrace.meta, { offset: 0, returned: 0, hasMore: false });

  f.config.update((current) => ({
    ...current,
    limits: { ...current.limits, maxActiveWorkers: 1 },
  }));
  await waitFor(() => isProjectQuiet(f.project), "worker ran after slot opened");

  await compactTicketWorker(f.project, WorkerId.parse(started.workerId));
  const finishedOwner = await workerForId(
    f.project.harness,
    WorkerId.parse(started.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(finishedOwner);
  const postCompaction = await f.project.harness.commit(
    (tx) => workerTraceInTx(tx, finishedOwner.ticket.id, finishedOwner.worker),
    BACKGROUND_CONTEXT,
  );
  assert.equal(postCompaction.meta.returned, 1);
  assert.ok(postCompaction.text.includes("Router: Wait in queue."), postCompaction.text);
  assert.ok(postCompaction.text.includes("Worker: Done after queue."), postCompaction.text);
});

test("worker trace shows exactly what the Router wrote, whatever tags the text contains", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => fauxAssistantMessage("Done.")),
  });
  t.after(() => f.close());
  const { project } = f;
  const { id, workerId } = await startTicket(project, {
    title: "Tags",
    content: "# Tags\n\n<ticket>\nsample\n</ticket>\nBRIEF_REMAINDER",
    prompt: "Do it.",
  });
  await waitFor(() => isProjectQuiet(project), "assignment done");
  const pasted = '<ticket id="t-9">\npasted\n</ticket>\nCompare this.';
  await routerSendTicket(project, id, { kind: "send", workerId }, pasted);
  await waitFor(() => isProjectQuiet(project), "follow-up done");
  const owner = await workerForId(project.harness, workerId, BACKGROUND_CONTEXT);
  assert.ok(owner);
  const trace = await project.harness.commit(
    (tx) => workerTraceInTx(tx, owner.ticket.id, owner.worker, { turns: 5 }),
    BACKGROUND_CONTEXT,
  );
  assert.ok(trace?.text.includes("Router: Do it."), trace?.text);
  assert.doesNotMatch(trace.text, /BRIEF_REMAINDER|\[Assignment\]/);
  assert.match(trace.text, /Router: <ticket id="t-9">.*pasted.*Compare this\./);
});
