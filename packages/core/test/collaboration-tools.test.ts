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

test("ticket tool implements Markdown open, edit, close, list and read lifecycle", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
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
  assert.match(opened[0]?.text ?? "", /Opened t-1 \[open\] Plan/);
  const ticketId = TicketId.from(1);

  const toggled = await invoke([
    {
      name: "ticket",
      args: { action: "edit", ticketId, oldText: "- [ ] first", newText: "- [x] first" },
    },
  ]);
  assert.equal(toggled[0]?.isError, false);
  assert.deepEqual(ticketTodoProgress((await project.tickets.get(ticketId)).content), {
    total: 3,
    completed: 1,
  });

  const badEdits = await invoke([
    { name: "ticket", args: { action: "edit", ticketId, oldText: "absent", newText: "x" } },
    { name: "ticket", args: { action: "edit", ticketId, oldText: "- [ ] dup", newText: "x" } },
  ]);
  assert.ok(badEdits.every((result) => result.isError));
  assert.match(badEdits[0]?.text ?? "", /oldText was not found/);
  assert.match(badEdits[1]?.text ?? "", /occurs 2 times/);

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
  await waitFor(() => isProjectQuiet(project), "two Workers idle");
  const initialWorkers = (await project.tickets.get(ticketId)).workers;
  assert.equal(initialWorkers.length, 2);
  const [w1, w2] = initialWorkers;
  assert.ok(w1 && w2);
  const w1Id = WorkerId.parse(w1.id);
  const w2Id = WorkerId.parse(w2.id);

  const closeBlocked = await invoke([{ name: "ticket", args: { action: "close", ticketId } }]);
  assert.equal(closeBlocked[0]?.isError, true);
  assert.match(closeBlocked[0]?.text ?? "", /Workers remain open/);
  assert.match(closeBlocked[0]?.text ?? "", new RegExp(w1Id));
  assert.match(closeBlocked[0]?.text ?? "", new RegExp(w2Id));

  const closedW1 = await invoke([{ name: "worker", args: { action: "close", workerId: w1Id } }]);
  assert.equal(closedW1[0]?.isError, false);
  const stillBlocked = await invoke([{ name: "ticket", args: { action: "close", ticketId } }]);
  assert.equal(stillBlocked[0]?.isError, true);
  assert.doesNotMatch(stillBlocked[0]?.text ?? "", new RegExp(`${w1Id}[,.]`));

  await invoke([{ name: "worker", args: { action: "close", workerId: w2Id } }]);
  const closedTicket = await invoke([{ name: "ticket", args: { action: "close", ticketId } }]);
  assert.equal(closedTicket[0]?.isError, false);
  const firstClosedAt = (await project.tickets.get(ticketId)).closedAt;
  assert.ok(firstClosedAt !== undefined);
  const closedAgain = await invoke([{ name: "ticket", args: { action: "close", ticketId } }]);
  assert.equal(closedAgain[0]?.isError, false);
  assert.equal((await project.tickets.get(ticketId)).closedAt, firstClosedAt);

  const editClosed = await invoke([
    { name: "ticket", args: { action: "edit", ticketId, oldText: "first", newText: "second" } },
  ]);
  assert.equal(editClosed[0]?.isError, true);
  assert.match(editClosed[0]?.text ?? "", /is closed/);

  const reopened = await invoke([{ name: "ticket", args: { action: "open", ticketId } }]);
  assert.equal(reopened[0]?.isError, false);
  const afterReopen = await project.tickets.get(ticketId);
  assert.equal(afterReopen.closedAt, undefined);
  assert.deepEqual(
    afterReopen.workers.map((worker) => worker.closedAt !== undefined),
    [true, true],
  );

  const readView = await invoke([{ name: "ticket", args: { action: "read", ticketId } }]);
  assert.match(readView[0]?.text ?? "", /# Plan/);
  assert.match(readView[0]?.text ?? "", /- \[x\] first/);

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
    { kind: "start", title: "Board worker" },
    "Board prompt",
  );
  await waitFor(() => isProjectQuiet(project), "Worker replied");

  const edited = await routerEditTicket(project, created.id, {
    oldText: "item one",
    newText: "item two",
  });
  assert.match(edited.content, /item two/);
  await assert.rejects(project.tickets.close(created.id), /Workers remain open/);

  const { ticket: closedWorker } = await project.tickets.closeWorker(created.id, workerId);
  const w = closedWorker.workers.find((worker) => worker.id === workerId);
  assert.ok(w && w.closedAt !== undefined);
  assert.equal(w.activity, "closed");
  assert.ok(w.reply?.entryId, "closing from Board keeps latest reply pointer");
  await project.tickets.closeWorker(created.id, workerId);

  const closed = await project.tickets.close(created.id);
  assert.ok(closed.closedAt !== undefined);
  const reopened = await project.tickets.open(created.id);
  assert.equal(reopened.closedAt, undefined);

  await project.tickets.close(created.id);
  await waitForTicketWorkerCleanup(project, await project.tickets.get(created.id));
  const deletedId = await project.tickets.delete(created.id);
  assert.equal(deletedId, created.id);
  await assert.rejects(project.tickets.get(created.id), { code: "ticket_not_found" });
  assert.equal((await project.tickets.list()).length, 0);
});
