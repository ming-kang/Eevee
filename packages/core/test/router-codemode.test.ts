import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { CodemodeToolDetails } from "@earendil-works/pi-durable/codemode";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  messageText,
  openTestProject,
  type ProjectFixture,
  routerCreateTicket,
  routerSendTicket,
  waitFor,
} from "./project-fixture.ts";

function script(code: string) {
  return reply([call("codemode", { code })], { stopReason: "toolUse" });
}

async function runRouterScript({ faux, project }: ProjectFixture, code: string) {
  faux.setResponses([script(code), ...fauxResponses(() => reply("Finished."))]);
  await project.router.send("Check the tools.");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const messages = (await conversationEntries(project.root)).flatMap((entry) => entry.model ?? []);
  const result = messages.find((m) => m.role === "toolResult" && m.toolName === "codemode");
  assert.ok(result?.role === "toolResult");
  assert.equal(result.isError, false, messageText(result));
  assert.ok(
    messages.some((m) => m.role === "assistant" && messageText(m) === "Finished."),
    messageText(result),
  );
  return result;
}

test("Router collaboration tools are direct-only; scripts cannot change work, questions or end the turn", async (t) => {
  const f = await openTestProject({ config: { toolPolicy: { router: { codemode: true } } } });
  t.after(() => f.close());
  const { project } = f;
  const ticket = await routerCreateTicket(project, { content: "# Draft\n" });
  const question = await project.questions.create({ items: [{ question: "Proceed?" }] });
  const attempts = {
    ticket: { action: "edit", ticketId: ticket.id, oldText: "Draft", newText: "Changed" },
    worker: {
      action: "start",
      profile: "Balanced",
      ticketId: ticket.id,
      title: "Review",
      prompt: "Check the draft.",
    },
    ask_user: { questions: [{ question: "Another decision?" }] },
    withdraw_question: { questionId: question.id },
    end_turn: {},
  };
  const code = `
    const calls = Object.entries(${JSON.stringify(attempts)});
    const results = await Promise.allSettled(calls.map(async ([name, args]) => tools[name](args)));
    if (results.some(r => r.status !== "rejected")) throw new Error(JSON.stringify(results));
  `;
  const result = await runRouterScript(f, code);
  assert.deepEqual((result.details as CodemodeToolDetails).calls, []);
  assert.deepEqual(await project.tickets.get(ticket.id), ticket);
  assert.deepEqual(await project.questions.list(), [question]);
  const { tools, callable } = await project.root.agent(BACKGROUND_CONTEXT);
  for (const name of Object.keys(attempts)) {
    assert.ok(
      tools.some((tool) => tool.name === name),
      name,
    );
    assert.ok(!callable.some((tool) => tool.name === name), name);
  }
});

test("Router Code Mode filters search results by default and retains nested calls in history", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  await writeFile(join(f.dir, "checks.txt"), "pass: parser\nfail: printer");
  const code = `
    const { paths } = await tools.find({ pattern: "*.txt" });
    const text = await tools.read({ path: paths[0] });
    return text.split("\\n").filter(line => line.startsWith("fail:"));
  `;
  const result = await runRouterScript(f, code);
  assert.match(messageText(result), /fail: printer/);
  assert.doesNotMatch(messageText(result), /pass: parser/);
  const { calls } = result.details as CodemodeToolDetails;
  assert.deepEqual(
    calls.map(({ name, status }) => [name, status]),
    [
      ["find", "ok"],
      ["read", "ok"],
    ],
  );
});

test("Worker Code Mode reads its own Ticket but not another Ticket", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { project } = f;
  const own = await routerCreateTicket(project, { content: "# Own brief\n" });
  const other = await routerCreateTicket(project, { content: "# Other brief\n" });
  f.faux.setResponses([
    script(`
      const own = await tools.read({ path: "eevee:${own.id}" });
      const [other] = await Promise.allSettled([tools.read({ path: "eevee:${other.id}" })]);
      return { own, status: other.status };
    `),
    reply("Checked."),
    reply("Noted."),
  ]);
  const { workerId } = await routerSendTicket(
    project,
    own.id,
    { kind: "start", profile: "Balanced", title: "Check" },
    "Read both.",
  );
  await waitFor(() => isProjectQuiet(project), "Worker reply");
  const { items } = await project.agents.entries(
    { kind: "worker", ticketId: own.id, workerId },
    { order: "ascending" },
    100,
  );
  const result = items.flatMap((entry) => entry.model ?? []).find((m) => m.role === "toolResult");
  assert.ok(result);
  assert.equal(result.isError, false, messageText(result));
  assert.match(messageText(result), /Own brief/);
  assert.match(messageText(result), /rejected/);
});

test("Worker Code Mode cannot read peer Worker summaries or exact messages even when links are in its Ticket body", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = ctx.messages.at(-1);
      const text = last ? messageText(last) : "";
      if (last?.role === "toolResult") return reply("Done checking.");
      if (last?.role === "user" && text.includes("RUN-ISOLATION-SCRIPT"))
        return script(`
          const own = await tools.read({ path: "eevee:OWN_TICKET" });
          const paths = JSON.parse('PATHS_JSON');
          const results = await Promise.allSettled(paths.map((path) => tools.read({ path })));
          const hist = await tools.history({ action: "search", query: "CALLER-OWN-SEED" });
          const summary = {
            ownOk: own.includes("Caller brief"),
            statuses: results.map((r) => r.status),
            leaked: JSON.stringify(results).includes("SECRET"),
            histOk: hist.includes("CALLER-OWN-SEED"),
          };
          return summary;
        `);
      if (text.includes("PEER-CODEMODE-TASK")) return reply("PEER-SECRET-ORIGINAL-REPLY.");
      if (text.includes("OTHER-CODEMODE-TASK")) return reply("OTHER-SECRET-CROSS-REPLY.");
      return reply("CALLER-OWN-REPLY.");
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  const ownTicket = await routerCreateTicket(project, { content: "# Caller brief\n" });
  const otherTicket = await routerCreateTicket(project, { content: "# Other brief\n" });
  const peerStart = await routerSendTicket(
    project,
    ownTicket.id,
    { kind: "start", profile: "Balanced", title: "Peer" },
    "PEER-CODEMODE-TASK",
  );
  const callerStart = await routerSendTicket(
    project,
    ownTicket.id,
    { kind: "start", profile: "Balanced", title: "Caller" },
    "CALLER-OWN-SEED",
  );
  await routerSendTicket(
    project,
    otherTicket.id,
    { kind: "start", profile: "Balanced", title: "Other" },
    "OTHER-CODEMODE-TASK",
  );
  await waitFor(() => isProjectQuiet(project), "all Workers replied");

  const peer = (await project.tickets.get(ownTicket.id)).workers.find(
    (w) => w.id === peerStart.workerId,
  );
  const other = (await project.tickets.get(otherTicket.id)).workers[0];
  assert.ok(peer?.reply?.entryId && other?.reply?.entryId);
  const peerUri = `eevee:${peer.id}/m-${peer.reply.entryId}`;
  const crossUri = `eevee:${other.id}/m-${other.reply.entryId}`;
  await project.router.work.edit(ownTicket.id, {
    revision: (await project.tickets.get(ownTicket.id)).revision,
    edits: [
      {
        oldText: "# Caller brief",
        newText: `# Caller brief\n\nEvidence for user: [peer](${peerUri}) and [other](${crossUri}).`,
      },
    ],
  });

  const scriptText = `
    const own = await tools.read({ path: "eevee:${ownTicket.id}" });
    const paths = ${JSON.stringify([
      `eevee:${peer.id}`,
      peerUri,
      `eevee:${other.id}`,
      crossUri,
      `eevee:${otherTicket.id}`,
    ])};
    const results = await Promise.allSettled(paths.map((path) => tools.read({ path })));
    const hist = await tools.history({ action: "search", query: "CALLER-OWN-SEED" });
    return {
      ownOk: own.includes("Evidence for user"),
      statuses: results.map((r) => r.status),
      leaked: JSON.stringify(results).includes("SECRET"),
      histOk: hist.includes("CALLER-OWN-SEED"),
    };
  `;
  f.faux.setResponses([script(scriptText), reply("Done checking.")]);
  await routerSendTicket(
    project,
    ownTicket.id,
    { kind: "send", workerId: callerStart.workerId },
    "RUN-ISOLATION-SCRIPT",
  );
  await waitFor(() => isProjectQuiet(project), "isolation script finished");
  const { items } = await project.agents.entries(
    { kind: "worker", ticketId: ownTicket.id, workerId: callerStart.workerId },
    { order: "ascending" },
    200,
  );
  const result = items
    .flatMap((entry) => entry.model ?? [])
    .filter((m) => m.role === "toolResult" && m.toolName === "codemode")
    .at(-1);
  assert.ok(result?.role === "toolResult");
  assert.equal(result.isError, false, messageText(result));
  const text = messageText(result);
  assert.match(text, /"ownOk":true/);
  assert.match(text, /"statuses":\["rejected","rejected","rejected","rejected","rejected"\]/);
  assert.match(text, /"leaked":false/);
  assert.match(text, /"histOk":true/);
  assert.doesNotMatch(text, /PEER-SECRET-ORIGINAL-REPLY|OTHER-SECRET-CROSS-REPLY/);
});
