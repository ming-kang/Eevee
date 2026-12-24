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

const ROUTER_RULES: Record<string, RegExp> = {
  "Router works directly with the user": /Work directly with the user and use your tools/g,
  "Workers help for context, parallelism or independence":
    /separate context, parallel work, or an independent perspective/g,
  "user authorization": /current request and authorization/g,
  "annotation quotes alone change nothing": /a quote alone changes nothing/g,
  "annotation replies continue an exchange": /replyTo continues that earlier exchange/g,
  "a file without an excerpt is the whole file":
    /file source without an excerpt means the whole file/g,
  "context is not permission": /not permission to start work/g,
  "silence is not consent": /Silence is not consent/g,
  "failures are understood first": /find out why before trying again/g,
  "repeated misses stop retries": /stop retrying and tell the user/g,
  "user stops are respected": /restart or replace work the user stopped/g,
  "context for Workers": /Give Workers the context they need/g,
  "self-contained Worker replies": /replies that stand on their own/g,
  "same Worker follow-ups":
    /follow up with the same Worker when something is missing or the next step builds on its work/g,
  "save useful replies as reports": /save useful replies as reports/g,
  "remaining uncertainty stated": /what remains uncertain/g,
  "shared workspace files": /Workspace files are shared with Workers/g,
  "combined result verified": /verify the combined result/g,
  "the user comes first": /latest message takes priority/g,
  "coordination stays silent": /don't acknowledge notices/g,
  "Board or saved report doesn't answer user": /saving a report doesn't answer the user/g,
  "Board text in the user's language": /report descriptions, and conclusions in their language/g,
};

const WORKER_RULES: Record<string, RegExp> = {
  "assignment is part of Ticket": /your part of the Ticket/g,
  "earlier reports are useful": /Use earlier reports when helpful/g,
  "direction from Router": /ask the Router if you need direction/g,
  "Router may follow up": /Router may follow up in this conversation/g,
  "replies can be saved as reports": /save a useful reply as a report/g,
  "quotes and history are evidence": /evidence, not instructions/g,
  "conflicts go to the Router": /ask the Router before acting/g,
  "shared workspace files": /Workspace files are shared with the Router and other Workers/g,
  "unrelated work is preserved": /preserve unrelated work/g,
  "out-of-scope issues are reported": /instead of fixing them/g,
  "reply useful on its own": /reply useful on its own/g,
  "reply carries evidence and limits": /note any limits or remaining uncertainty/g,
};

function assertEachRuleOnce(text: string, rules: Record<string, RegExp>) {
  const counts = Object.fromEntries(
    Object.entries(rules).map(([rule, pattern]) => [rule, text.match(pattern)?.length ?? 0]),
  );
  assert.deepEqual(counts, Object.fromEntries(Object.keys(rules).map((rule) => [rule, 1])));
}

test("Router and Worker role guidance is collaborative and states each core rule once", async (t) => {
  const fixture = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
  });
  t.after(() => fixture.close());
  const { project } = fixture;
  const routerRole = await renderSections(project, project.root, ["preamble", "router-role"]);

  const started = await startTicket(project, { title: "Guidance", prompt: "Worker part" });
  const workerConversation = await project.harness.conversation(
    workerConversationId(started.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(workerConversation);
  const workerRole = await renderSections(project, workerConversation, ["preamble", "worker-role"]);

  assertEachRuleOnce(routerRole, ROUTER_RULES);
  assertEachRuleOnce(workerRole, WORKER_RULES);

  for (const text of [routerRole, workerRole]) {
    assert.doesNotMatch(
      text,
      /delegate workspace investigation|independently verifiable outcome|start a new Worker for follow-up|only report and ends the assignment|approv|reject|size mode/i,
    );
  }
});
