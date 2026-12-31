import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { ProjectHandle } from "../src/index.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { openTestProject, startTicket } from "./project-fixture.ts";

async function prompt(project: ProjectHandle, conversation: Conversation) {
  const agent = await conversation.agent(BACKGROUND_CONTEXT);
  const input = {
    conversationId: conversation.id,
    agent,
    env: undefined,
    shown: {},
    read: project.harness,
  };
  const sections = new Map<string, string | undefined>();
  for (const entry of agent.sections) {
    sections.set(entry.key, await entry.render(input, BACKGROUND_CONTEXT));
  }
  const tools = new Map(agent.tools.map((tool) => [tool.name, tool.description]));
  return { sections, tools };
}

test("roles keep the user's authority and the boundary between the two conversations", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { project } = f;
  const started = await startTicket(project, { title: "Guidance", prompt: "Worker part" });
  const conversation = await project.harness.conversation(
    workerConversationId(started.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(conversation);
  const router = await prompt(project, project.root);
  const worker = await prompt(project, conversation);
  assert.equal(
    router.sections.get("preamble"),
    "You are Eevee. Think with the user and help them get things done.",
  );
  assert.match(worker.sections.get("preamble") ?? "", /Eevee Worker/);

  const role = router.sections.get("router-role") ?? "";
  assert.match(role, /perspective of your own.*share the moment/);
  assert.match(role, /user's language.*room it needs.*naturally ends/);
  assert.match(role, /bring a recommendation/);
  assert.match(role, /<annotations>.*excerpt.*quoted text.*feedback.*user's comment/);
  assert.match(role, /user-stopped work.*asked to resume/);
  assert.match(role, /Deep discussions belong here/);
  assert.match(role, /sole author/);
  assert.match(role, /self-contained.*reasons.*evidence/);
  assert.match(role, /Delegate substantial execution.*profile/);
  assert.match(role, /existing open Ticket or open one first/);
  assert.match(role, /share the project files, not this chat/);
  assert.match(role, /Ticket and their assignment/);
  assert.match(role, /tell the affected Workers directly/);
  assert.match(role, /End quietly.*waiting.*no reply/);
  assert.match(role, /answer or the work itself/);
  assert.match(role, /eevee: links/);
  assert.doesNotMatch(
    role,
    /Use read|re-read|Queued guidance|proof of reading|action:\s*"edit"|eevee:w-N|## Reports/,
  );

  const workerRole = worker.sections.get("worker-role") ?? "";
  assert.match(workerRole, /ownership/);
  assert.match(workerRole, /verify the result/);
  assert.match(workerRole, /authorization/);
  assert.match(workerRole, /earlier context matters.*use history/);
  assert.match(workerRole, /final answer goes back to the Router/);
  assert.match(workerRole, /link to the work and evidence.*remains unverified/);
  assert.match(workerRole, /Background tasks you start/);
  assert.doesNotMatch(workerRole, /not sandboxes|## Reports/);

  assert.equal(worker.sections.has("router-role"), false);
  assert.equal(router.sections.has("worker-role"), false);
  assert.equal(router.tools.has("message_router"), false);
  for (const name of ["ticket", "worker", "ask_user", "withdraw_question"]) {
    assert.equal(worker.tools.has(name), false);
  }
  assert.equal(worker.tools.has("end_turn"), true);
  assert.match(router.tools.get("open") ?? "", /latest reply/);
  assert.equal(worker.tools.get("open"), router.tools.get("open"));
  assert.match(worker.tools.get("open") ?? "", /eevee:w-2\/m-4/);
});

test("a project without workspaces or a shell only advertises applicable file examples", async (t) => {
  const f = await openTestProject({
    config: { workspaces: [], toolPolicy: { router: { bash: false, powershell: false } } },
  });
  t.after(() => f.close());
  const { sections } = await prompt(f.project, f.project.root);
  const files = sections.get("references") ?? "";
  assert.match(files, /eevee:work\//);
  assert.doesNotMatch(files, /\?diff|workspace key/);
  assert.doesNotMatch(sections.get("project") ?? "", /shell command/);
});

test("role guidance includes collaboration and messaging rules only when their tools are available", async (t) => {
  const directOnly = await openTestProject({
    config: {
      toolPolicy: {
        router: { worker: false, ticket: false, read: false, open: false, end_turn: false },
      },
    },
  });
  t.after(() => directOnly.close());
  const directRouter = await prompt(directOnly.project, directOnly.project.root);
  const directRole = directRouter.sections.get("router-role") ?? "";
  assert.equal(directRouter.tools.has("worker"), false);
  assert.equal(directRouter.tools.has("open"), false);
  const disabled = await directOnly.project.root.agent(BACKGROUND_CONTEXT);
  assert.ok(!disabled.callable.some((tool) => tool.name === "open"));
  assert.equal(directRouter.tools.has("ticket"), false);
  assert.equal(directRouter.tools.has("end_turn"), false);
  assert.match(directRole, /History, quotes and notices are context/);
  assert.match(directRole, /eevee: links/);
  assert.doesNotMatch(directRole, /Worker|delegate|sole author|end quietly|use history/i);

  const quietWorker = await openTestProject({
    config: {
      toolPolicy: {
        worker: {
          message_router: false,
          history: false,
          read: false,
          open: false,
          bash: false,
          powershell: false,
        },
      },
    },
  });
  t.after(() => quietWorker.close());
  const started = await startTicket(quietWorker.project, {
    title: "Quiet Worker",
    prompt: "Own task",
  });
  const conversation = await quietWorker.project.harness.conversation(
    workerConversationId(started.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(conversation);
  const workerPrompt = await prompt(quietWorker.project, conversation);
  assert.equal(workerPrompt.tools.has("message_router"), false);
  assert.equal(workerPrompt.tools.has("history"), false);
  assert.equal(workerPrompt.tools.has("read"), false);
  assert.equal(workerPrompt.tools.has("open"), false);
  assert.ok(
    !(await conversation.agent(BACKGROUND_CONTEXT)).callable.some(
      (tool) => tool.name === "read" || tool.name === "open",
    ),
  );
  const workerRole = workerPrompt.sections.get("worker-role") ?? "";
  assert.match(workerRole, /final answer goes back to the Router/);
  assert.doesNotMatch(workerRole, /send a message|use read|use history|background tasks/i);
});

test("without the ticket tool the Router can still delegate on an existing open Ticket", async (t) => {
  const f = await openTestProject({ config: { toolPolicy: { router: { ticket: false } } } });
  t.after(() => f.close());
  const { sections } = await prompt(f.project, f.project.root);
  const role = sections.get("router-role") ?? "";
  assert.match(role, /Delegate substantial execution.*existing open Ticket/);
  assert.doesNotMatch(role, /open one first|sole author/);
});

test("disabled tools leave no invocation hints while file links still work", async (t) => {
  const f = await openTestProject({
    config: {
      toolPolicy: { router: { read: false, open: false, worker: false, codemode: false } },
    },
  });
  t.after(() => f.close());
  const { sections, tools } = await prompt(f.project, f.project.root);
  assert.equal(tools.has("read"), false);
  assert.equal(tools.has("worker"), false);
  assert.equal(sections.get("model-profiles"), undefined);
  assert.equal(sections.get("codemode"), undefined);
  assert.equal(sections.get("guides"), undefined);
  assert.match(sections.get("references") ?? "", /eevee:ws-1\//);
  const visible = [...sections.values(), ...tools.values()].join("\n");
  assert.doesNotMatch(
    visible,
    /\bread\(\{|\bread tool\b|\bworker start\b|\bdelegate\b|eevee:guide\//i,
  );
});

test("turning off questions keeps GenUI available without advertising ask_user", async (t) => {
  const f = await openTestProject({ config: { toolPolicy: { router: { ask_user: false } } } });
  t.after(() => f.close());
  const { sections, tools } = await prompt(f.project, f.project.root);
  assert.equal(tools.has("ask_user"), false);
  const guide = sections.get("guides") ?? "";
  assert.match(guide, /eevee:guide\/genui/);
  assert.doesNotMatch(guide, /ask_user/);
});

test("both roles share one live project instruction without changing built-in guidance", async (t) => {
  const fixture = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 }, sharedInstructions: "  Shared rule from config.  " },
  });
  t.after(() => fixture.close());
  const { project, config } = fixture;
  const started = await startTicket(project, { title: "Sections", prompt: "Worker part" });
  const worker = await project.harness.conversation(
    workerConversationId(started.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(worker);
  const conversations = [project.root, worker];
  const before = await Promise.all(conversations.map((conv) => prompt(project, conv)));
  for (const { sections } of before) {
    assert.equal(sections.get("shared-instructions"), "Shared rule from config.");
    assert.match(sections.get("project") ?? "", /^Project: .+\nProject files: .+\nWorkspaces:\n- /);
    for (const { key, path } of config.current().workspaces) {
      assert.ok(sections.get("project")?.includes(`- eevee:${key}/: ${path}`));
    }
  }
  for (const sharedInstructions of ["Updated rule.", "  "]) {
    config.update((current) => ({ ...current, sharedInstructions }));
    await project.configApplied();
    for (const [i, conv] of conversations.entries()) {
      const { sections } = await prompt(project, conv);
      assert.equal(sections.get("shared-instructions"), sharedInstructions.trim() || undefined);
      for (const name of ["preamble", "router-role", "worker-role", "project"]) {
        assert.equal(sections.get(name), before[i]?.sections.get(name));
      }
    }
  }
});
