import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { TicketId, ticketTodoProgress, WorkerId } from "@eevee/protocol";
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
  assert.equal(opened[0]?.text, "Opened t-1 · Plan");
  assert.deepEqual((await project.tickets.get(TicketId.from(1))).workers, []);
  const ticketId = TicketId.from(1);

  const toggled = await invoke([
    {
      name: "ticket",
      args: { action: "edit", ticketId, oldText: "- [ ] first", newText: "- [x] first" },
    },
  ]);
  assert.equal(toggled[0]?.isError, false);
  assert.equal(toggled[0]?.text, "Updated t-1 · Plan");
  assert.deepEqual(ticketTodoProgress((await project.tickets.get(ticketId)).content), {
    total: 3,
    completed: 1,
  });

  const unchanged = await invoke([
    { name: "ticket", args: { action: "edit", ticketId, oldText: "first", newText: "first" } },
  ]);
  assert.equal(unchanged[0]?.text, "Unchanged t-1 · Plan");

  const badEdits = await invoke([
    { name: "ticket", args: { action: "edit", ticketId, oldText: "absent", newText: "x" } },
    { name: "ticket", args: { action: "edit", ticketId, oldText: "- [ ] dup", newText: "x" } },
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

  const closeBlocked = await invoke([{ name: "ticket", args: { action: "close", ticketId } }]);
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

  const closedTicket = await invoke([{ name: "ticket", args: { action: "close", ticketId } }]);
  assert.equal(closedTicket[0]?.isError, false);
  assert.equal(closedTicket[0]?.text, "Closed t-1 · Plan");
  const afterClose = await project.tickets.get(ticketId);
  assert.ok(afterClose.workers.every((worker) => worker.closedAt !== undefined));
  const firstClosedAt = afterClose.closedAt;
  assert.ok(firstClosedAt !== undefined);
  const closedAgain = await invoke([{ name: "ticket", args: { action: "close", ticketId } }]);
  assert.equal(closedAgain[0]?.isError, false);
  assert.equal((await project.tickets.get(ticketId)).closedAt, firstClosedAt);

  const editClosed = await invoke([
    { name: "ticket", args: { action: "edit", ticketId, oldText: "first", newText: "second" } },
  ]);
  assert.equal(editClosed[0]?.isError, true);
  assert.match(editClosed[0]?.text ?? "", /is closed/);
  assert.doesNotMatch(editClosed[0]?.text ?? "", /reopen/i);

  const reopened = await invoke([{ name: "ticket", args: { action: "open", ticketId } }]);
  assert.equal(reopened[0]?.isError, false);
  const afterReopen = await project.tickets.get(ticketId);
  assert.equal(afterReopen.closedAt, undefined);
  assert.deepEqual(
    afterReopen.workers.map((worker) => worker.closedAt !== undefined),
    [true, true],
  );

  const readView = await invoke([{ name: "read", args: { path: `eevee:${ticketId}` } }]);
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
  assert.ok(lines.length <= 21, `bounded list returned ${lines.length} lines`);
  assert.ok(lines.some((line) => line.includes(`${ticketId} [open]`)));
  const listQuery = await invoke([{ name: "ticket", args: { action: "list", query: "Plan" } }]);
  assert.match(listQuery[0]?.text ?? "", /t-1 \[open\] Plan/);
  assert.doesNotMatch(listQuery[0]?.text ?? "", /Extra 1/);
});

test("ProjectHandle.tickets user facade open, closeWorker, close and delete work without user edit", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => fauxAssistantMessage("reply"), 20),
  });
  t.after(() => f.close());
  const { project } = f;
  assert.equal(project.tickets.delete.length, 1);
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

  const closed = await project.tickets.close(created.id);
  assert.ok(closed.closedAt !== undefined);
  assert.ok(closed.workers.every((worker) => worker.closedAt !== undefined));
  const reopened = await project.tickets.open(created.id);
  assert.equal(reopened.closedAt, undefined);
  assert.ok(reopened.workers.every((worker) => worker.closedAt !== undefined));

  await project.tickets.close(created.id);
  await waitForTicketWorkerCleanup(project, await project.tickets.get(created.id));
  const deletedId = await project.tickets.delete(created.id);
  assert.equal(deletedId, created.id);
  await assert.rejects(project.tickets.get(created.id), { code: "ticket_not_found" });
  assert.equal((await project.tickets.list()).length, 0);
});
