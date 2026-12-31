import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  fauxProvider,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import type { Ticket, WorkerId } from "@eevee/protocol";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerEditTicket,
  routerSendTicket,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

function requireWorker(ticket: Ticket, workerId: WorkerId) {
  const worker = ticket.workers.find((item) => item.id === workerId);
  assert.ok(worker !== undefined);
  return worker;
}

for (const [kind, text, stopReason] of [
  ["empty", "   ", "stop"],
  ["truncated", "Partial answer", "length"],
] as const) {
  test(`a ${kind} Worker reply gets one chance to produce a complete report`, async () => {
    let attempts = 0;
    const notices: string[] = [];
    const f = await openTestProject({
      responses: fauxResponses((ctx) => {
        const last = lastNonSystem(ctx);
        const input = last ? messageText(last) : "";
        if (input.startsWith("[Worker ")) {
          notices.push(input);
          return reply("Noted.");
        }
        return ++attempts === 1 ? reply(text, { stopReason }) : reply("Complete report.");
      }),
    });
    try {
      const p = f.project;
      const t = await startTicket(p, { title: "Recover", prompt: "Go" });
      await waitFor(() => isProjectQuiet(p), "final answer");
      const result = await p.tickets.get(t.id);
      assert.equal((await p.tickets.result(t.id, t.workerId)).text, "Complete report.");
      assert.equal(requireWorker(result, t.workerId).activity, "idle");
      assert.equal(attempts, 2);
      assert.equal(
        notices.length,
        1,
        `expected exactly one Router notice, got: ${notices.join("\n")}`,
      );
      assert.ok(notices[0]?.includes("Complete report"));
      assert.doesNotMatch(notices.join("\n"), /Partial answer/);
      const { items } = await p.agents.entries(
        { kind: "worker", ticketId: t.id, workerId: t.workerId },
        { order: "ascending" },
        50,
      );
      assert.equal(items.filter((e) => e.kind === "eevee.router-message").length, 1);
      assert.equal(items.filter((e) => e.kind === "eevee.reply-recovery").length, 1);
    } finally {
      await f.close();
    }
  });

  test(`repeated ${kind} replies fail visibly without publishing a partial report, and a fresh Worker can replace it`, async () => {
    let attempts = 0;
    const notices: string[] = [];
    const f = await openTestProject({
      responses: fauxResponses((ctx) => {
        const last = lastNonSystem(ctx);
        const input = last ? messageText(last) : "";
        if (input.startsWith("[Worker ")) {
          notices.push(input);
          return reply("Noted.");
        }
        if (last?.role === "user" && input.endsWith("Replacement.")) return reply("Back.");
        attempts++;
        return reply(text, { stopReason });
      }),
    });
    try {
      const p = f.project;
      const t = await startTicket(p, { title: "Incomplete", prompt: "Go" });
      await waitFor(() => isProjectQuiet(p), "bounded failure");
      const bad = await p.tickets.get(t.id);
      assert.equal(bad.closedAt, undefined);
      assert.equal(requireWorker(bad, t.workerId).closedAt, undefined);
      assert.equal(requireWorker(bad, t.workerId).failure?.reason, `${kind}_reply`);
      assert.equal((await p.tickets.result(t.id, t.workerId)).text, undefined);
      assert.equal(attempts, 2);
      assert.equal(notices.length, 1, `expected one failure notice, got: ${notices.join("\n")}`);
      assert.match(notices[0] ?? "", /\[Worker failed:/);
      assert.ok(notices[0]?.includes(`${kind}_reply`), notices[0]);
      assert.doesNotMatch(notices.join("\n"), /Partial answer/);
      const replacement = await routerSendTicket(
        p,
        t.id,
        { kind: "start", profile: "Balanced", title: "Replacement" },
        "Replacement.",
      );
      assert.notEqual(replacement.workerId, t.workerId);
      await waitFor(() => isProjectQuiet(p), "fresh Worker");
      const completed = await p.tickets.get(t.id);
      assert.equal((await p.tickets.result(t.id, replacement.workerId)).text, "Back.");
      assert.equal(requireWorker(completed, t.workerId).closedAt, undefined);
      assert.equal(requireWorker(completed, t.workerId).failure?.reason, `${kind}_reply`);
      assert.equal(completed.workers.at(-1)?.id, replacement.workerId);
      assert.equal(completed.workers.length, 2);
    } finally {
      await f.close();
    }
  });
}

test("a clipped Worker notice identifies the exact reply without prescribing a disabled tool", async (t) => {
  let received = "";
  const f = await openTestProject({
    config: { toolPolicy: { router: { open: false, history: false } } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Long report.")) return reply(`${"x".repeat(17_000)}tail`);
      received = text;
      return reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const ticket = await startTicket(f.project, { title: "Long", prompt: "Long report." });
  await waitFor(() => isProjectQuiet(f.project), "clipped reply");
  const worker = await workerOf(f.project, ticket.id, ticket.workerId);
  assert.ok(received.includes(`eevee:${ticket.workerId}/m-${worker.reply?.entryId}`));
  assert.match(received, /1004 more characters omitted/);
  assert.doesNotMatch(received, /open the reply|tail/);
});

test("a true model output limit does not trigger an identical expensive retry", async () => {
  let attempts = 0;
  const f = await openTestProject({
    faux: fauxProvider({ models: [{ id: "faux-1", maxTokens: 1 }] }),
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last && messageText(last).startsWith("[Worker ")) return reply("Noted.");
      attempts++;
      return reply("more than the entire tiny output budget", { stopReason: "length" });
    }),
  });
  try {
    const t = await startTicket(f.project, { title: "Cap", prompt: "Go" });
    await waitFor(() => isProjectQuiet(f.project), "cap");
    assert.equal(
      requireWorker(await f.project.tickets.get(t.id), t.workerId).failure?.reason,
      "truncated_reply",
    );
    assert.equal(attempts, 1);
  } finally {
    await f.close();
  }
});

test("a truncated Router reply continues once automatically and leaves nothing to retry", async () => {
  let attempts = 0;
  const f = await openTestProject({
    responses: fauxResponses(() =>
      ++attempts === 1 ? reply("Partial", { stopReason: "length" }) : reply("Complete answer."),
    ),
  });
  try {
    const p = f.project;
    await p.router.send("Tell me.");
    await waitFor(() => isProjectQuiet(p), "Router recovery");
    assert.equal(attempts, 2);
    const { items } = await p.agents.entries({ kind: "router" }, { order: "ascending" }, 50);
    assert.equal(items.filter((entry) => entry.kind === "eevee.reply-recovery").length, 1);
    assert.equal(items.filter((entry) => entry.kind === "pi.user").length, 1);
    await assert.rejects(p.router.retry(), { code: "nothing_to_retry" });
    assert.equal(attempts, 2);
  } finally {
    await f.close();
  }
});

test("manual retry after a failed Router turn keeps the real prompt once", async () => {
  const requests: string[][] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      requests.push(ctx.messages.filter((m) => m.role !== "system").map(messageText));
      return requests.length === 1
        ? reply("provider failure", { stopReason: "error", errorMessage: "provider unavailable" })
        : reply("Recovered after manual retry.");
    }),
  });
  try {
    const p = f.project;
    await p.router.send("Tell me.");
    await p.root.waitForIdle(BACKGROUND_CONTEXT);
    await p.router.retry();
    await waitFor(() => isProjectQuiet(p), "Router manual retry");
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.filter((text) => text === "Tell me.").length, 1);
    assert.ok(
      (await p.root.context(BACKGROUND_CONTEXT)).messages.some(
        (message) => messageText(message) === "Recovered after manual retry.",
      ),
    );
  } finally {
    await f.close();
  }
});

test("real steering takes precedence over automatic reply recovery", async () => {
  let started = false;
  const held = Promise.withResolvers<void>();
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const input = last ? messageText(last) : "";
      if (input.endsWith("Initial request")) {
        started = true;
        await held.promise;
        return reply("Partial.", { stopReason: "length" });
      }
      return reply(input.endsWith("Change of plan") ? "Corrected." : "Noted.");
    }),
  });
  try {
    const p = f.project;
    const t = await startTicket(p, { title: "Read", prompt: "Initial request" });
    await waitFor(() => started, "hold");
    const steered = await routerSendTicket(
      p,
      t.id,
      { kind: "send", workerId: t.workerId },
      "Change of plan",
    );
    assert.equal(steered.workerId, t.workerId);
    held.resolve();
    await waitFor(() => isProjectQuiet(p), "steer");
    assert.equal((await p.tickets.result(t.id, steered.workerId)).text, "Corrected.");
    assert.ok(
      !(
        await p.agents.entries({ kind: "worker", ticketId: t.id, workerId: t.workerId }, {}, 30)
      ).items.some((e) => e.kind === "eevee.reply-recovery"),
    );
  } finally {
    held.resolve();
    await f.close();
  }
});

const longCommand = `${JSON.stringify(process.execPath.replaceAll("\\", "/"))} -e 'setTimeout(()=>{},30000)'`;

test("a normal reply with a running background task settles immediately and keeps task ownership for follow-up and user kill", async () => {
  let late = false;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses((ctx) => {
      const m = lastNonSystem(ctx);
      const text = m ? messageText(m) : "";
      if (text.endsWith("Run a service.")) {
        return reply([call("bash", { command: longCommand, async: true })], {
          stopReason: "toolUse",
        });
      }
      if (m?.role === "toolResult" && m.toolName === "bash") {
        return reply("Service ready.");
      }
      if (text.startsWith("Background task ")) late = true;
      return reply(text.endsWith("Still there?") ? "Still here." : "Other done.");
    }),
  });
  try {
    const p = f.project;
    const a = await startTicket(p, { title: "Service", prompt: "Run a service." });
    const owner = {
      kind: "worker" as const,
      ticketId: a.id,
      workerId: a.workerId,
    };
    await waitFor(
      async () => (await p.tickets.result(a.id, a.workerId)).text === "Service ready.",
      "service reply settles without waiting for background task",
    );
    await p.harness.waitForIdle(BACKGROUND_CONTEXT);
    const ready = await p.tickets.get(a.id);
    assert.equal(ready.closedAt, undefined);
    assert.equal(ready.workers[0]?.closedAt, undefined);
    assert.equal(ready.workers[0]?.activity, "idle");
    assert.equal(ready.activeTasks, 1);
    const [activeService] = await p.backgroundTasks.list(owner, { status: "active" });
    assert.ok(activeService);
    assert.equal("detached" in activeService, false, "active task is not detached on reply settle");

    const b = await startTicket(p, { title: "Other", prompt: "Other work" });
    await waitFor(
      async () => (await p.tickets.result(b.id, b.workerId)).text === "Other done.",
      "slot released",
    );
    assert.equal((await workerOf(p, b.id, b.workerId)).activity, "idle");

    const receipt = await routerSendTicket(
      p,
      a.id,
      { kind: "send", workerId: a.workerId },
      "Still there?",
    );
    assert.equal(receipt.workerId, a.workerId);
    await waitFor(
      async () => (await p.tickets.result(a.id, a.workerId)).text === "Still here.",
      "follow-up reply",
    );
    assert.equal((await workerOf(p, a.id, a.workerId)).activity, "idle");
    assert.equal((await p.tickets.get(a.id)).activeTasks, 1);

    const [stillActive] = await p.backgroundTasks.list(owner, { status: "active" });
    assert.ok(stillActive);
    const killed = await p.backgroundTasks.kill(owner, stillActive.id);
    assert.equal(killed.status, "cancelled");
    await p.harness.waitForIdle(BACKGROUND_CONTEXT);
    await waitFor(() => isProjectQuiet(p), "quiet after kill");
    assert.equal(late, true, "user kill task result steered into idle owner");
    assert.equal((await p.tickets.get(a.id)).activeTasks, 0);
    assert.equal((await p.tickets.get(a.id)).workers[0]?.closedAt, undefined);
  } finally {
    await f.close();
  }
});

test("Worker reads updated Ticket after explicit send and editedPaths keep successful writes only, not failed edits", async () => {
  let reread = "";
  let ticketRef = "";
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const m = lastNonSystem(ctx);
      const text = m ? messageText(m) : "";
      if (text === "[Router]\nProceed after edit." && m?.role === "user") {
        return reply([call("open", { ref: ticketRef })], { stopReason: "toolUse" });
      }
      if (m?.role === "toolResult" && m.toolName === "open") {
        reread = text;
        return reply("Updated brief reviewed.");
      }
      if (text.endsWith("Run checks.")) {
        return reply(
          [
            call("write", { path: "done.md", content: "ok" }),
            call("edit", {
              path: "missing.md",
              edits: [{ oldText: "absent", newText: "new" }],
            }),
            call("bash", { command: longCommand, async: true }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (m?.role === "toolResult") return reply("First checks reply.");
      return reply("Ack.");
    }),
  });
  try {
    const p = f.project;
    const a = await startTicket(p, { title: "Checks", prompt: "Run checks." });
    ticketRef = `eevee:${a.id}`;
    await waitFor(
      async () => (await p.tickets.result(a.id, a.workerId)).text === "First checks reply.",
      "first reply settled",
    );
    assert.deepEqual((await p.tickets.result(a.id, a.workerId)).editedPaths, ["done.md"]);

    await routerEditTicket(p, a.id, {
      oldText: "# Checks",
      newText: "# Checks\n\nAlso check the output.",
    });
    await routerSendTicket(p, a.id, { kind: "send", workerId: a.workerId }, "Proceed after edit.");
    await waitFor(() => reread.includes("Also check the output."), "updated brief read after edit");
    await waitFor(() => isProjectQuiet(p), "quiet after review");
    const final = await p.tickets.result(a.id, a.workerId);
    assert.equal(final.text, "Updated brief reviewed.");
    assert.deepEqual(final.editedPaths, ["done.md"]);
    assert.equal((await workerOf(p, a.id, a.workerId)).closedAt, undefined);

    const checksOwner = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };
    const [checkTask] = await p.backgroundTasks.list(checksOwner, { status: "active" });
    assert.ok(checkTask);
    await p.backgroundTasks.kill(checksOwner, checkTask.id);
  } finally {
    await f.close();
  }
});
