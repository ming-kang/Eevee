import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { CompactionEntry, type ConversationId } from "@earendil-works/pi-durable";
import { PASSIVE_COMPACTION_KIND, routerInputData, WorkerId } from "@eevee/protocol";
import {
  apiError,
  createRouterWork,
  lastMessage,
  messageText,
  waitFor,
  withTestEngine,
} from "./helpers.ts";

const router = { kind: "router" } as const;

test("compaction files are scoped to the selected passive or blocking slice", async () => {
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { id, workDir } = (await client.createProject({ workspaces: [dir] })).project;
      using lease = await engine.acquireProject(id);
      const { root } = lease.handle;
      async function send(text: string) {
        await client.sendRouterMessage(id, { text });
        await root.waitForIdle(context);
      }
      const compact = { keepRecentTokens: 1, backgroundTokens: 0 };
      await root.configure({ compaction: compact }, context);
      for (const name of ["before", "first", "second"]) await writeFile(join(workDir, name), name);
      await send("read before");
      await root.reset("New work", context);
      await root.waitForIdle(context);
      await send("read first");
      await send("Retained tail");
      assert.equal((await client.compactRouter(id)).compacted, true);
      const passive = (await root.context(context)).head;
      assert.ok(passive && passive.kind === PASSIVE_COMPACTION_KIND);
      await send("read second");
      await send("More information. ".repeat(1000));
      await root.configure({ compaction: { ...compact, reserveTokens: 127_000 } }, context);
      await send("Continue");
      const blocking = (await root.context(context)).head;
      assert.ok(CompactionEntry.is(blocking));
      assert.deepEqual(await client.getCompactionFiles(id, router, passive.id), {
        readFiles: ["first"],
        modifiedFiles: [],
      });
      assert.deepEqual(await client.getCompactionFiles(id, router, blocking.id), {
        readFiles: ["second"],
        modifiedFiles: [],
      });
      const ordinary = (await root.context(context)).entries.find(routerInputData);
      assert.ok(ordinary);
      await root.configure({ compaction: { ...compact, reserveTokens: 1000 } }, context);
      await send("Discuss the proposal");
      await send("What next?");
      assert.equal((await client.compactRouter(id)).compacted, true);
      const empty = (await root.context(context)).head;
      assert.ok(empty);
      assert.deepEqual(await client.getCompactionFiles(id, router, empty.id), {
        readFiles: [],
        modifiedFiles: [],
      });
      for (const entryId of [0, ordinary.id, Number.MAX_SAFE_INTEGER]) {
        await assert.rejects(
          client.getCompactionFiles(id, router, entryId),
          apiError(400, "invalid_request"),
        );
      }
    },
    {
      responseFactory: (ctx) => {
        const last = lastMessage(ctx);
        const path =
          last?.role === "user" && /read (before|first|second)$/.exec(messageText(last))?.[1];
        return path
          ? reply(fauxToolCall("read", { path }), { stopReason: "toolUse" })
          : reply("Work noted.");
      },
    },
  );
});

test("Worker file records are visible only under their own conversation and Ticket", async () => {
  let started = false;
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { id } = (await client.createProject({ workspaces: [dir] })).project;
      using work = await createRouterWork(engine, id);
      const ticket = await work.create({ content: "# Record\n" });
      const other = await work.create({ content: "# Other\n" });
      const { workerId } = await work.send(
        ticket.id,
        { kind: "start", profile: "Balanced", title: "Write" },
        "Write notes",
      );
      const ref = { kind: "worker", ticketId: ticket.id, workerId } as const;
      const { harness } = work.handle;
      const worker = await harness.conversation(
        WorkerId.number(workerId) as ConversationId,
        context,
      );
      assert.ok(worker);
      await waitFor(() => started, "Worker started");
      await worker.waitForIdle(context);
      await harness.waitForTask(await worker.compact(undefined, context), context);
      const marker = (await worker.context(context)).head;
      assert.ok(marker);
      assert.deepEqual(await client.getCompactionFiles(id, ref, marker.id), {
        readFiles: [],
        modifiedFiles: ["notes.txt"],
      });
      await assert.rejects(
        client.getCompactionFiles(id, router, marker.id),
        apiError(400, "invalid_request"),
      );
      await assert.rejects(
        client.getCompactionFiles(id, { ...ref, ticketId: other.id }, marker.id),
        apiError(404, "ticket_not_found"),
      );
    },
    {
      responseFactory: () => {
        if (started) return reply("Written.");
        started = true;
        return reply(fauxToolCall("write", { path: "notes.txt", content: "hello" }), {
          stopReason: "toolUse",
        });
      },
    },
  );
});
