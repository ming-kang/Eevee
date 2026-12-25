import assert from "node:assert/strict";
import { test } from "node:test";
import {
  contentText,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { createRouterWork, waitFor, withTempDir, withTestEngine } from "./helpers.ts";

const nodeBin = JSON.stringify(process.execPath.replace(/\\/g, "/"));
const longService = `${nodeBin} -e 'console.log("api-svc"); setInterval(()=>{},1000)'`;

test("HTTP Board close refuses active tasks without mutating Worker, then stopTasks closes and allows Ticket close/delete", async () => {
  await withTempDir(async (ws) => {
    await withTestEngine(async ({ client, engine, faux }) => {
      assert.ok(faux);
      const brain: FauxResponseFactory = (ctx) => {
        const last = ctx.messages.findLast((m) => m.role !== "system");
        const text = last ? contentText(last.content) : "";
        if (text.includes("start-api-svc")) {
          return fauxAssistantMessage(
            [fauxToolCall("bash", { command: longService, background: true })],
            { stopReason: "toolUse" },
          );
        }
        if (last?.role === "toolResult") return fauxAssistantMessage("Service is running.");
        return fauxAssistantMessage("Noted.");
      };
      faux.setResponses(Array.from({ length: 30 }, () => brain));
      const projectId = (await client.createProject({ workspaces: [ws], title: "CloseAPI" }))
        .project.id;
      using work = await createRouterWork(engine, projectId);
      const ticket = await work.create({ content: "# Close API" });
      const started = await work.send(ticket.id, { kind: "start", title: "Svc" }, "start-api-svc");
      const workerId = started.workerId;

      await waitFor(async () => {
        const current = await client.getTicket(projectId, ticket.id);
        return current.ticket.workers[0]?.activity === "idle" && current.ticket.activeTasks === 1;
      }, "worker replied with active background task");

      const refused = await client.closeWorker(projectId, ticket.id, workerId);
      assert.equal(refused.closed, false);
      assert.equal(refused.reason, "background_tasks_active");
      assert.equal(refused.tasks?.length, 1);
      assert.equal(refused.tasks?.[0]?.status, "running");
      assert.match(refused.tasks?.[0]?.command ?? "", /api-svc/);
      const stillOpen = refused.ticket.workers.find((w) => w.id === workerId);
      assert.equal(stillOpen?.closedAt, undefined);
      assert.equal(stillOpen?.activity, "idle");

      const forced = await client.closeWorker(projectId, ticket.id, workerId, { stopTasks: true });
      assert.equal(forced.closed, true);
      assert.ok(forced.ticket.workers.find((w) => w.id === workerId)?.closedAt !== undefined);
      await waitFor(async () => {
        const current = await client.getTicket(projectId, ticket.id);
        return current.ticket.activeTasks === 0 && current.ticket.workers[0]?.activity === "closed";
      }, "scheduler teardown stops tasks after stopTasks close");

      const closed = await client.closeTicket(projectId, ticket.id);
      assert.ok(closed.ticket.closedAt !== undefined);
      const deleted = await client.deleteTicket(projectId, ticket.id);
      assert.equal(deleted.id, ticket.id);
    });
  });
});

test("HTTP Board close without tasks closes directly", async () => {
  await withTempDir(async (ws) => {
    await withTestEngine(async ({ client, engine, faux }) => {
      assert.ok(faux);
      faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("Done.")));
      const projectId = (await client.createProject({ workspaces: [ws], title: "ClosePlain" }))
        .project.id;
      using work = await createRouterWork(engine, projectId);
      const ticket = await work.create({ content: "# Plain" });
      const started = await work.send(ticket.id, { kind: "start", title: "Plain" }, "do work");
      await waitFor(async () => {
        const current = await client.getTicket(projectId, ticket.id);
        return current.ticket.workers[0]?.activity === "idle";
      }, "worker replied");
      const closed = await client.closeWorker(projectId, ticket.id, started.workerId);
      assert.equal(closed.closed, true);
      assert.ok(closed.ticket.workers[0]?.closedAt !== undefined);
    });
  });
});

test("HTTP server cascade close refuses without partial Worker closes and stopTasks cascade closes all atomically", async () => {
  await withTempDir(async (ws) => {
    await withTestEngine(async ({ client, engine, faux }) => {
      assert.ok(faux);
      const longTask = `${nodeBin} -e 'setInterval(()=>{},1000)'`;
      const brain: FauxResponseFactory = (ctx) => {
        const last = ctx.messages.findLast((m) => m.role !== "system");
        const text = last ? contentText(last.content) : "";
        if (text.includes("start-two-cascade-svcs")) {
          return fauxAssistantMessage(
            [fauxToolCall("bash", { command: longTask, background: true })],
            { stopReason: "toolUse" },
          );
        }
        if (last?.role === "toolResult") return fauxAssistantMessage("Cascade svc up.");
        return fauxAssistantMessage("Ack.");
      };
      faux.setResponses(Array.from({ length: 30 }, () => brain));
      const projectId = (await client.createProject({ workspaces: [ws], title: "CascadeAPI" }))
        .project.id;
      using work = await createRouterWork(engine, projectId);
      const ticket = await work.create({ content: "# Cascade HTTP" });
      const first = await work.send(
        ticket.id,
        { kind: "start", title: "W1" },
        "start-two-cascade-svcs",
      );
      await waitFor(async () => {
        const current = await client.getTicket(projectId, ticket.id);
        return current.ticket.workers[0]?.activity === "idle" && current.ticket.activeTasks === 1;
      }, "w1 replied with active task");
      const second = await work.send(
        ticket.id,
        { kind: "start", title: "W2" },
        "start-two-cascade-svcs",
      );
      await waitFor(async () => {
        const current = await client.getTicket(projectId, ticket.id);
        return (
          current.ticket.workers.length === 2 &&
          current.ticket.workers.every((w) => w.closedAt === undefined) &&
          current.ticket.activeTasks === 2
        );
      }, "both workers open with tasks");

      const refused = await client.closeTicketCascade(projectId, ticket.id);
      assert.equal(refused.closed, false);
      if (!refused.closed) {
        assert.equal(refused.reason, "background_tasks_active");
        assert.equal(refused.tasks.length, 2);
      }
      assert.equal(refused.ticket.closedAt, undefined);
      assert.ok(refused.ticket.workers.every((w) => w.closedAt === undefined));
      const midState = await client.getTicket(projectId, ticket.id);
      assert.equal(midState.ticket.closedAt, undefined);
      assert.ok(midState.ticket.workers.every((w) => w.closedAt === undefined));

      const forced = await client.closeTicketCascade(projectId, ticket.id, { stopTasks: true });
      assert.equal(forced.closed, true);
      assert.ok(forced.ticket.closedAt !== undefined);
      assert.ok(forced.ticket.workers.every((w) => w.closedAt !== undefined));
      assert.ok(first.workerId !== second.workerId);

      await waitFor(async () => {
        const current = await client.getTicket(projectId, ticket.id);
        return current.ticket.activeTasks === 0;
      }, "all tasks cleaned by scheduler after Ticket closed");
      const deleted = await client.deleteTicket(projectId, ticket.id);
      assert.equal(deleted.id, ticket.id);
    });
  });
});
