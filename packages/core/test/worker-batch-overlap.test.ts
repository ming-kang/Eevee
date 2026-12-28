import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { parseNoticeData, type TicketId, type WorkerId } from "@eevee/protocol";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  waitFor,
} from "./project-fixture.ts";
import { isRouterCall } from "./task-fixture.ts";

for (const event of ["message_router", "a normal reply"] as const) {
  test(`${event} collects the current batch, not a later dispatch still in the inbox`, async (t) => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    let started = false;
    let continued = false;
    let ticketId: TicketId;
    let workerId: WorkerId;
    const start = (title: string) =>
      call("worker", { action: "start", ticketId, title, profile: "Balanced", prompt: title });
    const fixture = await openTestProject({
      config: { limits: { maxActiveWorkers: 3 } },
      responses: fauxResponses(async (ctx) => {
        const last = lastNonSystem(ctx);
        const text = last ? messageText(last) : "";
        if (isRouterCall(ctx)) {
          if (text === "First") return reply([start("A"), start("B")], { stopReason: "toolUse" });
          if (text === "Second")
            return reply(
              [call("worker", { action: "send", workerId, message: "Next" }), start("C")],
              {
                stopReason: "toolUse",
              },
            );
          return reply("Noted.");
        }
        const name = text.split("\n").at(-1);
        if (name === "A") {
          started = true;
          await first.promise;
          if (event === "a normal reply") return reply("result-A");
          return reply([call("message_router", { message: "Question" })], {
            stopReason: "toolUse",
          });
        }
        if (name === "Next") {
          continued = true;
          await second.promise;
        }
        return reply(`result-${name}`);
      }),
    });
    t.after(async () => {
      first.resolve();
      second.resolve();
      await fixture.close();
    });
    const { project } = fixture;
    ticketId = (await routerCreateTicket(project, { content: "# Research" })).id;
    const workers = async () => (await project.tickets.get(ticketId)).workers;
    async function dispatch(turn: string, peer: string) {
      await project.router.send(turn);
      await project.root.waitForIdle(BACKGROUND_CONTEXT);
      await waitFor(
        async () => started && (await workers()).some((w) => w.title === peer && w.reply),
        `${peer} replied while A was generating`,
      );
    }
    async function notices() {
      return (await conversationEntries(project.root)).flatMap((entry) => {
        const data = parseNoticeData(entry.data);
        if (data?.type !== "worker_replies" && data?.type !== "ticket_message") return [];
        const bodies = (data.replies ?? []).map((r) => r.body).sort();
        return [data.type === "ticket_message" ? [data.body, ...bodies] : bodies];
      });
    }
    await dispatch("First", "B");
    const a = (await workers()).find((worker) => worker.title === "A");
    assert.ok(a);
    workerId = a.id;
    await dispatch("Second", "C");
    first.resolve();
    await waitFor(() => continued, "A received the second dispatch");
    await project.settled();
    const early = event === "message_router" ? ["Question", "result-B"] : ["result-A", "result-B"];
    assert.deepEqual(await notices(), [early]);
    second.resolve();
    await waitFor(() => isProjectQuiet(project), "second batch delivered");
    assert.deepEqual(await notices(), [early, ["result-C", "result-Next"]]);
  });
}
