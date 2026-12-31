import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/protocol";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  waitFor,
} from "./project-fixture.ts";

const marker = "echo launched > unexpected.txt";
const node = JSON.stringify(process.execPath.replaceAll("\\", "/"));
const holdSlot = `${node} -e 'setInterval(()=>{if(require("fs").existsSync("release"))process.exit()},20)'`;

test("closing stops admission before a slot is released to an attached Shell", {
  timeout: 20000,
}, async (t) => {
  let submitted = false;
  const f = await openTestProject({
    project: { tasks: { maxActivePerConversation: 1 } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last && messageText(last) === "service")
        return reply([call("bash", { command: holdSlot, async: true })], { stopReason: "toolUse" });
      if (last?.role === "toolResult" && !submitted) {
        submitted = true;
        return reply([call("bash", { command: marker })], { stopReason: "toolUse" });
      }
      return reply("Done.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { harness } = p;
  const inspect = harness.inspect.bind(harness);
  await p.router.send("service");
  await waitFor(async () => {
    const { tasks } = await inspect(BACKGROUND_CONTEXT);
    return (
      tasks.filter(({ record }) => record.kind === "eevee.background-shell").length === 2 &&
      (await p.backgroundTasks.list({ kind: "router" }))[0]?.status === "running"
    );
  }, "attached command waiting for the service's slot");
  harness.inspect = async (context) => {
    const snapshot = await inspect(context);
    harness.inspect = inspect;
    await writeFile(join(f.workDir, "release"), "");
    await p.root.waitForIdle(context);
    return snapshot;
  };
  const reopened = await f.restart();
  await waitFor(() => isProjectQuiet(reopened), "shutdown notice delivered");
  assert.equal(existsSync(join(f.workDir, "unexpected.txt")), false);
  const tasks = await reopened.backgroundTasks.list({ kind: "router" });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.cancelReason, "shutdown");
  const notices = (await conversationEntries(reopened.root)).filter(
    (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
  );
  assert.equal(notices.length, 1);
});

test("a model finishing after the shutdown scan cannot create another Shell", {
  timeout: 20000,
}, async (t) => {
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      if (last && messageText(last) === "late") {
        entered.resolve();
        await release.promise;
        return reply([call("bash", { command: marker, async: true })], { stopReason: "toolUse" });
      }
      return reply("Done.");
    }),
  });
  t.after(() => {
    release.resolve();
    return f.close();
  });
  const p = f.project;
  await p.router.send("late");
  await entered.promise;
  const { harness } = p;
  const inspect = harness.inspect.bind(harness);
  harness.inspect = async (context) => {
    const snapshot = await inspect(context);
    harness.inspect = inspect;
    release.resolve();
    await p.root.waitForIdle(context);
    await waitFor(
      async () =>
        (await p.backgroundTasks.list({ kind: "router" }, { status: "active" })).length === 0,
      "no running Shell",
    );
    return snapshot;
  };
  const reopened = await f.restart();
  assert.equal(existsSync(join(f.workDir, "unexpected.txt")), false);
  assert.deepEqual(await reopened.backgroundTasks.list({ kind: "router" }), []);
});
