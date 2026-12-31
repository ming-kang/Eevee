import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";
import { isWorkerCall, rootWorkerReplies } from "./task-fixture.ts";

const quiet = () => reply([call("end_turn", {})], { stopReason: "toolUse" });

test("Worker can end quietly and answer a new message after restart", async (t) => {
  let calls = 0;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      calls++;
      const last = lastNonSystem(ctx);
      return last && messageText(last).endsWith("Now answer.") ? reply("Ready.") : quiet();
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Wait", prompt: "Wait here." });
  await waitFor(() => isProjectQuiet(p), "silent end");
  const worker = await workerOf(p, id, workerId);
  assert.equal(worker.activity, "idle");
  assert.equal(worker.reply, undefined);
  assert.equal(worker.failure, undefined);
  assert.equal(calls, 1);
  const restarted = await f.restart();
  await routerSendTicket(restarted, id, { kind: "send", workerId }, "Now answer.");
  await waitFor(() => isProjectQuiet(restarted), "follow-up");
  assert.equal((await restarted.tickets.result(id, workerId)).text, "Ready.");
  assert.deepEqual(
    (await rootWorkerReplies(restarted)).map((r) => r.body),
    ["Ready."],
  );
  assert.equal(calls, 3);

  const previous = (await workerOf(restarted, id, workerId)).reply;
  assert.ok(previous);
  await routerSendTicket(restarted, id, { kind: "send", workerId }, "No reply needed.");
  await waitFor(() => isProjectQuiet(restarted), "silent follow-up");
  const latest = await workerOf(restarted, id, workerId);
  assert.deepEqual(latest.reply, previous);
  assert.equal(latest.failure, undefined);
  assert.equal((await restarted.tickets.result(id, workerId)).text, "Ready.");
  assert.equal((await rootWorkerReplies(restarted)).length, 1);
  assert.equal(calls, 4);
});

test("Worker Code Mode cannot end a turn", async (t) => {
  const code = "return await tools.end_turn({});";
  const f = await openTestProject({
    responses: [
      reply([call("codemode", { code })], { stopReason: "toolUse" }),
      reply("Still working."),
      quiet(),
    ],
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Code Mode", prompt: "Try ending." });
  await waitFor(() => isProjectQuiet(p), "Worker reply after rejected nested call");
  const { items } = await p.agents.entries({ kind: "worker", ticketId: id, workerId }, {}, 20);
  const result = items.flatMap((entry) => entry.model ?? []).find((m) => m.role === "toolResult");
  assert.ok(result?.isError);
  assert.match(messageText(result), /end_turn/);
  assert.equal((await p.tickets.result(id, workerId)).text, "Still working.");
});

for (const [stopReason, reason] of [
  ["stop", "empty_reply"],
  ["length", "truncated_reply"],
] as const) {
  test(`unexecuted end_turn in a ${stopReason} response still gets recovery and ${reason}`, async (t) => {
    let attempts = 0;
    const f = await openTestProject({
      responses: fauxResponses((ctx) => {
        if (!isWorkerCall(ctx)) return quiet();
        attempts++;
        return reply([call("end_turn", {})], { stopReason });
      }),
    });
    t.after(() => f.close());
    const p = f.project;
    const { id, workerId } = await startTicket(p, { title: "Incomplete", prompt: "Go." });
    await waitFor(() => isProjectQuiet(p), "bounded recovery");
    assert.equal(attempts, 2);
    assert.equal((await workerOf(p, id, workerId)).failure?.reason, reason);
    assert.deepEqual(
      (await rootWorkerReplies(p)).map((r) => r.status),
      ["failed"],
    );
  });
}

test("background completion resumes the quiet Worker and only its answer wakes the Router", async (t) => {
  const node = JSON.stringify(process.execPath.replaceAll("\\", "/"));
  const command = `${node} -e 'setInterval(()=>{if(require("fs").existsSync("ready"))process.exit(0)},50)'`;
  let routerCalls = 0;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      if (!isWorkerCall(ctx)) {
        routerCalls++;
        return quiet();
      }
      const last = lastNonSystem(ctx);
      if (last?.role === "toolResult") return quiet();
      if (last && messageText(last).startsWith("Background task "))
        return reply("Checks finished.");
      return reply([call("bash", { command, async: true })], { stopReason: "toolUse" });
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Checks", prompt: "Run checks." });
  await waitFor(() => isProjectQuiet(p), "waiting for background work");
  assert.equal((await p.tickets.get(id)).activeTasks, 1);
  assert.equal(routerCalls, 0);
  await writeFile(join(f.workDir, "ready"), "");
  await waitFor(
    async () =>
      (await p.tickets.result(id, workerId)).text === "Checks finished." &&
      (await isProjectQuiet(p)),
    "background result",
  );
  assert.equal(routerCalls, 1);
  assert.deepEqual(
    (await rootWorkerReplies(p)).map((r) => r.workerId),
    [workerId],
  );
});
