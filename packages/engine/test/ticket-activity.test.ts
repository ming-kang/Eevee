import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { type ConversationId, UsageDoc } from "@earendil-works/pi-durable";
import { deriveProjectActivitySummary } from "@eevee/core";
import {
  formatEeveeRef,
  type ProjectActivitySummary,
  type ProjectId,
  type TicketId,
  WorkerId,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import {
  createRouterWork,
  lastMessage,
  messageText,
  ticketMutation,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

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
      assert.equal(latest?.pendingQuestionCount, state.pendingQuestionCount);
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
    const workspace = join(dir, "workspace");
    await mkdir(workspace);
    const gates = new Map(["A", "B"].map((label) => [label, Promise.withResolvers<void>()]));
    const entered = new Set<string>();
    const responseFactory: FauxResponseFactory = async (context) => {
      const last = lastMessage(context);
      const text = last?.role === "user" ? messageText(last) : "";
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
      const ticketId = (await work.create({ content: "# Shared Ticket\n\n## Reports\n" })).id;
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
        work.send(
          ticketId,
          { kind: "start", profile: "Balanced", title: `Worker ${label}` },
          label,
        );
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
          async () => (await ticket()).workers.find((w) => w.id === a)?.reply !== undefined,
          "A replied",
        );
        await stream.expect(1);
        await stream.close();
        stream = await openSummaryStream(client, projectId);
        await stream.expect(1);
        gates.get("B")?.resolve();
        await waitFor(
          async () =>
            (await ticket()).workers
              .filter((w) => w.id === a || w.id === b)
              .every((w) => w.reply !== undefined),
          "both replied",
        );
        const delivered = await ticket();
        assert.deepEqual(
          [a, b].map((id) => {
            const w = delivered.workers.find((item) => item.id === id);
            return [w?.activity, w?.closedAt, w?.reply?.summary];
          }),
          [
            ["idle", undefined, "A report"],
            ["idle", undefined, "B report"],
          ],
        );
        await stream.expect(0);
        const before = await workerUsage(client, projectId, ticketId);
        const beforeA = await workerTokens(a);
        const beforeB = await workerTokens(b);
        assert.equal(before.totalTokens, beforeA + beforeB);
        const next = await work.send(
          ticketId,
          { kind: "start", profile: "Balanced", title: "Worker A again" },
          "A again",
        );
        await waitFor(
          async () =>
            (await ticket()).workers.find((w) => w.id === next.workerId)?.reply !== undefined,
          "A delivered again in a new Worker",
        );
        const totals = await workerUsage(client, projectId, ticketId);
        assert.equal(await workerTokens(a), beforeA);
        assert.equal(await workerTokens(b), beforeB);
        const added = await workerTokens(next.workerId);
        assert.ok(added > 0);
        assert.equal(totals.totalTokens - before.totalTokens, added);
        await waitFor(async () => {
          await handle.settled();
          return !handle.busy;
        }, "Router received all reports");
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
        for (const workerId of [a, b, next.workerId])
          await client.closeWorker(projectId, ticketId, workerId);
        const withReports = await ticket();
        const links = [a, b, next.workerId].map((workerId) => {
          const entryId = withReports.workers.find((worker) => worker.id === workerId)?.reply
            ?.entryId;
          assert.ok(entryId);
          return formatEeveeRef({ kind: "message", workerId, entryId });
        });
        const curated = await handle.router.work.edit(ticketId, {
          revision: (await handle.tickets.get(ticketId)).revision,
          edits: [
            {
              oldText: "## Reports",
              newText: `## Reports\n\n${links.map((link) => `- [${link}](${link})`).join("\n")}`,
            },
          ],
        });
        const current = await client.getTicket(projectId, ticketId);
        const closed = await client.closeTicket(
          projectId,
          ticketId,
          ticketMutation(current.ticket.revision),
        );
        assert.equal(typeof closed.ticket.closedAt, "number");
        return {
          projectId,
          ticketId,
          totals,
          links,
          content: curated.content,
          workers: [a, b, next.workerId],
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
      assert.equal(typeof restored.closedAt, "number");
      assert.equal(restored.content, saved.content);
      for (const link of saved.links) assert.ok(restored.content.includes(link));
      assert.deepEqual(
        restored.workers.map(({ id, closedAt, activity }) => [
          id,
          closedAt !== undefined,
          activity,
        ]),
        saved.workers.map((id) => [id, true, "closed"]),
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
        ticketId = (await work.create({ content: `# Shared\n` })).id;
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

test("failed activity writes never interrupt live events and the next state frame saves the latest summary", async () => {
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
        void first;
        await summaries.expectPending(0);
        db.exec(
          "CREATE TRIGGER reject_activity BEFORE UPDATE OF activity_json ON projects BEGIN SELECT RAISE(ABORT, 'activity write rejected'); END",
        );
        for (const n of [1, 2]) {
          await project.questions.create({ items: [{ question: `Question ${n}?` }] });
          const frame = (await stream.next()).value;
          assert.ok(frame?.type === "snapshot");
          assert.equal(frame.state.counts.pendingQuestions, n);
        }
        assert.equal((await client.getProjectState(id)).counts.pendingQuestions, 2);
        assert.equal(engine.snapshotAllSummaries()[id]?.pendingQuestionCount, 0);
        assert.match(String(errors[0]), /activity write rejected/);
        db.exec("DROP TRIGGER reject_activity");
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(engine.snapshotAllSummaries()[id]?.pendingQuestionCount, 0);
        await project.questions.create({ items: [{ question: "Question 3?" }] });
        await summaries.expectPending(3);
        assert.equal(engine.snapshotAllSummaries()[id]?.pendingQuestionCount, 3);
        const row = db
          .prepare(
            "SELECT json_extract(activity_json, '$.pendingQuestionCount') AS n FROM projects WHERE id = ?",
          )
          .get(id);
        assert.equal(row?.n, 3);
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
        const ticket = await work.create({ content: `# Work\n` });
        await work.send(
          ticket.id,
          { kind: "start", profile: "Balanced", title: "Worker" },
          "Run delegation",
        );
        const routerRuns = async () => {
          await work.handle.settled();
          const router = await work.handle.harness.snapshot(
            UsageDoc,
            work.handle.root.id,
            BACKGROUND_CONTEXT,
          );
          if (work.handle.busy) return 0;
          return Object.values(router?.models ?? {}).reduce((n, { output }) => n + output, 0);
        };
        await waitFor(async () => (await routerRuns()) > 0, "Router processed Worker reply");
        const worker = (await client.getProjectTicketUsage(id)).tickets[ticket.id];
        assert.ok(worker && worker.totalTokens > 0);
        if (warm) await client.getProjectUsage(id);
        let closedTicket: Awaited<ReturnType<typeof client.getTicket>>["ticket"] | undefined;
        await waitFor(async () => {
          try {
            const current = await client.getTicket(id, ticket.id);
            closedTicket = (
              await client.closeTicket(id, ticket.id, ticketMutation(current.ticket.revision))
            ).ticket;
            return true;
          } catch (error) {
            if (error && typeof error === "object" && "status" in error && error.status === 409)
              return false;
            throw error;
          }
        }, "ticket closes before deletion");
        assert.ok(closedTicket);
        await waitFor(async () => !work.handle.busy, "close notice delivered");
        const afterClose = await routerRuns();
        await client.deleteTicket(id, ticket.id, ticketMutation(closedTicket.revision));
        await waitFor(async () => {
          return !work.handle.busy;
        }, "deletion notice delivered");
        assert.equal(await routerRuns(), afterClose);
        const context = await work.handle.root.context(BACKGROUND_CONTEXT);
        assert.ok(
          context.messages.some((message) =>
            messageText(message).includes(`User deleted Ticket ${ticket.id}.`),
          ),
        );
        const before = await work.handle.harness.usage(BACKGROUND_CONTEXT);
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
