import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { type ConversationId, UsageDoc } from "@earendil-works/pi-durable";
import { deriveProjectActivitySummary, RouterOutboxDoc } from "@eevee/core";
import {
  isReport,
  type ProjectActivitySummary,
  type ProjectId,
  type TicketId,
  ticketActivity,
  WorkerId,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import {
  createRouterWork,
  lastMessage,
  messageText,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";
import { saveReportArgs } from "./report-workflow.ts";

async function openSummaryStream(client: EeveeClient, projectId: ProjectId) {
  const abort = new AbortController();
  let latest: ProjectActivitySummary | undefined;
  const seen: number[] = [];
  const done = (async () => {
    for await (const event of client.streamProjectSummaries({ signal: abort.signal })) {
      const summary =
        event.type === "snapshot"
          ? event.summaries[projectId]
          : event.type === "summary" && event.projectId === projectId
            ? event.summary
            : undefined;
      if (!summary) continue;
      latest = summary;
      seen.push(summary.runningTicketCount);
    }
  })();
  return {
    async expectPending(count: number) {
      await waitFor(
        () => latest?.pendingQuestionCount === count,
        `summary: ${count} pending questions`,
      );
    },
    async expect(running: number) {
      await waitFor(() => latest?.runningTicketCount === running, `summary: ${running} running`);
      const state = deriveProjectActivitySummary(await client.getProjectState(projectId));
      assert.equal(state.runningTicketCount, running);
      assert.equal(latest?.blockedTicketCount, state.blockedTicketCount);
    },
    async close() {
      abort.abort();
      await done;
      assert.ok(seen.every((count) => count <= 1));
    },
  };
}

async function workerUsage(client: EeveeClient, projectId: ProjectId, ticketId: TicketId) {
  const totals = (await client.getProjectTicketUsage(projectId)).tickets[ticketId];
  assert.ok(totals && totals.totalTokens > 0);
  const { byRole } = await client.getProjectUsage(projectId);
  assert.deepEqual(byRole.worker, { totalTokens: totals.totalTokens, cost: totals.cost });
  return totals;
}

test("parallel Workers count as one running Ticket and usage is counted once across delegations and restart", async () => {
  await withTempDir(async (dir) => {
    const reviewWorkers: WorkerId[] = [];
    const saveCalls = new Map<WorkerId, ReturnType<typeof saveReportArgs>>();
    const workspace = join(dir, "workspace");
    await mkdir(workspace);
    const gates = new Map(["A", "B"].map((label) => [label, Promise.withResolvers<void>()]));
    const entered = new Set<string>();
    const responseFactory: FauxResponseFactory = async (context) => {
      const last = lastMessage(context);
      const text = last?.role === "user" ? messageText(last) : "";
      if (text === "Review deliveries") {
        return fauxAssistantMessage(
          reviewWorkers.map((workerId) => {
            const args = saveCalls.get(workerId);
            assert.ok(args);
            return fauxToolCall("report", args);
          }),
          { stopReason: "toolUse" },
        );
      }
      const label = text.split("\n").at(-1) ?? "";
      const gate = gates.get(label);
      if (gate) {
        entered.add(label);
        await gate.promise;
      }
      return fauxAssistantMessage(`${label} report`);
    };
    const options = { dir, maxActiveWorkers: 2, responseFactory };
    const saved = await withTestEngine(async ({ client, engine }) => {
      const projectId = (await client.createProject({ title: "Activity", workspaces: [workspace] }))
        .project.id;
      using work = await createRouterWork(engine, projectId);
      const ticketId = (await work.create({ title: "Shared Ticket" })).id;
      const ticket = async () => (await client.getTicket(projectId, ticketId)).ticket;
      using lease = await engine.acquireProject(projectId);
      const { handle } = lease;
      const workerTokens = async (workerId: WorkerId) => {
        const doc = await handle.harness.snapshot(
          UsageDoc,
          WorkerId.number(workerId) as ConversationId,
          BACKGROUND_CONTEXT,
        );
        assert.ok(doc);
        return [...Object.values(doc.models), ...Object.values(doc.tools)].reduce(
          (sum, usage) => sum + usage.totalTokens,
          0,
        );
      };
      const dispatch = (label: string) =>
        work.send(ticketId, { kind: "start", title: `Worker ${label}` }, label);
      let stream = await openSummaryStream(client, projectId);
      try {
        await stream.expect(0);
        const a = (await dispatch("A")).workerId;
        const b = (await dispatch("B")).workerId;
        await waitFor(() => entered.size === 2, "both Workers active");
        await stream.expect(1);
        const diagnostics = await client.getDiagnostics();
        assert.equal(
          diagnostics.projects.find((project) => project.id === projectId)?.runningTickets,
          1,
        );
        gates.get("A")?.resolve();
        await waitFor(
          async () => (await ticket()).workers.find((w) => w.id === a)?.status === "review",
          "A delivered",
        );
        await stream.expect(1);
        await stream.close();
        stream = await openSummaryStream(client, projectId);
        await stream.expect(1);
        gates.get("B")?.resolve();
        await waitFor(async () => ticketActivity(await ticket()) === "replied", "both delivered");
        const delivered = await ticket();
        assert.deepEqual(
          [a, b].map((id) => {
            const w = delivered.workers.find((item) => item.id === id);
            return [w?.status, w?.replySummary];
          }),
          [
            ["review", "A report"],
            ["review", "B report"],
          ],
        );
        await stream.expect(0);
        const before = await workerUsage(client, projectId, ticketId);
        const beforeA = await workerTokens(a);
        const beforeB = await workerTokens(b);
        assert.equal(before.totalTokens, beforeA + beforeB);
        const next = await work.send(
          ticketId,
          { kind: "start", title: "Worker A again" },
          "A again",
        );
        await waitFor(
          async () => ticketActivity(await ticket()) === "replied",
          "A delivered again",
        );
        const totals = await workerUsage(client, projectId, ticketId);
        assert.equal(await workerTokens(a), beforeA);
        assert.equal(await workerTokens(b), beforeB);
        const added = await workerTokens(next.workerId);
        assert.ok(added > 0);
        assert.equal(totals.totalTokens - before.totalTokens, added);
        await waitFor(async () => {
          await handle.settled();
          const outbox = await handle.harness.snapshot(RouterOutboxDoc, BACKGROUND_CONTEXT);
          return !handle.busy && !outbox?.pending.length;
        }, "Router received all reports");
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
        reviewWorkers.push(a, b, next.workerId);
        for (const workerId of reviewWorkers) {
          const { result } = await client.getTicketResult(projectId, ticketId, workerId);
          saveCalls.set(workerId, saveReportArgs(result, `Saved delivery ${workerId}`));
        }
        await client.sendRouterMessage(projectId, { text: "Review deliveries" });
        await waitFor(async () => {
          const current = await ticket();
          return reviewWorkers.every(
            (workerId) =>
              current.workers.find((worker) => worker.id === workerId)?.status === "reported",
          );
        }, "Router saved every report");
        const { results } = await client.listTicketResults(projectId, ticketId, {
          reportsOnly: true,
        });
        assert.equal(results.length, 3);
        assert.ok(results.every((result) => isReport(result)));
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
        const completed = await work.update(ticketId, {
          status: "done",
          acceptance: { reportWorkers: [b, next.workerId] },
        });
        return {
          projectId,
          ticketId,
          totals,
          accepted: completed.acceptance,
          workers: [
            [a, 1],
            [b, 2],
            [next.workerId, 3],
          ],
        };
      } finally {
        for (const gate of gates.values()) gate.resolve();
        await stream.close();
      }
    }, options);
    await withTestEngine(async ({ client }) => {
      const { projectId, ticketId } = saved;
      assert.deepEqual(await workerUsage(client, projectId, ticketId), saved.totals);
      const restored = (await client.getTicket(projectId, ticketId)).ticket;
      assert.equal(restored.status, "done");
      assert.deepEqual(restored.acceptance, saved.accepted);
      assert.deepEqual(
        restored.workers.map((worker) => [worker.id, worker.dispatchNo]),
        saved.workers,
      );
      const stream = await openSummaryStream(client, projectId);
      try {
        await stream.expect(0);
      } finally {
        await stream.close();
      }
    }, options);
  });
});

test("project summary stream propagates visible Router replies and ticket mentions endpoint indexes Router links", async () => {
  await withTempDir(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace);
    let ticketId: TicketId;
    const responseFactory: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      const text = last?.role === "user" ? messageText(last) : "";
      if (text === "Share summary") {
        return fauxAssistantMessage(`Summary ready in [Shared](eevee:${ticketId}).`);
      }
      return fauxAssistantMessage("OK.");
    };
    await withTestEngine(
      async ({ client, engine }) => {
        const projectId = (
          await client.createProject({ title: "Mentions", workspaces: [workspace] })
        ).project.id;
        using work = await createRouterWork(engine, projectId);
        ticketId = (await work.create({ title: "Shared" })).id;
        const abort = new AbortController();
        let latest: ProjectActivitySummary | undefined;
        const pump = (async () => {
          for await (const event of client.streamProjectSummaries({ signal: abort.signal })) {
            const summary =
              event.type === "snapshot"
                ? event.summaries[projectId]
                : event.type === "summary" && event.projectId === projectId
                  ? event.summary
                  : undefined;
            if (summary) latest = summary;
          }
        })();
        try {
          await waitFor(() => latest !== undefined, "initial summary");
          assert.equal(latest?.lastRouterReplyAt, undefined);
          await client.sendRouterMessage(projectId, { text: "Share summary" });
          await waitFor(
            () => typeof latest?.lastRouterReplyAt === "number" && latest.lastRouterReplyAt > 0,
            "summary stream receives lastRouterReplyAt",
          );
          const { mentions, more } = await client.listTicketMentions(projectId, ticketId);
          assert.equal(more, false);
          assert.equal(mentions.length, 1);
          assert.equal(mentions[0]?.role, "assistant");
          assert.match(mentions[0]?.excerpt ?? "", /Summary ready in Shared/);
        } finally {
          abort.abort();
          await pump;
        }
      },
      { dir, responseFactory },
    );
  });
});

test("failed activity writes never interrupt live events and retry the latest summary without more events", async () => {
  const errors: unknown[] = [];
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { id } = await engine.projects.create({ workspaces: [dir] });
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      const summaries = await openSummaryStream(client, id);
      const stream = client
        .streamProjectEvents(id, { signal: AbortSignal.timeout(10_000) })
        [Symbol.asyncIterator]();
      using db = new DatabaseSync(engine.layout.engineDb);
      try {
        const first = (await stream.next()).value;
        assert.ok(first?.type === "snapshot");
        await summaries.expectPending(0);
        assert.deepEqual(engine.store.listRecoveryProjectIds(), [id]);
        db.exec(
          "CREATE TRIGGER reject_activity BEFORE UPDATE OF activity_json ON projects BEGIN SELECT RAISE(ABORT, 'activity write rejected'); END",
        );
        for (const n of [1, 2]) {
          await project.questions.create({ items: [{ question: `Question ${n}?` }] });
          const frame = (await stream.next()).value;
          assert.ok(frame?.type === "change");
          assert.equal(frame.change.previousSeq, first.seq + n - 1);
          assert.equal(frame.change.seq, first.seq + n);
        }
        assert.equal((await client.getProjectState(id)).counts.pendingQuestions, 2);
        assert.equal(engine.snapshotAllSummaries()[id]?.pendingQuestionCount, 0);
        assert.match(String(errors[0]), /activity write rejected/);
        db.exec("DROP TRIGGER reject_activity");
        await summaries.expectPending(2);
        assert.equal(engine.snapshotAllSummaries()[id]?.pendingQuestionCount, 2);
        const row = db
          .prepare(
            "SELECT json_extract(activity_json, '$.pendingQuestionCount') AS n FROM projects WHERE id = ?",
          )
          .get(id);
        assert.equal(row?.n, 2);
      } finally {
        db.exec("DROP TRIGGER IF EXISTS reject_activity");
        await stream.return?.(undefined);
        await summaries.close();
      }
    },
    { userHomeDir: null, onPumpError: (_, error) => errors.push(error) },
  );
});

test("Worker usage survives deletion and restart whether or not daily usage was read", async () => {
  await withTempDir(async (dir) => {
    const options = { dir, userHomeDir: null, responseFactory: () => fauxAssistantMessage("Done") };
    const saved = await withTestEngine(async ({ client, engine }) => {
      const projects = [];
      for (const warm of [false, true]) {
        const { id } = await engine.projects.create({ workspaces: [dir] });
        using work = await createRouterWork(engine, id);
        const ticket = await work.create({ title: "Work" });
        await work.send(ticket.id, { kind: "start", title: "Worker" }, "Run delegation");
        await waitFor(async () => {
          await work.handle.settled();
          const outbox = await work.handle.harness.snapshot(RouterOutboxDoc, BACKGROUND_CONTEXT);
          const router = await work.handle.harness.snapshot(
            UsageDoc,
            work.handle.root.id,
            BACKGROUND_CONTEXT,
          );
          return (
            !work.handle.busy &&
            !outbox?.pending.length &&
            Object.keys(router?.models ?? {}).length > 0
          );
        }, "Router processed Worker report");
        const before = await work.handle.harness.usage(BACKGROUND_CONTEXT);
        const worker = (await client.getProjectTicketUsage(id)).tickets[ticket.id];
        assert.ok(worker && worker.totalTokens > 0);
        if (warm) await client.getProjectUsage(id);
        await client.deleteTicket(id, ticket.id);
        projects.push({ id, before, worker });
      }
      return projects;
    }, options);
    await withTestEngine(async ({ client }) => {
      for (const { id, before, worker } of saved) {
        const report = await client.getProjectUsage(id);
        assert.deepEqual(report.byRole.worker, {
          totalTokens: worker.totalTokens,
          cost: worker.cost,
        });
        assert.deepEqual(report.usage, before);
        assert.equal(
          report.daily.reduce((n, day) => n + day.totalTokens, 0),
          worker.totalTokens + report.byRole.router.totalTokens,
        );
        assert.deepEqual((await client.getProjectTicketUsage(id)).tickets, {});
      }
    }, options);
  });
});
