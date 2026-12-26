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
  "Ticket is Markdown plus open/closed":
    /A Ticket is a Markdown document \(content\) plus open\/closed state/g,
  "ticket open content or ticketId": /open with content \(or ticketId to reopen a closed Ticket\)/g,
  "ticket edit unique oldText": /edit with oldText\/newText \(exact unique match/g,
  "ticket close precondition": /requires every Worker on the Ticket to be closed first/g,
  "todos and reports optional when helpful": /## Todos or ## Reports only when they help/g,
  "Workers do not edit Ticket": /Workers do not edit the Ticket/g,
  "worker start on open Ticket":
    /start \{ ticketId, title, prompt, profile\? \} on an open Ticket/g,
  "worker send resumes same conversation": /it resumes the same conversation/g,
  "worker close permanent": /close \{ workerId \} to permanently close a Worker/g,
  "Workers stay open after reply or failure": /Workers never auto-close on reply or failure/g,
  "no report tool": /There is no report tool\./g,
  "Reports example shows annotated message link":
    /- \[API wiring result\]\(eevee:w-3\/m-18\): tests pass locally/g,
  "user-closed Tickets and work stay closed":
    /Never reopen a closed Ticket or restart\/replace work the user closed unless the user asks/g,
  "user authorization": /current request and authorization/g,
  "silence is not consent": /Silence is not consent/g,
  "same open Worker follow-ups": /follow up with the same open Worker/g,
  "self-contained Worker replies": /replies that stand on their own/g,
  "shared workspace files": /Workspace files are shared with Workers/g,
  "combined result verified": /verify the combined result/g,
  "the user comes first": /latest message takes priority over internal notices/g,
};

const WORKER_RULES: Record<string, RegExp> = {
  "assignment is part of Ticket": /your part of the Ticket/g,
  "Ticket brief and link reads": /re-read current Ticket content anytime with read\("eevee:t-N"\)/g,
  "self history tool": /Use history to search or read your own earlier conversation records/g,
  "direction from Router":
    /Use ask_router when you need direction or clarification from the Router/g,
  "no outcome or report tool": /do not set an outcome or call a report tool/g,
  "Worker stays open after replying":
    /Your Worker stays open after replying so the Router can follow up/g,
  "standalone reply for Markdown Reports": /standalone for inclusion in the Ticket's ## Reports/g,
  "uncertainty stated": /note limits or remaining uncertainty/g,
  "Ticket edits reviewed": /brings an updated <ticket> block, review it/g,
  "shared workspace files": /Workspace files are shared with the Router and other Workers/g,
  "unrelated work is preserved": /preserve unrelated work/g,
  "out-of-scope issues are reported": /instead of fixing them/g,
};

function assertEachRuleOnce(text: string, rules: Record<string, RegExp>) {
  const counts = Object.fromEntries(
    Object.entries(rules).map(([rule, pattern]) => [rule, text.match(pattern)?.length ?? 0]),
  );
  assert.deepEqual(counts, Object.fromEntries(Object.keys(rules).map((rule) => [rule, 1])));
}

test("Router and Worker role guidance describes Markdown Tickets and open Worker lifecycle without report tools", async (t) => {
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
      /report save|report save|ticket accept|ticket outcome|ticket progress|INDEPENDENT_CHECK|save useful replies as reports|specVersion|status: blocked/,
    );
  }
  assert.match(routerRole, /start \{ ticketId, title, prompt, profile\? \}/);
  assert.doesNotMatch(workerRole, /report save|ticket tool|save a report/);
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
