import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { type ConversationId, UsageDoc } from "@earendil-works/pi-durable";
import { deriveProjectActivitySummary, RouterOutboxDoc } from "@eevee/core";
import type { ProjectActivitySummary } from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import {
  createRouterWork,
  lastMessage,
  messageText,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

async function openSummaryStream(client: EeveeClient, projectId: string) {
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
    async expect(running: number) {
      await waitFor(() => latest?.runningTicketCount === running, `summary: ${running} running`);
      const state = deriveProjectActivitySummary(await client.getProjectState(projectId));
      assert.equal(state.runningTicketCount, running);
      assert.equal(latest?.failedCount, state.failedCount);
    },
    async close() {
      abort.abort();
      await done;
      assert.ok(seen.every((count) => count <= 1));
    },
  };
}

async function workerUsage(client: EeveeClient, projectId: string, ticketId: string) {
  const totals = (await client.getProjectTicketUsage(projectId)).tickets[ticketId];
  assert.ok(totals && totals.totalTokens > 0);
  const { byRole } = await client.getProjectUsage(projectId);
  assert.deepEqual(byRole?.worker, { totalTokens: totals.totalTokens, cost: totals.cost });
  return totals;
}

test("parallel Workers count as one running Ticket and usage is counted once across delegations and restart", async () => {
  await withTempDir(async (dir) => {
    let reviewTicketId = "";
    const workspace = join(dir, "workspace");
    await mkdir(workspace);
    const gates = new Map(["A", "B"].map((label) => [label, Promise.withResolvers<void>()]));
    const entered = new Set<string>();
    const responseFactory: FauxResponseFactory = async (context) => {
      const last = lastMessage(context);
      const text = last?.role === "user" ? messageText(last) : "";
      if (text === "Review deliveries") {
        return fauxAssistantMessage(
          [1, 2, 3].map((run) =>
            fauxToolCall("report", {
              action: "approve",
              ticketId: reviewTicketId,
              reportId: `R-${String(run).padStart(5, "0")}`,
              description: `Accepted delivery ${run}`,
            }),
          ),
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
      const work = await createRouterWork(engine, projectId);
      const ticketId = (await work.create({ title: "Shared Ticket" })).id;
      reviewTicketId = ticketId;
      const ticket = async () => (await client.getTicket(projectId, ticketId)).ticket;
      const handle = await engine.openProject(projectId);
      const workerTokens = async (conversationId: number) => {
        const doc = await handle.harness.snapshot(
          UsageDoc,
          conversationId as ConversationId,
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
        const a = (await dispatch("A")).conversationId;
        const b = (await dispatch("B")).conversationId;
        await waitFor(() => entered.size === 2, "both Workers active");
        assert.notEqual(a, b);
        await stream.expect(1);
        const diagnostics = await client.getDiagnostics();
        assert.equal(
          diagnostics.projects.find((project) => project.id === projectId)?.runningTickets,
          1,
        );
        gates.get("A")?.resolve();
        await waitFor(
          async () =>
            (await ticket()).workers.find((w) => w.conversationId === a)?.status === "review",
          "A delivered",
        );
        await stream.expect(1);
        await stream.close();
        stream = await openSummaryStream(client, projectId);
        await stream.expect(1);
        gates.get("B")?.resolve();
        await waitFor(async () => (await ticket()).status === "review", "both delivered");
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
        assert.equal(next.run, 3);
        assert.notEqual(next.conversationId, a);
        await waitFor(async () => (await ticket()).status === "review", "A delivered again");
        const totals = await workerUsage(client, projectId, ticketId);
        assert.equal(await workerTokens(a), beforeA);
        assert.equal(await workerTokens(b), beforeB);
        const added = await workerTokens(next.conversationId);
        assert.ok(added > 0);
        assert.equal(totals.totalTokens - before.totalTokens, added);
        await waitFor(async () => {
          await handle.settled();
          const outbox = await handle.harness.snapshot(RouterOutboxDoc, BACKGROUND_CONTEXT);
          return !handle.busy && !outbox?.pending.length;
        }, "Router received all reports");
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
        await client.sendRouterMessage(projectId, { text: "Review deliveries" });
        await waitFor(async () => {
          const { results } = await client.listTicketResults(projectId, ticketId);
          return results.length === 3 && results.every((result) => result.accepted === true);
        }, "Router reviewed every report");
        const completed = await work.update(ticketId, {
          status: "done",
          expectedRevision: (await ticket()).revision,
          acceptance: { runs: [2, 3] },
        });
        return {
          projectId,
          ticketId,
          totals,
          accepted: completed.acceptance,
          workers: [
            [a, 1],
            [b, 2],
            [next.conversationId, 3],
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
        restored.workers.map((worker) => [worker.conversationId, worker.n]),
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
    let ticketId = "";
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
        const work = await createRouterWork(engine, projectId);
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
