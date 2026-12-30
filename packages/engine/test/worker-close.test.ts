import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  contentText,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
  getSystemMessageText,
} from "@earendil-works/pi-ai";
import {
  API_PREFIX,
  type ProjectId,
  TASK_NOTIFICATION_ENTRY_KIND,
  type TicketId,
  type WorkerId,
} from "@eevee/protocol";
import {
  createRouterWork,
  startTestEngine,
  ticketMutation,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

const nodeBin = JSON.stringify(process.execPath.replace(/\\/g, "/"));
const longService = `${nodeBin} -e 'console.log("api-svc"); setInterval(()=>{},1000)'`;

async function closeAfterCleanup<T>(close: () => Promise<T>): Promise<T> {
  let result: T | undefined;
  await waitFor(async () => {
    try {
      result = await close();
      return true;
    } catch (error) {
      if (error && typeof error === "object" && "status" in error && error.status === 409)
        return false;
      throw error;
    }
  }, "Ticket closes once Worker cleanup settles");
  assert.ok(result !== undefined);
  return result;
}

test("HTTP Board close refuses active tasks without mutating Worker, then stopTasks closes and allows Ticket close/delete", async () => {
  await withTempDir(async (ws) => {
    await withTestEngine(async ({ client, engine, faux }) => {
      assert.ok(faux);
      const brain: FauxResponseFactory = (ctx) => {
        const last = ctx.messages.findLast((m) => m.role !== "system");
        const text = last ? contentText(last.content) : "";
        if (text.includes("start-api-svc")) {
          return fauxAssistantMessage(
            [fauxToolCall("bash", { command: longService, async: true })],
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
      const started = await work.send(
        ticket.id,
        { kind: "start", profile: "Balanced", title: "Svc" },
        "start-api-svc",
      );
      const workerId = started.workerId;

      await waitFor(async () => {
        const current = await client.getTicket(projectId, ticket.id);
        if (current.ticket.workers[0]?.activity !== "idle" || current.ticket.activeTasks !== 1)
          return false;
        const { tasks } = await client.listTasks(projectId, {
          kind: "worker",
          ticketId: ticket.id,
          workerId,
        });
        return tasks[0]?.status === "running";
      }, "worker replied with a running background task");

      const owner = { kind: "worker", ticketId: ticket.id, workerId } as const;
      const [active] = (await client.listProjectTasks(projectId, { status: "active" })).tasks;
      const startedRevisions = (await client.getProjectState(projectId)).revisions;
      assert.ok(startedRevisions?.projectTasks);
      assert.equal(startedRevisions.routerTasks, 0);
      assert.ok(active);
      assert.deepEqual(active.owner, owner);
      assert.equal(active.status, "running");
      await assert.rejects(client.lookupTask(projectId, { kind: "router" }, active.id), {
        status: 404,
      });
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

      const closed = await closeAfterCleanup(async () =>
        client.closeTicket(
          projectId,
          ticket.id,
          ticketMutation((await client.getTicket(projectId, ticket.id)).ticket.revision),
        ),
      );
      assert.ok(closed.ticket.closedAt !== undefined);
      const stoppedRevisions = (await client.getProjectState(projectId)).revisions;
      assert.ok(stoppedRevisions && stoppedRevisions.projectTasks > startedRevisions.projectTasks);
      assert.equal(stoppedRevisions.taskOwners, startedRevisions.taskOwners);
      const finished = await client.lookupTask(projectId, undefined, active.id);
      assert.deepEqual(finished.task.owner, owner);
      assert.equal(finished.task.status, "cancelled");
      assert.deepEqual(await client.lookupTask(projectId, owner, active.id), finished);
      const deleted = await client.deleteTicket(
        projectId,
        ticket.id,
        ticketMutation(closed.ticket.revision),
      );
      assert.equal(deleted.id, ticket.id);
      assert.deepEqual((await client.listProjectTasks(projectId)).tasks, []);
      assert.ok((await client.getProjectState(projectId)).revisions?.taskOwners);
      await assert.rejects(client.lookupTask(projectId, undefined, active.id), { status: 404 });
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
      const started = await work.send(
        ticket.id,
        { kind: "start", profile: "Balanced", title: "Plain" },
        "do work",
      );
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

test("strict HTTP close refuses without partial Worker closes and individual stopTasks closes compose safely", async () => {
  await withTempDir(async (ws) => {
    await withTestEngine(async ({ client, engine, faux, url }) => {
      assert.ok(faux);
      const longTask = `${nodeBin} -e 'setInterval(()=>{},1000)'`;
      const brain: FauxResponseFactory = (ctx) => {
        const last = ctx.messages.findLast((m) => m.role !== "system");
        const text = last ? contentText(last.content) : "";
        if (text.includes("start-two-cascade-svcs")) {
          return fauxAssistantMessage([fauxToolCall("bash", { command: longTask, async: true })], {
            stopReason: "toolUse",
          });
        }
        if (last?.role === "toolResult") return fauxAssistantMessage("Service up.");
        return fauxAssistantMessage("Ack.");
      };
      faux.setResponses(Array.from({ length: 30 }, () => brain));
      const projectId = (await client.createProject({ workspaces: [ws], title: "StrictCloseAPI" }))
        .project.id;
      using work = await createRouterWork(engine, projectId);
      const ticket = await work.create({ content: "# Strict close HTTP" });
      const first = await work.send(
        ticket.id,
        { kind: "start", profile: "Balanced", title: "W1" },
        "start-two-cascade-svcs",
      );
      await waitFor(async () => {
        const current = await client.getTicket(projectId, ticket.id);
        return current.ticket.workers[0]?.activity === "idle" && current.ticket.activeTasks === 1;
      }, "w1 replied with active task");
      const second = await work.send(
        ticket.id,
        { kind: "start", profile: "Balanced", title: "W2" },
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
      assert.ok(first.workerId !== second.workerId);

      const closeUrl = `${url}${API_PREFIX}/projects/${projectId}/tickets/${ticket.id}/close`;
      const refused = await fetch(closeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(ticketMutation(ticket.revision)),
      });
      assert.equal(refused.status, 409);
      const afterRefusal = await client.getTicket(projectId, ticket.id);
      assert.equal(afterRefusal.ticket.closedAt, undefined);
      assert.ok(afterRefusal.ticket.workers.every((w) => w.closedAt === undefined));
      assert.equal(afterRefusal.ticket.activeTasks, 2);

      const cascadeUrl = `${url}${API_PREFIX}/projects/${projectId}/tickets/${ticket.id}/close-cascade`;
      const cascade = await fetch(cascadeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stopTasks: true }),
      });
      assert.equal(cascade.status, 404);
      assert.ok(
        (await client.getTicket(projectId, ticket.id)).ticket.workers.every(
          (w) => w.closedAt === undefined,
        ),
      );

      const closedFirst = await client.closeWorker(projectId, ticket.id, first.workerId, {
        stopTasks: true,
      });
      assert.equal(closedFirst.closed, true);
      await waitFor(
        async () => (await client.getTicket(projectId, ticket.id)).ticket.activeTasks === 1,
        "first Worker task stopped",
      );
      const afterFirst = await client.getTicket(projectId, ticket.id);
      assert.equal(afterFirst.ticket.closedAt, undefined);
      assert.ok(
        afterFirst.ticket.workers.find((w) => w.id === first.workerId)?.closedAt !== undefined,
      );
      assert.equal(
        afterFirst.ticket.workers.find((w) => w.id === second.workerId)?.closedAt,
        undefined,
      );
      await assert.rejects(
        client.closeTicket(projectId, ticket.id, ticketMutation(afterFirst.ticket.revision)),
        (error: unknown) => {
          assert.ok(
            error && typeof error === "object" && "status" in error && error.status === 409,
          );
          return true;
        },
      );
      assert.ok(
        (await client.getTicket(projectId, ticket.id)).ticket.workers.find(
          (w) => w.id === second.workerId,
        )?.closedAt === undefined,
      );

      await client.closeWorker(projectId, ticket.id, second.workerId, { stopTasks: true });
      const closed = await closeAfterCleanup(async () =>
        client.closeTicket(
          projectId,
          ticket.id,
          ticketMutation((await client.getTicket(projectId, ticket.id)).ticket.revision),
        ),
      );
      assert.ok(closed.ticket.closedAt !== undefined);
      assert.ok(closed.ticket.workers.every((w) => w.closedAt !== undefined));
      await waitFor(async () => {
        const current = await client.getTicket(projectId, ticket.id);
        return current.ticket.activeTasks === 0;
      }, "all tasks cleaned");
      const deleted = await client.deleteTicket(
        projectId,
        ticket.id,
        ticketMutation(closed.ticket.revision),
      );
      assert.equal(deleted.id, ticket.id);
    });
  });
});

test("normal Engine close cancels background tasks and tells their Worker and Router after restart", async () => {
  await withTempDir(async (dir) => {
    const home = `${dir}/home`;
    const isProcessAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== "ESRCH";
      }
    };
    const isRouter = (ctx: Parameters<FauxResponseFactory>[0]) => {
      const system = ctx.messages[0];
      return system?.role === "system" && getSystemMessageText(system).includes("Eevee's Router");
    };
    const service = (file: string) =>
      `${nodeBin} -e 'require("fs").writeFileSync(${JSON.stringify(`${dir.replace(/\\/g, "/")}/${file}`)}, String(process.pid)); setInterval(()=>{},1000)'`;
    const respond = (ctx: Parameters<FauxResponseFactory>[0]) => {
      const last = ctx.messages.findLast((m) => m.role !== "system");
      const text = last ? contentText(last.content) : "";
      if (!isRouter(ctx) && text.includes("worker-start-engine-svc")) {
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: service("worker.pid"), async: true })],
          { stopReason: "toolUse" },
        );
      }
      if (isRouter(ctx) && text.includes("router-start-engine-svc")) {
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: service("router.pid"), async: true })],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage(isRouter(ctx) ? "Router ok." : "Worker ready.");
    };

    let projectId: ProjectId;
    let ticketId: TicketId;
    let workerId: WorkerId;
    let workerPid = 0;
    let routerPid = 0;
    let firstEngineSawCancel = 0;
    const first = await startTestEngine({
      dir,
      dataDir: home,
      responseFactory: (ctx) => {
        const last = ctx.messages.findLast((m) => m.role !== "system");
        if (last && contentText(last.content).includes("cancelled because Eevee shut down"))
          firstEngineSawCancel++;
        return respond(ctx);
      },
    });
    try {
      projectId = (await first.client.createProject({ workspaces: [dir], title: "EngineClose" }))
        .project.id;
      using work = await createRouterWork(first.engine, projectId);
      const ticket = await work.create({ content: "# Engine close tasks\n" });
      ticketId = ticket.id;
      const started = await work.send(
        ticket.id,
        { kind: "start", profile: "Balanced", title: "Svc" },
        "worker-start-engine-svc",
      );
      workerId = started.workerId;
      await first.client.sendRouterMessage(projectId, { text: "router-start-engine-svc" });
      const owner = { kind: "worker" as const, ticketId, workerId };
      await waitFor(async () => {
        const w = await first.client.getWorkerResult(projectId, ticket.id, workerId);
        const wt = (await first.client.listTasks(projectId, owner, { status: "active" })).tasks;
        const rt = (
          await first.client.listTasks(projectId, { kind: "router" }, { status: "active" })
        ).tasks;
        return (
          w.text === "Worker ready." &&
          wt.some((t) => t.status === "running") &&
          rt.some((t) => t.status === "running")
        );
      }, "Worker and Router background tasks running");
      await waitFor(async () => {
        const wp = Number(await readFile(`${dir}/worker.pid`, "utf8").catch(() => "0"));
        const rp = Number(await readFile(`${dir}/router.pid`, "utf8").catch(() => "0"));
        if (!wp || !rp) return false;
        workerPid = wp;
        routerPid = rp;
        return true;
      }, "service pid files written");
      assert.ok(isProcessAlive(workerPid) && isProcessAlive(routerPid));
    } finally {
      await first.close();
    }

    assert.equal(firstEngineSawCancel, 0);
    assert.ok(
      !isProcessAlive(workerPid),
      `worker OS process ${workerPid} exited during Engine close`,
    );
    assert.ok(
      !isProcessAlive(routerPid),
      `router OS process ${routerPid} exited during Engine close`,
    );

    const notified = { router: 0, worker: 0 };
    const second = await startTestEngine({
      dir,
      dataDir: home,
      responseFactory: (ctx) => {
        const last = ctx.messages.findLast((m) => m.role !== "system");
        if (last && contentText(last.content).includes("cancelled because Eevee shut down"))
          notified[isRouter(ctx) ? "router" : "worker"]++;
        return respond(ctx);
      },
    });
    try {
      await second.foreground.recovery;
      if (!projectId || !ticketId || !workerId) throw new Error("project ids not initialized");
      const owner = { kind: "worker" as const, ticketId, workerId };
      const workerTasks = await second.client.listTasks(projectId, owner, { status: "all" });
      const routerTasks = await second.client.listTasks(
        projectId,
        { kind: "router" },
        { status: "all" },
      );
      assert.deepEqual(
        workerTasks.tasks.map((t) => t.status),
        ["cancelled"],
      );
      assert.deepEqual(
        routerTasks.tasks.map((t) => t.status),
        ["cancelled"],
      );
      await waitFor(
        async () => (await second.client.getTicket(projectId, ticketId)).ticket.activeTasks === 0,
        "activeTasks zero",
      );
      await waitFor(
        () => notified.router === 1 && notified.worker === 1,
        "Router and Worker each hear about their cancelled task",
      );
      const { entries } = await second.client.listAgentEntries(projectId, {
        kind: "worker",
        ticketId,
        workerId,
      });
      const notices = entries.filter((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND);
      assert.equal(notices.length, 1);
      assert.match(JSON.stringify(notices[0]), /"cancelReason":"shutdown"/);
    } finally {
      await second.close();
    }
  });
});
