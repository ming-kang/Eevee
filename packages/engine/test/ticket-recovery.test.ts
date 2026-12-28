import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  type Annotation,
  assetUrl,
  extractContentText,
  type ProjectId,
  routerInputData,
  type TicketId,
  type WorkerId,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import { dataDirLayout, projectPaths } from "../src/data-dir.ts";
import {
  apiError,
  createRouterWork,
  lastMessage,
  MODEL_ID,
  messageText,
  type TestEngineContext,
  ticketMutation,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

const ENGINE_OPTIONS = { userHomeDir: null, env: {}, maxActiveWorkers: 4 } as const;

function holdGate(gate: PromiseWithResolvers<void>, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    signal?.addEventListener("abort", () => resolve(), { once: true });
    void gate.promise.then(resolve);
  });
}

function runEngine<T>(
  options: { dir: string; dataDir: string; responseFactory: FauxResponseFactory },
  fn: (context: TestEngineContext) => Promise<T>,
): Promise<T> {
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  faux.setResponses(Array.from({ length: 500 }, () => options.responseFactory));
  return withTestEngine(fn, { ...options, ...ENGINE_OPTIONS, faux });
}

async function workerUserTexts(
  client: EeveeClient,
  projectId: ProjectId,
  ticketId: TicketId,
  workerId: WorkerId,
): Promise<string[]> {
  const { entries } = await client.listAgentEntries(
    projectId,
    { kind: "worker", ticketId, workerId },
    { order: "ascending", limit: 200 },
  );
  return entries.flatMap((entry) =>
    (entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) => extractContentText(message.content)),
  );
}

test("Ticket edit with queued guidance commits atomically and replays receipts once across restart", async () => {
  await withTempDir(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace);
    const home = join(dir, "home");
    const gates = { A: Promise.withResolvers<void>(), B: Promise.withResolvers<void>() };
    const entered = new Set<string>();
    const guidanceA = "原起点作废，改用主目录，补无 Projects 用例";
    const guidanceB = "排序规则不变，只需回复确认";
    const originalContent = "# 文件选择器\n\n起点是旧起点，排序按名称。\n";

    const responseFactory: FauxResponseFactory = async (context, options) => {
      const last = lastMessage(context);
      const text = last?.role === "user" ? messageText(last) : "";
      if (text.endsWith("assignment A")) {
        entered.add("A");
        await holdGate(gates.A, options?.signal);
        return fauxAssistantMessage("A initial report");
      }
      if (text.endsWith("assignment B")) {
        entered.add("B");
        await holdGate(gates.B, options?.signal);
        return fauxAssistantMessage("B report");
      }
      if (text.includes(guidanceA)) return fauxAssistantMessage("A applied home rule");
      if (text.includes(guidanceB)) return fauxAssistantMessage("B confirmed sorting");
      return fauxAssistantMessage("ack");
    };
    const options = { dir, dataDir: home, responseFactory };

    const saved = await runEngine(options, async ({ client, engine }) => {
      const projectId = (
        await client.createProject({ title: "GuidanceRecovery", workspaces: [workspace] })
      ).project.id;
      using work = await createRouterWork(engine, projectId);
      const other = await work.create({ content: "# 排序任务\n" });
      const otherWorker = await work.send(
        other.id,
        { kind: "start", profile: "Balanced", title: "其他工单 Worker" },
        "assignment C",
      );
      await waitFor(
        async () =>
          (await client.getTicket(projectId, other.id)).ticket.workers[0]?.reply !== undefined,
        "other ticket Worker idle",
      );

      const created = await work.create({ content: originalContent });
      assert.equal(created.revision, 1);
      const taskId = 810_001;
      await assert.rejects(
        work.handle.router.work.mutate(
          {
            action: "edit",
            ticketId: created.id,
            revision: 1,
            edits: [{ oldText: "起点是旧起点", newText: "起点改用主目录" }],
            guidance: [{ workerId: otherWorker.workerId, message: guidanceA }],
          },
          taskId,
        ),
        (error: unknown) => {
          assert.ok(error instanceof Error && "code" in error);
          assert.equal(error.code, "invalid_request");
          assert.ok(error.message.includes(otherWorker.workerId));
          return true;
        },
      );
      const untouched = await client.getTicket(projectId, created.id);
      assert.equal(untouched.ticket.content, originalContent);
      assert.equal(untouched.ticket.revision, 1);
      assert.equal(untouched.ticket.contentUpdatedAt, created.contentUpdatedAt);

      const a = (
        await work.send(
          created.id,
          { kind: "start", profile: "Balanced", title: "起点 Worker" },
          "assignment A",
        )
      ).workerId;
      const b = (
        await work.send(
          created.id,
          { kind: "start", profile: "Balanced", title: "排序 Worker" },
          "assignment B",
        )
      ).workerId;
      await waitFor(() => entered.size === 2, "both target Workers running");

      const validCommand = {
        action: "edit" as const,
        ticketId: created.id,
        revision: 1,
        edits: [{ oldText: "起点是旧起点", newText: "起点改用主目录" }],
        guidance: [{ workerId: a, message: guidanceA }],
      };
      const receipt = await work.handle.router.work.mutate(validCommand, taskId);
      assert.equal(receipt.id, created.id);
      assert.equal(receipt.revision, 2);
      assert.equal(receipt.changed, true);
      assert.equal(receipt.title, "文件选择器");
      assert.deepEqual(await work.handle.router.work.mutate(validCommand, taskId), receipt);
      await assert.rejects(
        work.handle.router.work.mutate(
          { ...validCommand, edits: [{ oldText: "排序按名称", newText: "按大小排序" }] },
          taskId,
        ),
        { code: "idempotency_mismatch" },
      );

      const afterEdit = await client.getTicket(projectId, created.id);
      assert.ok(afterEdit.ticket.content.includes("起点改用主目录"));
      assert.ok(afterEdit.ticket.content.includes("排序按名称"));

      gates.B.resolve();
      await waitFor(
        async () =>
          (await client.getTicket(projectId, created.id)).ticket.workers.find(
            (worker) => worker.id === b,
          )?.reply?.summary === "B report",
        "Worker B initial report",
      );
      gates.A.resolve();
      await waitFor(
        async () =>
          (await client.getTicket(projectId, created.id)).ticket.workers.find(
            (worker) => worker.id === a,
          )?.reply?.summary === "A applied home rule",
        "Worker A applied steered guidance",
      );

      const edited = await work.edit(created.id, {
        revision: 2,
        edits: [{ oldText: "排序按名称", newText: "排序按修改时间" }],
        guidance: [{ workerId: b, message: guidanceB }],
      });
      assert.equal(edited.revision, 3);
      await waitFor(
        async () =>
          (await client.getTicket(projectId, created.id)).ticket.workers.find(
            (worker) => worker.id === b,
          )?.reply?.summary === "B confirmed sorting",
        "Worker B received follow-up guidance while idle",
      );

      const noop = await work.edit(created.id, {
        revision: 3,
        edits: [{ oldText: "起点改用主目录", newText: "起点改用主目录" }],
      });
      assert.equal(noop.revision, 3);
      assert.equal(noop.contentUpdatedAt, edited.contentUpdatedAt);

      const aTexts = await workerUserTexts(client, projectId, created.id, a);
      const bTexts = await workerUserTexts(client, projectId, created.id, b);
      assert.equal(aTexts.filter((text) => text.includes(guidanceA)).length, 1);
      assert.equal(aTexts.filter((text) => text.includes(guidanceB)).length, 0);
      assert.equal(aTexts.filter((text) => text.endsWith("assignment A")).length, 1);
      assert.equal(bTexts.filter((text) => text.includes(guidanceB)).length, 1);
      assert.equal(bTexts.filter((text) => text.includes(guidanceA)).length, 0);
      const settledTicket = (await client.getTicket(projectId, created.id)).ticket;
      assert.equal(settledTicket.revision, 3);
      assert.equal(settledTicket.contentUpdatedAt, edited.contentUpdatedAt);

      return {
        projectId,
        ticketId: created.id,
        workerA: a,
        workerB: b,
        otherWorker: otherWorker.workerId,
        otherTicket: other.id,
        content: settledTicket.content,
        contentUpdatedAt: settledTicket.contentUpdatedAt,
        command: validCommand,
        taskId,
        receipt,
      };
    });

    await runEngine(options, async ({ client, engine }) => {
      using work = await createRouterWork(engine, saved.projectId);
      assert.deepEqual(
        await work.handle.router.work.mutate(saved.command, saved.taskId),
        saved.receipt,
      );
      const restored = (await client.getTicket(saved.projectId, saved.ticketId)).ticket;
      assert.equal(restored.revision, 3);
      assert.equal(restored.content, saved.content);
      assert.equal(restored.contentUpdatedAt, saved.contentUpdatedAt);
      await engine.withProject(saved.projectId, ({ root }) => root.waitForIdle(BACKGROUND_CONTEXT));
      await waitFor(async () => {
        const aTexts = await workerUserTexts(
          client,
          saved.projectId,
          saved.ticketId,
          saved.workerA,
        );
        return aTexts.filter((text) => text.includes(guidanceA)).length === 1;
      }, "guidance delivered once after restart without replay duplication");
      assert.equal(
        (await workerUserTexts(client, saved.projectId, saved.ticketId, saved.workerB)).filter(
          (text) => text.includes(guidanceA) || text.includes(guidanceB),
        ).length,
        1,
      );
      assert.ok(
        !(
          await workerUserTexts(client, saved.projectId, saved.otherTicket, saved.otherWorker)
        ).some((text) => text.includes(guidanceA) || text.includes(guidanceB)),
      );
      await assert.rejects(work.handle.router.work.mutate(saved.command, saved.taskId + 99), {
        code: "revision_conflict",
      });
    });
  });
});

test("HOME relocation and index rebuild keep Ticket decisions, annotations, Marks, attachments and exact sources", async () => {
  await withTempDir(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace);
    const beforeHome = join(dir, "before");
    const movedHome = join(dir, "after");
    const evidence = "原始证据：主目录方案对照表\n";
    const oldParagraph = "默认起点是 Projects 目录（obsolete-home-rule）。";
    const newParagraph = "默认打开主目录（home-default-rule）。";
    const markText = "核对过原批注的用户决定";
    const toolOutputs: string[] = [];
    let exactRef = "";
    let missingRef = "";
    let staleTicketRef = "";

    const responseFactory: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      const readCall = (path: string) =>
        fauxAssistantMessage([fauxToolCall("read", { path })], { stopReason: "toolUse" });
      if (last?.role === "toolResult") {
        toolOutputs.push(messageText(last));
        const step = toolOutputs.length % 3;
        if (step === 1) return readCall(missingRef);
        if (step === 2) return readCall(staleTicketRef);
        return fauxAssistantMessage("Sources checked");
      }
      const text = last ? messageText(last) : "";
      if (text.endsWith("核对来源")) {
        return readCall(exactRef);
      }
      return fauxAssistantMessage("已记录");
    };

    const first = await runEngine(
      { dir, dataDir: beforeHome, responseFactory },
      async ({ client, engine }) => {
        const projectId = (
          await client.createProject({ title: "PickerDesign", workspaces: [workspace] })
        ).project.id;
        using work = await createRouterWork(engine, projectId);
        const created = await work.create({
          content: `# 文件选择器\n\n${oldParagraph}\n`,
        });
        const asset = await client.uploadAsset(
          projectId,
          {
            requestId: "design-evidence",
            name: "evidence.txt",
            mimeType: "text/plain",
            size: Buffer.byteLength(evidence),
          },
          new Blob([evidence]),
        );
        const annotation: Annotation = {
          source: {
            kind: "ticket",
            ticketId: created.id,
            title: "文件选择器",
            revision: created.revision,
            context: { before: "", after: "" },
          },
          excerpt: "默认起点是 Projects 目录。",
          feedback: "改为默认打开主目录",
        };
        const requestId = "quote-home-rule";
        await client.sendRouterMessage(projectId, {
          text: "请按批注调整默认起点",
          requestId,
          annotations: [annotation],
          attachments: [asset],
        });
        await waitFor(async () => {
          const { entries } = await client.listAgentEntries(projectId, { kind: "router" });
          return entries.some((entry) => routerInputData(entry)?.requestId === requestId);
        }, "annotated user entry persisted");
        await work.handle.root.waitForIdle(BACKGROUND_CONTEXT);
        const { entries } = await client.listAgentEntries(projectId, { kind: "router" });
        const quoted = entries.find((entry) => routerInputData(entry)?.requestId === requestId);
        assert.ok(quoted);
        await client.markRouterMessage(projectId, { entryId: quoted.id, text: markText });

        await client.sendRouterMessage(projectId, { text: "后来的讨论" });
        await waitFor(async () => {
          const page = await client.listAgentEntries(projectId, { kind: "router" });
          return page.entries.some((entry) => routerInputData(entry)?.text === "后来的讨论");
        }, "later Router message persisted");
        await work.handle.root.waitForIdle(BACKGROUND_CONTEXT);

        const unchangedByChat = (await client.getTicket(projectId, created.id)).ticket;
        assert.equal(unchangedByChat.revision, 1);

        const edited = await work.edit(created.id, {
          revision: 1,
          edits: [{ oldText: oldParagraph, newText: newParagraph }],
        });
        assert.equal(edited.revision, 2);

        const closeInput = ticketMutation(edited.revision, "design-close-1");
        const closed = await client.closeTicket(projectId, created.id, closeInput);
        assert.equal(closed.ticket.revision, 3);
        assert.equal(closed.ticket.contentUpdatedAt, edited.contentUpdatedAt);
        const reopened = await client.openTicket(
          projectId,
          created.id,
          ticketMutation(closed.ticket.revision, "design-open-1"),
        );
        assert.equal(reopened.ticket.closedAt, undefined);
        assert.equal(reopened.ticket.revision, 4);
        assert.equal(reopened.ticket.contentUpdatedAt, edited.contentUpdatedAt);

        const replayedClose = await client.closeTicket(projectId, created.id, closeInput);
        assert.equal(replayedClose.ticket.closedAt, undefined);
        assert.equal(replayedClose.ticket.revision, 4);
        await assert.rejects(
          client.closeTicket(projectId, created.id, ticketMutation(2, "stale-close-after-reopen")),
          apiError(409, "revision_conflict"),
        );

        await waitFor(
          async () =>
            (await client.listTicketMentions(projectId, created.id)).mentions.some(
              (mention) => mention.entryId === quoted.id,
            ),
          "Ticket mention indexed from ticket quote anchor",
        );
        exactRef = `eevee:m-${quoted.id}`;
        missingRef = `eevee:m-${quoted.id + 10_000_000}`;
        staleTicketRef = `eevee:${created.id}?revision=1`;

        return {
          projectId,
          ticketId: created.id,
          entryId: quoted.id,
          asset,
          annotation,
          content: edited.content,
          contentUpdatedAt: edited.contentUpdatedAt,
          revision: reopened.ticket.revision,
        };
      },
    );

    await rename(beforeHome, movedHome);
    const { routerIndex } = projectPaths(dataDirLayout(movedHome), first.projectId);
    for (const suffix of ["", "-wal", "-shm"]) await rm(routerIndex + suffix, { force: true });

    await runEngine({ dir, dataDir: movedHome, responseFactory }, async ({ client, url }) => {
      const { ticket } = await client.getTicket(first.projectId, first.ticketId);
      assert.equal(ticket.content, first.content);
      assert.equal(ticket.revision, first.revision);
      assert.equal(ticket.closedAt, undefined);
      assert.equal(ticket.contentUpdatedAt, first.contentUpdatedAt);

      const found = await client.searchTickets(first.projectId, { q: "home-default-rule" });
      assert.deepEqual(
        found.tickets.map((item) => item.id),
        [first.ticketId],
      );
      assert.equal(found.matches[0]?.where, "content");
      assert.ok(found.matches[0]?.text.includes("home-default-rule"));
      const obsolete = await client.searchTickets(first.projectId, { q: "obsolete-home-rule" });
      assert.deepEqual(obsolete.tickets, []);
      assert.deepEqual(obsolete.matches, []);

      const marked = await client.getRouterTree(first.projectId, { mode: "marked" });
      assert.deepEqual(
        marked.rows.map((row) => row.entryId),
        [first.entryId],
      );
      assert.deepEqual(marked.rows[0]?.marks, [{ author: "user", text: markText, references: [] }]);
      assert.ok(existsSync(routerIndex));

      const { mentions } = await client.listTicketMentions(first.projectId, first.ticketId);
      const mention = mentions.find((item) => item.entryId === first.entryId);
      assert.ok(mention);
      assert.equal(mention.role, "user");

      const exact = await client.listAgentEntries(
        first.projectId,
        { kind: "router" },
        { minEntryId: first.entryId, maxEntryId: first.entryId },
      );
      assert.equal(exact.entries.length, 1);
      const original = routerInputData(exact.entries[0]);
      assert.equal(original?.text, "请按批注调整默认起点");
      assert.deepEqual(original?.annotations, [first.annotation]);
      assert.deepEqual(original?.attachments, [first.asset]);

      const assetResponse = await fetch(
        new URL(assetUrl(first.projectId, first.asset.assetId), url),
      );
      assert.equal(assetResponse.status, 200);
      assert.equal(await assetResponse.text(), evidence);
      assert.deepEqual(await client.projectAssetUsage(first.projectId), {
        boundCount: 1,
        boundBytes: first.asset.size,
        unbound: [],
      });

      await client.sendRouterMessage(first.projectId, { text: "核对来源" });
      await waitFor(() => toolOutputs.length === 3, "exact source read tool results");
      assert.ok(toolOutputs[0]?.includes("请按批注调整默认起点"));
      assert.ok(toolOutputs[0]?.includes("默认起点是 Projects 目录。"));
      assert.ok(!toolOutputs[0]?.includes("后来的讨论"));
      assert.ok(toolOutputs[1]?.includes(`No such Router message: ${missingRef}.`));
      assert.ok(!toolOutputs[1]?.includes("后来的讨论"));
      assert.match(
        toolOutputs[2] ?? "",
        new RegExp(`now revision ${first.revision}, not revision 1`),
      );
    });
  });
});
