import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  fauxProvider,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import type { Ticket, WorkerId } from "@eevee/protocol";
import { SPEC_CHANGED_NOTE, ticketActivity } from "@eevee/protocol";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  routerUpdateTicket,
  startTicket,
  waitFor,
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
      assert.equal(ticketActivity(result), "replied");
      assert.equal(attempts, 2);
      assert.equal(notices.length, 1);
      assert.match(notices[0] ?? "", /Complete report/);
      assert.doesNotMatch(notices[0] ?? "", /Partial answer|empty final/);
      const { items } = await p.tickets.entries(t.id, t.workerId, { order: "ascending" }, 50);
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
      assert.equal(bad.status, "open");
      assert.equal(ticketActivity(bad), "failed");
      assert.equal(requireWorker(bad, t.workerId).failure?.reason, `${kind}_reply`);
      assert.equal((await p.tickets.result(t.id, t.workerId)).text, undefined);
      assert.equal(attempts, 2);
      assert.equal(notices.length, 1);
      assert.match(notices[0] ?? "", /\[Worker failed:/);
      assert.doesNotMatch(notices[0] ?? "", /Partial answer|empty final/);
      const replacement = await routerSendTicket(
        p,
        t.id,
        { kind: "start", title: "Replacement" },
        "Replacement.",
      );
      assert.notEqual(replacement.workerId, t.workerId);
      await waitFor(() => isProjectQuiet(p), "fresh Worker");
      const completed = await p.tickets.get(t.id);
      assert.equal((await p.tickets.result(t.id, replacement.workerId)).text, "Back.");
      assert.equal(requireWorker(completed, t.workerId).status, "failed");
      assert.equal(requireWorker(completed, replacement.workerId).dispatchNo, 2);
      assert.equal((await p.tickets.results(t.id)).results.length, 2);
    } finally {
      await f.close();
    }
  });
}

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

test("automatic Router recovery preserves manual retry of the real prompt", async () => {
  const inputs: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      inputs.push(last ? messageText(last) : "");
      return inputs.length === 1
        ? reply("Short.", { stopReason: "length" })
        : reply("Long enough.");
    }),
  });
  try {
    const p = f.project;
    await p.router.send("Tell me.");
    await waitFor(() => isProjectQuiet(p), "Router recovery");
    assert.equal(inputs.length, 2);
    await p.router.retry();
    await waitFor(() => isProjectQuiet(p), "Router manual retry");
    assert.equal(inputs.length, 3);
    assert.equal(inputs[2], "Tell me.");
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
    assert.equal(steered.dispatchNo, t.worker.dispatchNo);
    held.resolve();
    await waitFor(() => isProjectQuiet(p), "steer");
    assert.equal((await p.tickets.result(t.id, steered.workerId)).text, "Corrected.");
    assert.ok(
      !(await p.tickets.entries(t.id, t.workerId, {}, 30)).items.some(
        (e) => e.kind === "eevee.reply-recovery",
      ),
    );
  } finally {
    held.resolve();
    await f.close();
  }
});

const longCommand = `${JSON.stringify(process.execPath.replaceAll("\\", "/"))} -e 'setTimeout(()=>{},30000)'`;

for (const outcome of ["done", "blocked"] as const) {
  test(`an explicit ${outcome} reply releases its slot and feedback resumes the same Worker`, async () => {
    let late = false;
    const f = await openTestProject({
      config: { limits: { maxActiveWorkers: 1 } },
      responses: fauxResponses((ctx) => {
        const m = lastNonSystem(ctx);
        const text = m ? messageText(m) : "";
        if (text.endsWith("Run a service.")) {
          return reply([call("bash", { command: longCommand, background: true })], {
            stopReason: "toolUse",
          });
        }
        if (m?.role === "toolResult" && m.toolName === "bash") {
          return reply([call("ticket", { action: "outcome", value: outcome })], {
            stopReason: "toolUse",
          });
        }
        if (m?.role === "toolResult" && m.toolName === "ticket") return reply("Service ready.");
        if (text.startsWith("Background task ")) late = true;
        return reply(text.endsWith("Still there?") ? "Still here." : "Ack.");
      }),
    });
    try {
      const p = f.project;
      const a = await startTicket(p, { title: "Service", prompt: "Run a service." });
      const owner = {
        kind: "ticket" as const,
        ticketId: a.id,
        workerId: a.workerId,
      };
      await waitFor(
        async () =>
          (await p.tickets.entries(a.id, a.workerId, {}, 50)).items.some((e) =>
            e.model?.some((m) => m.role === "assistant" && messageText(m) === "Service ready."),
          ),
        "service reply",
      );
      await p.harness.waitForIdle(BACKGROUND_CONTEXT);
      const ready = await p.tickets.get(a.id);
      assert.equal(ready.status, "open");
      assert.equal(ready.workers[0]?.status, outcome === "done" ? "review" : "blocked");
      assert.equal(ticketActivity(ready), "replied");
      assert.equal((await p.tickets.result(a.id, a.workerId)).text, "Service ready.");
      assert.equal(ready.activeTasks, 1);
      const b = await startTicket(p, { title: "Other", prompt: "Other work" });
      await waitFor(
        async () => ticketActivity(await p.tickets.get(b.id)) === "replied",
        "slot released",
      );
      const beforeLateMessage = await p.tickets.get(a.id);
      const receipt = await routerSendTicket(
        p,
        a.id,
        { kind: "send", workerId: a.workerId },
        "Still there?",
      );
      assert.equal(receipt.workerId, a.workerId);
      assert.equal(receipt.dispatchNo, a.worker.dispatchNo);
      assert.equal(receipt.ticket.workers.length, beforeLateMessage.workers.length);
      await waitFor(
        async () => ticketActivity(await p.tickets.get(a.id)) === "replied",
        "follow-up reply",
      );
      assert.equal((await p.tickets.result(a.id, a.workerId)).text, "Still here.");
      assert.equal((await p.tickets.get(a.id)).activeTasks, 1);
      await assert.rejects(p.tickets.delete(a.id), { code: "ticket_busy" });
      const [activeTask] = await p.backgroundTasks.list(owner, { status: "active" });
      assert.ok(activeTask);
      const killed = await p.backgroundTasks.kill(owner, activeTask.id);
      assert.equal(killed.status, "cancelled");
      await p.harness.waitForIdle(BACKGROUND_CONTEXT);
      await waitFor(() => isProjectQuiet(p), "quiet after user kill");
      assert.equal(late, false);
      assert.equal((await p.tickets.get(a.id)).activeTasks, 0);
      assert.equal((await p.tickets.result(a.id, receipt.workerId)).text, "Still here.");
    } finally {
      await f.close();
    }
  });
}

test("ordinary background work still wakes the Worker; Edited includes earlier successful writes but not failed edits", async () => {
  let reread = "";
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const m = lastNonSystem(ctx);
      const text = m ? messageText(m) : "";
      if (text.includes(SPEC_CHANGED_NOTE))
        return reply([call("ticket", { action: "read" })], { stopReason: "toolUse" });
      if (m?.role === "toolResult" && m.toolName === "ticket") reread = text;
      if (text.endsWith("Run checks.")) {
        return reply(
          [
            call("write", { path: "done.md", content: "ok" }),
            call("edit", {
              path: "missing.md",
              edits: [{ oldText: "absent", newText: "new" }],
            }),
            call("bash", { command: longCommand, background: true }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (m?.role === "toolResult") return reply("Waiting for task.");
      return reply(text.startsWith("Background task ") ? "Observed cancellation." : "Ack.");
    }),
  });
  try {
    const p = f.project;
    const a = await startTicket(p, { title: "Checks", prompt: "Run checks." });
    await waitFor(
      async () =>
        (await p.tickets.entries(a.id, a.workerId, {}, 50)).items.some((e) =>
          e.model?.some((m) => m.role === "assistant" && messageText(m) === "Waiting for task."),
        ),
      "waiting",
    );
    await p.harness.waitForIdle(BACKGROUND_CONTEXT);
    const waiting = await p.tickets.get(a.id);
    assert.equal(ticketActivity(waiting), "running");
    await routerUpdateTicket(p, a.id, { body: "Also check the output." });
    await waitFor(() => reread.includes("Also check the output."), "requirements while waiting");
    await p.harness.waitForIdle(BACKGROUND_CONTEXT);
    const checksOwner = {
      kind: "ticket" as const,
      ticketId: a.id,
      workerId: a.workerId,
    };
    const [checkTask] = await p.backgroundTasks.list(checksOwner, { status: "active" });
    assert.ok(checkTask);
    await p.backgroundTasks.kill(checksOwner, checkTask.id);
    await waitFor(() => isProjectQuiet(p), "normal task wake");
    const final = await p.tickets.result(a.id, a.workerId);
    assert.equal(final.text, "Observed cancellation.");
    assert.equal(final.specVersion, 2);
    assert.deepEqual(final.editedPaths, ["done.md"]);
  } finally {
    await f.close();
  }
});
