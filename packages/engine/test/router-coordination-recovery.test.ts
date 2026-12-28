import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  type FauxResponseFactory,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import type { TicketId } from "@eevee/protocol";
import {
  createRouterWork,
  lastMessage,
  messageText,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

for (const busy of ["Worker", "Router"]) {
  test(`startup delivers both replies exactly once after shutdown with a busy ${busy}`, async () => {
    await withTempDir(async (dir) => {
      const workspace = join(dir, "workspace");
      await mkdir(workspace);
      let ticketId: TicketId;
      let waiting = false;
      let restarted = false;
      const notices: string[] = [];
      const responseFactory: FauxResponseFactory = async (context, options) => {
        const last = lastMessage(context);
        const text = last?.role === "user" ? messageText(last) : "";
        if (text === "Delegate both") {
          return reply(
            ["First", "Second"].map((title) =>
              call("worker", {
                action: "start",
                ticketId,
                title,
                profile: "Balanced",
                prompt: `Inspect ${title}`,
              }),
            ),
            { stopReason: "toolUse" },
          );
        }
        if (text.endsWith("Inspect First")) return reply("First finding");
        const second = text.endsWith("Inspect Second");
        const pause = busy === "Worker" ? second : last?.role === "toolResult";
        if (pause && !restarted) {
          const signal = options?.signal;
          assert.ok(signal);
          waiting = true;
          if (!signal.aborted) await once(signal, "abort");
          return reply("", { stopReason: "aborted" });
        }
        if (second) return reply("Second finding");
        if (text.startsWith("[Worker")) notices.push(text);
        return reply("Noted.");
      };
      const options = { dir, userHomeDir: null, env: {}, maxActiveWorkers: 2, responseFactory };
      const projectId = await withTestEngine(async ({ engine }) => {
        const project = await engine.projects.create({ title: "Review", workspaces: [workspace] });
        using work = await createRouterWork(engine, project.id);
        ticketId = (await work.create({ content: "# Review\n" })).id;
        await work.handle.router.send("Delegate both");
        await waitFor(async () => {
          const ticket = await work.handle.tickets.get(ticketId);
          if (!waiting || ticket.workers.length !== 2) return false;
          if (busy === "Router") return ticket.workers.every((worker) => worker.reply);
          return (
            ticket.workers.some((worker) => worker.reply?.summary === "First finding") &&
            (await work.handle.snapshot()).router.activity === "idle"
          );
        }, `held replies with a busy ${busy}`);
        return project.id;
      }, options);
      assert.equal(notices.length, 0);

      restarted = true;
      await withTestEngine(async ({ foreground, engine }) => {
        await foreground.recovery;
        await waitFor(() => notices.length > 0, "automatic delivery after restart");
        await engine.withProject(projectId, async (project) => {
          await project.root.waitForIdle(BACKGROUND_CONTEXT);
          await project.settled();
        });
        assert.equal(notices.length, 1);
        assert.deepEqual(notices[0]?.match(/(?:First|Second) finding/g)?.sort(), [
          "First finding",
          "Second finding",
        ]);
      }, options);
    });
  });
}
