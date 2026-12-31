import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { TicketId, ticketTodoProgress, WorkerId } from "@eevee/protocol";
import { AgentScheduleDoc } from "../src/docs.ts";
import { createRouterTicketTool } from "../src/extensions/router-ticket.ts";
import { routerTicketViewInTx } from "../src/router-tickets.ts";
import { requireTicketInTx } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCloseTicket,
  routerCreateTicket,
  routerEditTicket,
  routerSendTicket,
  userCloseTicket,
  userDeleteTicket,
  userOpenTicket,
  waitFor,
  waitForTicketWorkerCleanup,
} from "./project-fixture.ts";

const nodeBin = JSON.stringify(process.execPath.replaceAll("\\", "/"));
const serviceCmd = (label: string) =>
  `${nodeBin} -e "console.log('${label}'); setInterval(()=>{},1000)"`;

test("ticket tool implements Markdown open, edit, close, list and atomic idle close lifecycle", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.endsWith("W2 task")) {
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: serviceCmd("w2-service"), async: true })],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "user" && text.startsWith("Invoke ")) {
        const calls = JSON.parse(text.slice(7)) as {
          name: string;
          args: Record<string, unknown>;
        }[];
        return fauxAssistantMessage(
          calls.map((item) =>
            fauxToolCall(item.name, item.args as Parameters<typeof fauxToolCall>[1]),
          ),
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult") return fauxAssistantMessage("Tool turn done.");
      if (text.includes("W1 task")) return fauxAssistantMessage("W1 finished.");
      if (text.includes("W2 task")) return fauxAssistantMessage("W2 finished.");
      return fauxAssistantMessage("Ok.");
    }, 100),
  });
  t.after(() => f.close());
  const { project } = f;
  const toolResults = async () =>
    (await project.root.entries({ order: "ascending" }, 1000, undefined, BACKGROUND_CONTEXT)).items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "toolResult")
      .map((message) => ({
        name: message.toolName,
        details: message.details,
        isError: message.isError,
        text: messageText(message),
      }));

  const invoke = async (calls: { name: string; args: Record<string, unknown> }[]) => {
    await waitFor(() => isProjectQuiet(project), "quiet before invoke");
    const beforeCount = (await toolResults()).length;
    await project.router.send(`Invoke ${JSON.stringify(calls)}`);
    await waitFor(
      async () => (await toolResults()).length >= beforeCount + calls.length,
      "tool results",
    );
    await waitFor(() => isProjectQuiet(project), "quiet after invoke");
    return (await toolResults()).slice(beforeCount, beforeCount + calls.length);
  };

  const opened = await invoke([
    {
      name: "ticket",
      args: { action: "open", content: "# Plan\n\n- [ ] first\n- [ ] dup\n- [ ] dup\n" },
    },
  ]);
  assert.equal(opened[0]?.isError, false);
  assert.equal(opened[0]?.text, "Opened t-1 · Plan · revision 1");
  assert.deepEqual((await project.tickets.get(TicketId.from(1))).workers, []);
  const ticketId = TicketId.from(1);

  const toggled = await invoke([
    {
      name: "ticket",
      args: {
        action: "edit",
        ticketId,
        revision: 1,
        edits: [{ oldText: "- [ ] first", newText: "- [x] first" }],
      },
    },
  ]);
  assert.equal(toggled[0]?.isError, false);
  assert.equal(toggled[0]?.text, "Updated t-1 · Plan · revision 2");
  assert.deepEqual(ticketTodoProgress((await project.tickets.get(ticketId)).content), {
    total: 3,
    completed: 1,
  });

  const unchanged = await invoke([
    {
      name: "ticket",
      args: {
        action: "edit",
        ticketId,
        revision: 2,
        edits: [{ oldText: "first", newText: "first" }],
      },
    },
  ]);
  assert.equal(unchanged[0]?.text, "Unchanged t-1 · Plan · revision 2");

  const badEdits = await invoke([
    {
      name: "ticket",
      args: {
        action: "edit",
        ticketId,
        revision: 2,
        edits: [{ oldText: "absent", newText: "x" }],
      },
    },
    {
      name: "ticket",
      args: {
        action: "edit",
        ticketId,
        revision: 2,
        edits: [{ oldText: "- [ ] dup", newText: "x" }],
      },
    },
  ]);
  assert.ok(badEdits.every((result) => result.isError));
  assert.match(badEdits[0]?.text ?? "", /oldText was not found/);
  assert.match(badEdits[1]?.text ?? "", /occurs 2 times/);
  for (const result of badEdits) assert.doesNotMatch(result.text, /Read eevee:|retry/);

  await invoke([
    {
      name: "worker",
      args: { action: "start", ticketId, title: "W1", prompt: "W1 task", profile: "Balanced" },
    },
    {
      name: "worker",
      args: { action: "start", ticketId, title: "W2", prompt: "W2 task", profile: "Balanced" },
    },
  ]);
  const w2Initial = (await project.tickets.get(ticketId)).workers.find((w) => w.title === "W2");
  assert.ok(w2Initial);
  const w2Id = WorkerId.parse(w2Initial.id);
  const w2Owner = { kind: "worker" as const, ticketId, workerId: w2Id };
  await waitFor(async () => {
    const active = await project.backgroundTasks.list(w2Owner, { status: "active" });
    const workers = (await project.tickets.get(ticketId)).workers;
    return (
      active.length > 0 &&
      workers.length === 2 &&
      workers.every((worker) => worker.activity === "idle")
    );
  }, "both Workers idle with W2 background task active");
  await waitFor(() => isProjectQuiet(project), "quiet with active background task");

  const closeBlocked = await invoke([
    { name: "ticket", args: { action: "close", ticketId, revision: 2 } },
  ]);
  assert.equal(closeBlocked[0]?.isError, true);
  assert.match(closeBlocked[0]?.text ?? "", new RegExp(`${w2Id} .*active background tasks`));
  assert.doesNotMatch(closeBlocked[0]?.text ?? "", /use worker close/);
  assert.equal((await project.tickets.get(ticketId)).closedAt, undefined);
  const afterRefusal = await project.tickets.get(ticketId);
  assert.ok(afterRefusal.workers.every((worker) => worker.closedAt === undefined));

  const activeTasks = await project.backgroundTasks.list(w2Owner, { status: "active" });
  for (const task of activeTasks) await project.backgroundTasks.kill(w2Owner, task.id);
  await waitFor(async () => {
    const workers = (await project.tickets.get(ticketId)).workers;
    return (
      (await project.tickets.get(ticketId)).activeTasks === 0 &&
      workers.every((worker) => worker.activity === "idle")
    );
  }, "background tasks cleared and Workers idle");
  await waitFor(() => isProjectQuiet(project), "quiet after killing tasks");

  const closedTicket = await invoke([
    { name: "ticket", args: { action: "close", ticketId, revision: 2 } },
  ]);
  assert.equal(closedTicket[0]?.isError, false);
  assert.equal(closedTicket[0]?.text, "Closed t-1 · Plan · revision 3");
  const afterClose = await project.tickets.get(ticketId);
  assert.ok(afterClose.workers.every((worker) => worker.closedAt !== undefined));
  const firstClosedAt = afterClose.closedAt;
  assert.ok(firstClosedAt !== undefined);
  const closedAgain = await invoke([
    { name: "ticket", args: { action: "close", ticketId, revision: 3 } },
  ]);
  assert.equal(closedAgain[0]?.isError, false);
  assert.equal((await project.tickets.get(ticketId)).closedAt, firstClosedAt);

  const editClosed = await invoke([
    {
      name: "ticket",
      args: {
        action: "edit",
        ticketId,
        revision: 3,
        edits: [{ oldText: "first", newText: "second" }],
      },
    },
  ]);
  assert.equal(editClosed[0]?.isError, true);
  assert.match(editClosed[0]?.text ?? "", /is closed/);
  assert.doesNotMatch(editClosed[0]?.text ?? "", /reopen/i);

  const reopened = await invoke([
    { name: "ticket", args: { action: "open", ticketId, revision: 3 } },
  ]);
  assert.equal(reopened[0]?.isError, false);
  const afterReopen = await project.tickets.get(ticketId);
  assert.equal(afterReopen.closedAt, undefined);
  assert.deepEqual(
    afterReopen.workers.map((worker) => worker.closedAt !== undefined),
    [true, true],
  );

  const readView = await invoke([{ name: "open", args: { ref: `eevee:${ticketId}` } }]);
  assert.equal(readView[0]?.isError, false);
  assert.match(readView[0]?.text ?? "", /# Plan/);
  assert.match(readView[0]?.text ?? "", /- \[x\] first/);
  assert.match(readView[0]?.text ?? "", /Open Workers: 0/);

  for (let i = 0; i < 25; i++) {
    const extra = await routerCreateTicket(project, { content: `# Extra ${i}\n` });
    await routerCloseTicket(project, extra.id);
  }
  const listAll = await invoke([{ name: "ticket", args: { action: "list" } }]);
  const lines = listAll[0]?.text.split("\n").filter((line) => line.startsWith("- ")) ?? [];
  assert.equal(lines.length, 21);
  assert.match(listAll[0]?.text ?? "", /20 most recently closed of 25 matching closed Tickets/);
  assert.partialDeepStrictEqual(listAll[0]?.details, { truncated: true });
  assert.ok(lines.some((line) => line.includes(`${ticketId} [open]`)));
  assert.ok(lines.every((line) => /revision \d+/.test(line)));
  const listQuery = await invoke([{ name: "ticket", args: { action: "list", query: "Plan" } }]);
  assert.match(listQuery[0]?.text ?? "", /t-1 \[open\] Plan/);
  assert.match(listQuery[0]?.text ?? "", /revision 4/);
  assert.doesNotMatch(listQuery[0]?.text ?? "", /Extra 1/);
});

test("the Ticket view keeps every open Worker discoverable and counts closed Workers separately", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { project } = f;
  const ticket = await routerCreateTicket(project, { content: "# Capacity" });
  const view = () =>
    project.harness.commit(
      async (tx) => routerTicketViewInTx(tx, await requireTicketInTx(tx, ticket.id)),
      BACKGROUND_CONTEXT,
    );
  const workers = [];
  for (let i = 1; i <= 21; i++) {
    const { workerId } = await routerSendTicket(
      project,
      ticket.id,
      { kind: "start", profile: "Balanced", title: `Member ${i}` },
      "Wait",
    );
    workers.push(workerId);
    if (i === 20) assert.doesNotMatch(await view(), /omitted|Other open/);
  }
  const body = await view();
  assert.equal(body.match(/\[queued\]/g)?.length, 20);
  assert.ok(body.includes(`Other open Workers (1): ${workers[20]}`));
  assert.doesNotMatch(body, /closed Worker/i);
  assert.ok(workers[0]);
  await project.router.work.closeWorker(workers[0], "router", BACKGROUND_CONTEXT);
  const mixed = await view();
  assert.match(mixed, /Open Workers: 20/);
  assert.match(mixed, /1 closed Worker omitted/);
  assert.doesNotMatch(mixed, /Other open/);
});

test("ticket model tool batches edits, targets guidance, closes with final edits and enforces revisions", async (t) => {
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses(() => fauxAssistantMessage("Idle."), 20),
  });
  t.after(() => f.close());
  const { project } = f;
  const tool = createRouterTicketTool({ mutate: project.router.work.mutate });
  assert.equal(tool.replay, "safe");
  let nextTask = 500_000;
  const run = (args: Record<string, unknown>) =>
    tool.execute(
      args as Parameters<typeof tool.execute>[0],
      {
        taskId: ++nextTask,
        snapshot: project.harness.snapshot.bind(project.harness),
      } as unknown as ToolExecutionApi,
      BACKGROUND_CONTEXT,
    );
  const textOf = (result: Awaited<ReturnType<typeof tool.execute>>) =>
    "output" in result
      ? (result.output ?? []).map((part) => ("text" in part ? part.text : "")).join("")
      : "";

  const created = await run({ action: "open", content: "# Plan\n\nDraft start.\n" });
  assert.equal(created.isError ?? false, false);
  assert.match(textOf(created), /Opened t-1 .*revision 1/);
  assert.equal((created.structuredOutput as { revision: number }).revision, 1);
  assert.deepEqual(created.details, {
    ticketId: "t-1",
    title: "Plan",
    revision: 1,
    changed: true,
  });
  const listed = await run({ action: "list" });
  assert.match(textOf(listed), /revision 1/);

  const missingRevision = await run({
    action: "edit",
    ticketId: "t-1",
    edits: [{ oldText: "Draft start.", newText: "New start." }],
  });
  assert.equal(missingRevision.isError, true);
  assert.match(textOf(missingRevision), /revision/);
  const legacyEdit = await run({
    action: "edit",
    ticketId: "t-1",
    revision: 1,
    oldText: "Draft start.",
    newText: "New start.",
  });
  assert.equal(legacyEdit.isError, true);

  const startedA = await routerSendTicket(
    project,
    TicketId.from(1),
    { kind: "start", profile: "Balanced", title: "A" },
    "Initial A",
  );
  const startedB = await routerSendTicket(
    project,
    TicketId.from(1),
    { kind: "start", profile: "Balanced", title: "B" },
    "Initial B",
  );
  const queueBefore = await project.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT);
  const invalidGuidance = await run({
    action: "edit",
    ticketId: "t-1",
    revision: 1,
    edits: [{ oldText: "Draft start.", newText: "Must roll back." }],
    guidance: [
      { workerId: startedA.workerId, message: "Use home." },
      { workerId: WorkerId.from(999999), message: "Unknown worker." },
    ],
  });
  assert.equal(invalidGuidance.isError, true);
  assert.doesNotMatch(textOf(invalidGuidance), /Guidance queued/);
  assert.equal((await project.tickets.get(TicketId.from(1))).revision, 1);
  assert.deepEqual(
    await project.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT),
    queueBefore,
  );

  const edited = await run({
    action: "edit",
    ticketId: "t-1",
    revision: 1,
    edits: [
      { oldText: "Draft start.", newText: "Start at home." },
      { oldText: "# Plan", newText: "# Plan v2" },
    ],
    guidance: [{ workerId: startedA.workerId, message: "Old start void; use home." }],
  });
  assert.equal(edited.isError ?? false, false);
  assert.match(textOf(edited), /Updated t-1 .*revision 2/);
  assert.ok(textOf(edited).endsWith(`Guidance queued for ${startedA.workerId}.`));
  const afterEdit = await project.tickets.get(TicketId.from(1));
  assert.equal(afterEdit.content, "# Plan v2\n\nStart at home.\n");
  assert.equal(afterEdit.revision, 2);
  const afterEditQueue = await project.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT);
  const guidanceItems =
    afterEditQueue?.items.filter(
      (item) => item.kind === "message" && item.content === "Old start void; use home.",
    ) ?? [];
  assert.equal(guidanceItems.length, 1);
  assert.equal(guidanceItems[0]?.conversationId, workerConversationId(startedA.workerId));
  assert.equal(
    afterEditQueue?.items.filter(
      (item) =>
        item.kind === "message" && item.conversationId === workerConversationId(startedB.workerId),
    ).length,
    0,
  );

  const noop = await run({
    action: "edit",
    ticketId: "t-1",
    revision: 2,
    edits: [{ oldText: "Start at home.", newText: "Start at home." }],
    guidance: [{ workerId: startedA.workerId, message: "Should not be sent." }],
  });
  assert.equal(noop.isError ?? false, false);
  assert.match(textOf(noop), /Unchanged t-1 .*revision 2/);
  assert.ok(textOf(noop).endsWith("No guidance queued."));
  assert.deepEqual(noop.details, {
    ticketId: "t-1",
    title: "Plan v2",
    revision: 2,
    changed: false,
  });
  assert.equal((await project.tickets.get(TicketId.from(1))).revision, 2);
  assert.deepEqual(
    await project.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT),
    afterEditQueue,
  );

  const stale = await run({
    action: "edit",
    ticketId: "t-1",
    revision: 1,
    edits: [{ oldText: "home", newText: "Projects" }],
  });
  assert.equal(stale.isError, true);
  assert.equal((await project.tickets.get(TicketId.from(1))).revision, 2);

  const closingTicket = await run({ action: "open", content: "# Wrap\n\nDraft close.\n" });
  assert.match(textOf(closingTicket), /revision 1/);
  const closed = await run({
    action: "close",
    ticketId: "t-2",
    revision: 1,
    edits: [{ oldText: "Draft close.", newText: "Verified close." }],
  });
  assert.equal(closed.isError ?? false, false);
  assert.match(textOf(closed), /Closed t-2 .*revision 2/);
  const closedView = await project.tickets.get(TicketId.from(2));
  assert.ok(closedView.closedAt !== undefined);
  assert.equal(closedView.revision, 2);
  assert.match(closedView.content, /Verified close\./);

  const editClosed = await run({
    action: "edit",
    ticketId: "t-2",
    revision: 2,
    edits: [{ oldText: "Verified", newText: "Draft" }],
  });
  assert.equal(editClosed.isError, true);
  const reopenStale = await run({ action: "open", ticketId: "t-2", revision: 1 });
  assert.equal(reopenStale.isError, true);
  const reopened = await run({ action: "open", ticketId: "t-2", revision: 2 });
  assert.equal(reopened.isError ?? false, false);
  assert.match(textOf(reopened), /revision 3/);
  assert.equal((await project.tickets.get(TicketId.from(2))).closedAt, undefined);
});

test("ProjectHandle.tickets user facade open, closeWorker, close and delete work without user edit", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => fauxAssistantMessage("reply"), 20),
  });
  t.after(() => f.close());
  const { project } = f;
  assert.equal(project.tickets.delete.length, 2);
  assert.equal("stop" in project.tickets, false);
  assert.equal("edit" in project.tickets, false);
  assert.equal("closeCascade" in project.tickets, false);
  assert.equal("events" in project.tickets, false);
  assert.equal("setAside" in project.tickets, false);

  const created = await routerCreateTicket(project, { content: "# Board\n\nitem one\n" });
  const { workerId } = await routerSendTicket(
    project,
    created.id,
    { kind: "start", profile: "Balanced", title: "Board worker" },
    "Board prompt",
  );
  await waitFor(() => isProjectQuiet(project), "Worker replied");

  const edited = await routerEditTicket(project, created.id, {
    oldText: "item one",
    newText: "item two",
  });
  assert.match(edited.content, /item two/);

  const { ticket: closedWorker } = await project.tickets.closeWorker(created.id, workerId);
  const w = closedWorker.workers.find((worker) => worker.id === workerId);
  assert.ok(w && w.closedAt !== undefined);
  assert.equal(w.activity, "closed");
  assert.ok(w.reply?.entryId, "closing from Board keeps latest reply pointer");
  await project.tickets.closeWorker(created.id, workerId);
  await waitForTicketWorkerCleanup(project, await project.tickets.get(created.id));

  const closed = await userCloseTicket(project, created.id);
  assert.ok(closed.closedAt !== undefined);
  assert.ok(closed.workers.every((worker) => worker.closedAt !== undefined));
  const reopened = await userOpenTicket(project, created.id);
  assert.equal(reopened.closedAt, undefined);
  assert.ok(reopened.workers.every((worker) => worker.closedAt !== undefined));

  await userCloseTicket(project, created.id);
  await waitForTicketWorkerCleanup(project, await project.tickets.get(created.id));
  const deletedId = await userDeleteTicket(project, created.id);
  assert.equal(deletedId, created.id);
  await assert.rejects(project.tickets.get(created.id), { code: "ticket_not_found" });
  assert.equal((await project.tickets.list()).length, 0);
});
