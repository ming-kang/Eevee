import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { ProjectHandle } from "../src/index.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { openTestProject, startTicket } from "./project-fixture.ts";

async function renderSections(
  project: Pick<ProjectHandle, "harness">,
  conversation: Conversation,
  keys: readonly string[],
) {
  const agent = await conversation.agent(BACKGROUND_CONTEXT);
  const parts: string[] = [];
  for (const key of keys) {
    const entry = agent.sections.find((section) => section.key === key);
    assert.ok(entry, `missing prompt section ${key}`);
    const rendered = await entry.render(
      { conversationId: conversation.id, agent, env: undefined, shown: {}, read: project.harness },
      BACKGROUND_CONTEXT,
    );
    assert.ok(rendered, `empty prompt section ${key}`);
    parts.push(rendered);
  }
  return parts.join("\n\n");
}

const ROUTER_TOPICS: Record<string, RegExp> = {
  "user priority and authorization": /latest message and current authorization/,
  "annotation feedback is the request":
    /In <annotations>, the user's feedback is the request; a quote alone changes nothing/,
  "silence is not consent": /silence is not consent/,
  "user-closed work stays closed": /user closed unless the user asks/,
  "silent routine coordination": /end_turn/,
  "Worker has no main chat": /not your conversation with the user/,
  "shared background in Ticket": /design decisions.*background in the Ticket/,
  "write boundaries": /write boundaries/,
  "optional Ticket sections": /## Todos.*## Reports/,
  "Workers read but do not edit Ticket": /Workers read the Ticket but do not edit it/,
  "stable message links": /eevee:w-N\/m-M.*stays fixed/,
  "edits announced via worker send": /edits do not reach Workers.*worker send/s,
  "Ticket read URI": /eevee:t-N/,
  "Worker read URI": /eevee:w-N/,
  "history search": /history search/,
  "normal close seals idle Workers": /closes idle Workers together/,
  "normal close blocks undelivered work and cleanup": /undelivered messages[\s\S]*cleaning up/,
  "reopen keeps closed Workers closed": /never revives closed Workers/,
  "task results return to creator": /results go back to their creator/,
  "async message or blocked reply answered with send":
    /message_router[\s\S]*end its turn[\s\S]*worker send/,
  "no waiting tasks": /just to wait or poll/,
  "permanent close is explicit": /explicit permanent stop/,
  "stopTasks reserved for escalation": /stopTasks: true/,
  "combined result verified": /verify the combined result/,
};

const WORKER_TOPICS: Record<string, RegExp> = {
  "Worker has no main chat": /do not see the Router's conversation with the user/,
  "brief refreshed on assignment and compaction":
    /<ticket> brief on assignment and after compaction/,
  "current Ticket read": /read\(\{ path: "eevee:t-N"/,
  "own history": /Use history to search/,
  "delivery receipt only": /returns only a delivery receipt/,
  "mid-turn message for independent work": /independent work to continue/,
  "no tasks created to wait": /start tasks just to wait/,
  "blocked natural reply ends turn": /reply normally with what you need and end your turn/,
  "Router answers via worker send": /worker send.*normal Router message/,
  "Worker owns its background tasks": /Background tasks you start belong to you/,
  "unverified work named": /not yet verified/,
  "standalone reply for Reports": /standalone.*## Reports/,
  "write boundaries": /respect your write boundaries/,
  "unrelated work preserved": /preserve unrelated work/,
  "out-of-scope issues reported": /outside your assignment instead of fixing them/,
};

const STALE_PROMPT_CONCEPTS =
  /\bask_router\b|\breport tool\b|\breport save\b|\bticket read\b|\bworker read\b|business waiting|same commit|\bclosedAt\b|durable cleanup|\baction:\s*['"]read['"]/;

function assertTopics(text: string, topics: Record<string, RegExp>) {
  const missing = Object.entries(topics)
    .filter(([, pattern]) => !pattern.test(text))
    .map(([name]) => name);
  assert.deepEqual(missing, []);
}

test("model-visible role guidance covers collaboration decisions, permissions and non-blocking replies", async (t) => {
  const fixture = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
  });
  t.after(() => fixture.close());
  const { project } = fixture;
  const routerAgent = await project.root.agent(BACKGROUND_CONTEXT);
  const routerRole = await renderSections(project, project.root, ["preamble", "router-role"]);

  const started = await startTicket(project, { title: "Guidance", prompt: "Worker part" });
  const workerConversation = await project.harness.conversation(
    workerConversationId(started.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(workerConversation);
  const workerAgent = await workerConversation.agent(BACKGROUND_CONTEXT);
  const workerRole = await renderSections(project, workerConversation, ["preamble", "worker-role"]);

  assertTopics(routerRole, ROUTER_TOPICS);
  assertTopics(workerRole, WORKER_TOPICS);
  assert.doesNotMatch(routerRole, STALE_PROMPT_CONCEPTS);
  assert.doesNotMatch(workerRole, STALE_PROMPT_CONCEPTS);

  const routerTools = routerAgent.tools.map((tool) => tool.name);
  for (const name of ["ticket", "worker", "read"]) assert.ok(routerTools.includes(name));
  for (const name of ["report", "ask_router", "message_router"])
    assert.equal(routerTools.includes(name), false);

  const workerTools = workerAgent.tools.map((tool) => tool.name);
  for (const name of ["message_router", "read", "history"]) assert.ok(workerTools.includes(name));
  for (const name of ["ticket", "worker", "report", "ask_router"])
    assert.equal(workerTools.includes(name), false);
});

test("shared role prompt assembly keeps section order, live project/shared text, and role visibility", async (t) => {
  const fixture = await openTestProject({
    config: {
      limits: { maxActiveWorkers: 0 },
      sharedInstructions: "  Shared rule from config.  ",
      routerInstructions: "Router-only custom rule.",
      workerInstructions: "Worker-only custom rule.",
    },
  });
  t.after(() => fixture.close());
  const { project, config } = fixture;

  const started = await startTicket(project, { title: "Sections", prompt: "Worker part" });
  const workerConversation = await project.harness.conversation(
    workerConversationId(started.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(workerConversation);

  const routerAgent = await project.root.agent(BACKGROUND_CONTEXT);
  const workerAgent = await workerConversation.agent(BACKGROUND_CONTEXT);
  const routerKeys = routerAgent.sections.map((entry) => entry.key);
  const workerKeys = workerAgent.sections.map((entry) => entry.key);
  const routerStart = routerKeys.indexOf("date");
  const workerStart = workerKeys.indexOf("date");
  assert.ok(routerStart >= 0);
  assert.ok(workerStart >= 0);
  assert.deepEqual(routerKeys.slice(routerStart, routerStart + 7), [
    "date",
    "project",
    "router-role",
    "references",
    "guides",
    "model-profiles",
    "shared-instructions",
  ]);
  assert.deepEqual(workerKeys.slice(workerStart, workerStart + 4), [
    "date",
    "project",
    "worker-role",
    "shared-instructions",
  ]);
  for (const routerOnly of ["references", "guides", "model-profiles"]) {
    assert.equal(workerKeys.includes(routerOnly), false);
  }

  const renderOne = async (conversation: Conversation, key: string) => {
    const agent = await conversation.agent(BACKGROUND_CONTEXT);
    const entry = agent.sections.find((section) => section.key === key);
    assert.ok(entry, `missing section ${key}`);
    return entry.render(
      { conversationId: conversation.id, agent, env: undefined, shown: {}, read: project.harness },
      BACKGROUND_CONTEXT,
    );
  };

  const routerProject = await renderOne(project.root, "project");
  assert.equal(routerProject, await renderOne(workerConversation, "project"));
  assert.match(routerProject ?? "", /^Project: .+\nWorkspaces:\n- /);
  assert.equal(await renderOne(project.root, "shared-instructions"), "Shared rule from config.");
  assert.equal(
    await renderOne(workerConversation, "shared-instructions"),
    "Shared rule from config.",
  );

  const routerRoleText = await renderSections(project, project.root, ["router-role"]);
  const workerRoleText = await renderSections(project, workerConversation, ["worker-role"]);
  assert.match(routerRoleText, /Additional instructions:\nRouter-only custom rule\./);
  assert.doesNotMatch(routerRoleText, /Worker-only custom rule/);
  assert.match(workerRoleText, /Additional instructions:\nWorker-only custom rule\./);
  assert.doesNotMatch(workerRoleText, /Router-only custom rule/);

  config.update((current) => ({ ...current, sharedInstructions: "   " }));
  await project.configApplied();
  assert.equal(await renderOne(project.root, "shared-instructions"), undefined);
  assert.equal(await renderOne(workerConversation, "shared-instructions"), undefined);
});
