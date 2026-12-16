import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  fauxProvider,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import type { Ticket } from "@eevee/protocol";
import { SPEC_CHANGED_NOTE } from "../src/worker-input.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

function requireWorker(ticket: Ticket, conversationId: number) {
  const worker = ticket.workers.find((item) => item.conversationId === conversationId);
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
        if (input.startsWith("Ticket tk-")) {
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
      assert.equal((await p.tickets.result(t.id, 1)).text, "Complete report.");
      assert.equal(result.status, "review");
      assert.equal(requireWorker(result, t.conversationId).n, 1);
      assert.equal(attempts, 2);
      assert.equal(notices.length, 1);
      assert.match(notices[0] ?? "", /Complete report/);
      assert.doesNotMatch(notices[0] ?? "", /Partial answer|empty final/);
      const { items } = await p.tickets.entries(t.id, t.conversationId, { order: "ascending" }, 50);
      assert.equal(items.filter((e) => e.kind === "pi.user").length, 1);
      assert.equal(items.filter((e) => e.kind === "eevee.reply-recovery").length, 1);
    } finally {
      await f.close();
    }
  });

  test(`repeated ${kind} replies fail visibly without publishing a partial report and require a fresh Worker`, async () => {
    let attempts = 0;
    const notices: string[] = [];
    const f = await openTestProject({
      responses: fauxResponses((ctx) => {
        const last = lastNonSystem(ctx);
        const input = last ? messageText(last) : "";
        if (input.startsWith("Ticket tk-")) {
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
      assert.equal(bad.status, "failed");
      assert.equal(requireWorker(bad, t.conversationId).failure?.reason, `${kind}_reply`);
      assert.equal((await p.tickets.result(t.id, 1)).text, undefined);
      assert.equal(attempts, 2);
      assert.equal(notices.length, 1);
      assert.match(notices[0] ?? "", /\[failed\]/);
      assert.doesNotMatch(notices[0] ?? "", /Partial answer|empty final/);
      await assert.rejects(
        p.tickets.send(t.id, { kind: "send", conversationId: t.conversationId }, "Replacement."),
        { code: "ticket_busy" },
      );
      const replacement = await p.tickets.send(
        t.id,
        { kind: "start", title: "Replacement" },
        "Replacement.",
      );
      assert.notEqual(replacement.conversationId, t.conversationId);
      assert.equal(replacement.run, 2);
      await waitFor(() => isProjectQuiet(p), "fresh Worker");
      const completed = await p.tickets.get(t.id);
      assert.equal((await p.tickets.result(t.id, replacement.run)).text, "Back.");
      assert.equal(requireWorker(completed, t.conversationId).status, "failed");
      assert.equal(requireWorker(completed, replacement.conversationId).n, 2);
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
      if (last && messageText(last).startsWith("Ticket tk-")) return reply("Noted.");
      attempts++;
      return reply("more than the entire tiny output budget", { stopReason: "length" });
    }),
  });
  try {
    const t = await startTicket(f.project, { title: "Cap", prompt: "Go" });
    await waitFor(() => isProjectQuiet(f.project), "cap");
    assert.equal(
      requireWorker(await f.project.tickets.get(t.id), t.conversationId).failure?.reason,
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
      return reply(input === "Change of plan" ? "Corrected." : "Noted.");
    }),
  });
  try {
    const p = f.project;
    const t = await startTicket(p, { title: "Read", prompt: "Initial request" });
    await waitFor(() => started, "hold");
    const steered = await p.tickets.send(
      t.id,
      { kind: "send", conversationId: t.conversationId },
      "Change of plan",
    );
    assert.equal(steered.conversationId, t.conversationId);
    assert.equal(steered.run, t.worker.n);
    assert.equal(steered.reportId, undefined);
    held.resolve();
    await waitFor(() => isProjectQuiet(p), "steer");
    assert.equal((await p.tickets.result(t.id, steered.run)).text, "Corrected.");
    assert.ok(
      !(await p.tickets.entries(t.id, t.conversationId, {}, 30)).items.some(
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
  test(`an explicit ${outcome} report releases its slot and makes late sends report-only`, async () => {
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
        return reply(text === "Still there?" ? "Still here." : "Ack.");
      }),
    });
    try {
      const p = f.project;
      const a = await startTicket(p, { title: "Service", prompt: "Run a service." });
      const owner = {
        kind: "ticket" as const,
        ticketId: a.id,
        conversationId: a.conversationId,
      };
      await waitFor(
        async () =>
          (await p.tickets.entries(a.id, a.conversationId, {}, 50)).items.some((e) =>
            e.model?.some((m) => m.role === "assistant" && messageText(m) === "Service ready."),
          ),
        "service reply",
      );
      await p.harness.waitForIdle(BACKGROUND_CONTEXT);
      const ready = await p.tickets.get(a.id);
      assert.equal(ready.status, outcome === "done" ? "review" : "blocked");
      assert.equal((await p.tickets.result(a.id, 1)).text, "Service ready.");
      assert.equal(ready.activeTasks, 1);
      const b = await startTicket(p, { title: "Other", prompt: "Other work" });
      await waitFor(async () => (await p.tickets.get(b.id)).status === "review", "slot released");
      const beforeLateMessage = await p.tickets.get(a.id);
      const receipt = await p.tickets.send(
        a.id,
        { kind: "send", conversationId: a.conversationId },
        "Still there?",
      );
      assert.equal(receipt.conversationId, a.conversationId);
      assert.equal(receipt.run, a.worker.n);
      assert.equal(receipt.reportId, "R-00001");
      assert.deepEqual(receipt.ticket, beforeLateMessage);
      assert.ok(
        !(await p.tickets.entries(a.id, a.conversationId, {}, 50)).items.some((entry) =>
          entry.model?.some((message) => messageText(message) === "Still there?"),
        ),
      );
      await assert.rejects(p.tickets.delete(a.id), { code: "ticket_busy" });
      const killed = await p.backgroundTasks.kill(owner, "task-1");
      assert.equal(killed.status, "cancelled");
      await p.harness.waitForIdle(BACKGROUND_CONTEXT);
      await waitFor(() => isProjectQuiet(p), "quiet after user kill");
      assert.equal(late, false);
      assert.equal((await p.tickets.get(a.id)).activeTasks, 0);
      assert.equal((await p.tickets.result(a.id, receipt.run)).text, "Service ready.");
      const { events } = await p.tickets.events(a.id);
      assert.equal(requireWorker(await p.tickets.get(a.id), a.conversationId).n, 1);
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "task.started" || event.type === "task.ended"
            ? [[event.type, event.data.taskId, event.conversationId, event.run]]
            : [],
        ),
        [
          ["task.started", "task-1", a.conversationId, 1],
          ["task.ended", "task-1", a.conversationId, 1],
        ],
      );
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
        (await p.tickets.entries(a.id, a.conversationId, {}, 50)).items.some((e) =>
          e.model?.some((m) => m.role === "assistant" && messageText(m) === "Waiting for task."),
        ),
      "waiting",
    );
    await p.harness.waitForIdle(BACKGROUND_CONTEXT);
    const waiting = await p.tickets.get(a.id);
    assert.equal(waiting.status, "running");
    assert.deepEqual((await p.tickets.results(a.id)).results, []);
    await p.tickets.update(a.id, { body: "Also check the output." });
    await waitFor(() => reread.includes("Also check the output."), "requirements while waiting");
    await p.harness.waitForIdle(BACKGROUND_CONTEXT);
    await p.backgroundTasks.kill(
      { kind: "ticket", ticketId: a.id, conversationId: a.conversationId },
      "task-1",
    );
    await waitFor(() => isProjectQuiet(p), "normal task wake");
    const final = await p.tickets.result(a.id, 1);
    assert.equal(final.text, "Observed cancellation.");
    assert.equal(final.specVersion, 2);
    assert.deepEqual(final.editedPaths, ["done.md"]);
  } finally {
    await f.close();
  }
});
