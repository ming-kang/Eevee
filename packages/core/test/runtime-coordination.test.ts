import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { parseNoticeData, type WorkerId } from "@eevee/protocol";
import { NoticeEntry } from "../src/docs.ts";
import { workerReplyNotice } from "../src/notice.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCloseTicket,
  routerCreateTicket,
  routerSendTicket,
  startTicket,
  userCloseTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

test("user closing Worker and Ticket emits ticket_update notices to Router, keeps reply, and Router close stays silent", async (t) => {
  const notices: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (
        last?.role === "user" &&
        (text.startsWith("[Ticket update:") || text.startsWith("[Worker reply:"))
      ) {
        notices.push(text);
        return reply([call("end_turn", {})], { stopReason: "toolUse" });
      }
      return reply("Worker answer kept.");
    }, 50),
  });
  t.after(() => f.close());
  const p = f.project;

  const started = await startTicket(p, { title: "Board close", prompt: "Answer once." });
  await waitFor(() => isProjectQuiet(p), "Worker replied");
  const before = await workerOf(p, started.id, started.workerId);
  assert.ok(before.reply?.entryId);

  await p.tickets.closeWorker(started.id, started.workerId);
  await waitFor(async () => {
    const entries = (
      await p.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
    ).items;
    return entries.some((entry) => {
      const n = parseNoticeData(entry.data);
      return (
        n?.type === "ticket_update" && n.body.includes(`User closed Worker ${started.workerId}`)
      );
    });
  }, "user closeWorker ticket_update delivered");

  const afterWorkerClose = await workerOf(p, started.id, started.workerId);
  assert.equal(afterWorkerClose.closedAt !== undefined, true);
  assert.equal(
    afterWorkerClose.reply?.entryId,
    before.reply?.entryId,
    "user close of idle Worker keeps reply",
  );

  const entries = (await p.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT))
    .items;
  const workerUpdate = entries.find((entry) => {
    const n = parseNoticeData(entry.data);
    return n?.type === "ticket_update" && n.body.includes(`User closed Worker ${started.workerId}`);
  });
  assert.ok(workerUpdate);
  const workerUpdateData = parseNoticeData(workerUpdate.data);
  assert.equal(workerUpdateData?.type, "ticket_update");
  assert.ok(
    workerUpdateData?.type === "ticket_update" &&
      workerUpdateData.body.startsWith(
        `User closed Worker ${started.workerId} on ${started.id} from the Board.`,
      ),
  );
  assert.ok(
    workerUpdateData?.type === "ticket_update" && workerUpdateData.body.includes("unhandled"),
  );
  assert.ok(JSON.stringify(workerUpdate.model).includes("[Ticket update:"));

  await userCloseTicket(p, started.id);
  await waitFor(async () => {
    const rootEntries = (
      await p.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
    ).items;
    return rootEntries.some((entry) => {
      const n = parseNoticeData(entry.data);
      return (
        n?.type === "ticket_update" &&
        n.body.startsWith(
          `User closed Ticket ${started.id}. Do not reopen it unless the user asks.`,
        )
      );
    });
  }, "user close Ticket ticket_update delivered");

  const other = await routerCreateTicket(p, { content: "# Router closed\n" });
  await routerCloseTicket(p, other.id);
  await p.settled();
  const allUpdates = (
    await p.root.entries({ order: "ascending" }, 300, undefined, BACKGROUND_CONTEXT)
  ).items.filter((entry) => parseNoticeData(entry.data)?.type === "ticket_update");
  assert.equal(allUpdates.length, 2, "Router close emits no ticket_update notice");
});

test("individual reply notices carry eevee:w-N/m-M links and bound long bodies without global outbox", async (t) => {
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker reply:")) return reply("Noted.");
      return reply("Ack.");
    }, 30),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Research\n" });
  const bodies = ["s".repeat(1500), "m".repeat(6000), "x".repeat(20_000)];
  const workerIds: WorkerId[] = [];
  for (let i = 0; i < 3; i++) {
    const { workerId } = await routerSendTicket(
      p,
      id,
      { kind: "start", profile: "Balanced", title: `W${i}` },
      "Hold queued.",
    );
    workerIds.push(workerId);
  }
  await p.settled();

  const root = await p.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
  assert.ok(root);
  for (const [i, body] of bodies.entries()) {
    const workerId = workerIds[i];
    assert.ok(workerId);
    await p.harness.commit(async (tx) => {
      const notice = await workerReplyNotice(tx, [
        {
          body:
            body.length > 16000
              ? `${body.slice(0, 16000)}\n\n[+${body.length - 16000} more characters]`
              : body,
          ticketId: id,
          status: "replied",
          workerId,
          workerTitle: `W${i}`,
          title: "Research",
          answerEntryId: 10 + i,
          editedPaths: [],
        },
      ]);
      await root.admit(tx, {
        type: "input",
        whenBusy: "followUp",
        onAbort: "keep",
        requestId: `test.direct-reply:${i}`,
        content: notice.content,
        entry: { kind: NoticeEntry.kind, data: notice.data },
      });
    }, BACKGROUND_CONTEXT);
  }

  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  await p.settled();
  const noticeEntries = (
    await p.root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT)
  ).items.filter((entry) => parseNoticeData(entry.data)?.type === "worker_replies");
  const allText = noticeEntries
    .map((entry) => entry.model?.map(messageText).join("\n") ?? "")
    .join("\n");
  assert.ok(allText.includes("s".repeat(1500)));
  assert.ok(allText.includes("m".repeat(6000)));
  assert.ok(allText.includes("more characters"));
  assert.equal(
    allText.match(/Reply link: \[eevee:w-\d+\/m-\d+\]\(eevee:w-\d+\/m-\d+\)/g)?.length,
    3,
  );
  for (let i = 0; i < 3; i++) {
    const link = `eevee:${workerIds[i]}/m-${10 + i}`;
    assert.ok(allText.includes(`Reply link: [${link}](${link})`));
  }
});
