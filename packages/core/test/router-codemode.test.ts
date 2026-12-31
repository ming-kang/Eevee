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
  await writeFile(join(f.workDir, "checks.txt"), "pass: parser\nfail: printer");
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

test("Worker Code Mode follows project references while history searches only its own conversation", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = ctx.messages.at(-1);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.includes("Peer assignment"))
        return reply("Peer original finding: [data](evidence.txt)");
      if (last?.role === "user" && text.includes("Peer update"))
        return reply("Peer latest finding");
      return reply("Acknowledged.");
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  const own = await routerCreateTicket(project, { content: "# Own brief\n" });
  const other = await routerCreateTicket(project, { content: "# Other brief\n" });
  const peer = await routerSendTicket(
    project,
    other.id,
    { kind: "start", profile: "Balanced", title: "Peer", cwd: "eevee:ws-1/" },
    "Peer assignment",
  );
  await waitFor(() => isProjectQuiet(project), "first reply");
  const original = (await project.tickets.get(other.id)).workers[0]?.reply?.entryId;
  assert.ok(original);
  await routerSendTicket(
    project,
    other.id,
    { kind: "send", workerId: peer.workerId },
    "Peer update",
  );
  await waitFor(() => isProjectQuiet(project), "second reply");
  const uri = `eevee:${peer.workerId}/m-${original}`;
  await project.router.work.edit(own.id, {
    revision: own.revision,
    edits: [{ oldText: "Own brief", newText: `Own brief [source](${uri})` }],
  });
  f.faux.setResponses([
    script(`
      const original = "Peer original" + " finding";
      const assignment = "Caller" + " assignment";
      const history = await tools.history({ action: "search", query: original });
      const self = await tools.history({ action: "search", query: assignment });
      const { text: own } = await tools.open({ ref: "eevee:${own.id}" });
      const { text: other } = await tools.open({ ref: "eevee:${other.id}" });
      const { text: summary } = await tools.open({ ref: "eevee:${peer.workerId}" });
      const { text: exact, links } = await tools.open({ ref: "${uri}" });
      return {
        historyScoped: !history.includes(original) && self.includes(assignment),
        linked: own.includes("${uri}") && other.includes("Other brief"),
        latest: summary.includes("Peer latest finding"),
        original: exact.includes(original) && !exact.includes("Peer latest finding"),
        source: exact.includes("[data](evidence.txt)") && !exact.includes("eevee:ws-1/") && links.includes("eevee:ws-1/evidence.txt"),
      };
    `),
    reply("Checked."),
    reply("Noted."),
  ]);
  const { workerId } = await routerSendTicket(
    project,
    own.id,
    { kind: "start", profile: "Balanced", title: "Check" },
    "Caller assignment",
  );
  await waitFor(() => isProjectQuiet(project), "Worker checks");
  const { items } = await project.agents.entries(
    { kind: "worker", ticketId: own.id, workerId },
    { order: "ascending" },
    100,
  );
  const result = items
    .flatMap((entry) => entry.model ?? [])
    .find((m) => m.role === "toolResult" && m.toolName === "codemode");
  assert.ok(result?.role === "toolResult");
  assert.equal(result.isError, false, messageText(result));
  for (const key of ["historyScoped", "linked", "latest", "original", "source"])
    assert.ok(messageText(result).includes(`"${key}":true`), messageText(result));
});
