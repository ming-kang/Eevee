import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  type Agent,
  AgentDoc,
  type Conversation,
  type ConversationId,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { openProject, type ProjectHandle, type ToolPolicy } from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";

const MODEL_ID = "faux-1";

async function renderAgentSections(project: ProjectHandle, conversation: Conversation) {
  const agent = await conversation.agent(BACKGROUND_CONTEXT);
  const sections: Record<string, string | undefined> = {};
  for (const key of ["tools", "rules", "skills", "codemode"]) {
    const entry = agent.sections.find((section) => section.key === key);
    sections[key] = await entry?.render(
      {
        conversationId: conversation.id,
        agent,
        env: undefined,
        shown: {},
        read: project.harness,
      },
      BACKGROUND_CONTEXT,
    );
  }
  return { agent, sections };
}

function toolNames(agent: Agent): string[] {
  return agent.tools.map((tool) => tool.name);
}

test("live tool policy reconfigures open Tickets, prompts, codemode modes, and newly started Tickets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-tool-policy-"));
  await mkdir(join(dir, ".agents", "skills", "demo"), { recursive: true });
  await writeFile(
    join(dir, ".agents", "skills", "demo", "SKILL.md"),
    "---\nname: demo\ndescription: Demo skill\n---\n",
  );

  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 40 }, () => () => fauxAssistantMessage("ack")));

  let policy: ToolPolicy = {};
  const config = createProjectConfigCell({
    workspaces: [dir],
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
  });
  let project: ProjectHandle | undefined;
  try {
    project = await openProject(new MemoryStorage(), {
      projectId: "test-project",
      config,
      models: () => models,
      codemode: { mode: "inline", models: false },
      contextDirs: { globalDir: join(dir, "no-global"), userHomeDir: null },
    });
    const p = project;

    const draft1 = await p.tickets.create({ title: "first", body: "first-worker" });
    const started1 = await p.tickets.start(draft1.ticket.id);
    assert.ok(started1.ticket.execution);
    const firstConversation = await p.harness.conversation(
      started1.ticket.execution.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(firstConversation);
    await firstConversation.waitForIdle(BACKGROUND_CONTEXT);

    const initial = await renderAgentSections(p, firstConversation);
    for (const name of ["read", "write", "edit", "bash", "codemode"]) {
      assert.ok(toolNames(initial.agent).includes(name), `initial Worker offers ${name}`);
    }
    for (const name of ["powershell", "ls", "find", "grep"]) {
      assert.equal(toolNames(initial.agent).includes(name), false, `default disables ${name}`);
      assert.equal(
        initial.agent.callable.some((tool) => tool.name === name),
        false,
        `default removes ${name} from callable tools`,
      );
    }
    assert.ok(initial.sections.tools?.includes("- bash:"));
    assert.equal(initial.sections.tools?.includes("- powershell:"), false);
    assert.ok(initial.sections.skills?.includes("Use read to load"));

    policy = {
      router: { ls: false },
      worker: { bash: false, powershell: true, grep: true },
    };
    config.update((current) => ({ ...current, toolPolicy: policy }));
    await p.configApplied();
    const toggled = await renderAgentSections(p, firstConversation);
    assert.equal(toolNames(toggled.agent).includes("bash"), false);
    assert.ok(toolNames(toggled.agent).includes("powershell"));
    assert.ok(toolNames(toggled.agent).includes("grep"));
    assert.equal(
      toggled.agent.callable.some((tool) => tool.name === "bash"),
      false,
    );
    assert.ok(toggled.sections.tools?.includes("- powershell:"));
    assert.ok(toggled.sections.tools?.includes("- grep:"));
    assert.equal(toggled.sections.tools?.includes("- bash:"), false);
    assert.ok(toggled.sections.rules?.includes("$null"));
    assert.equal(
      toggled.sections.rules?.includes("Use bash for builds, tests, and system commands."),
      false,
    );
    const router = await renderAgentSections(p, p.root);
    assert.equal(toolNames(router.agent).includes("ls"), false);
    assert.equal(router.sections.tools?.includes("- ls:"), false);

    policy = { ...policy, codemode: { mode: "off" } };
    config.update((current) => ({ ...current, toolPolicy: policy }));
    await p.configApplied();
    const off = await renderAgentSections(p, firstConversation);
    assert.equal(toolNames(off.agent).includes("codemode"), false);
    assert.equal(off.sections.codemode, undefined);
    assert.equal(
      off.agent.extensions.some((extension) => extension.name === "eevee.codemode"),
      false,
    );
    const toolSearch = off.agent.tools.find((tool) => tool.name === "tool_search");
    assert.ok(toolSearch);
    await firstConversation.configure({ modelTools: { add: [toolSearch] } }, BACKGROUND_CONTEXT);
    policy = { ...policy, router: { ls: false, find: false } };
    config.update((current) => ({ ...current, toolPolicy: policy }));
    await p.configApplied();
    assert.deepEqual(
      (await p.harness.snapshot(AgentDoc, firstConversation.id, BACKGROUND_CONTEXT))?.modelTools,
      { add: ["tool_search"] },
    );

    policy = { ...policy, codemode: { mode: "only", inlineBudget: 12_000 } };
    config.update((current) => ({ ...current, toolPolicy: policy }));
    await p.configApplied();
    const only = await renderAgentSections(p, firstConversation);
    assert.deepEqual(toolNames(only.agent), ["codemode"]);
    assert.ok(only.agent.callable.some((tool) => tool.name === "read"));
    assert.ok(only.agent.callable.some((tool) => tool.name === "grep"));
    assert.ok(only.sections.tools?.includes("- codemode:"));
    assert.equal(only.sections.tools?.includes("- read:"), false);
    assert.ok(only.sections.rules?.includes("Promise.allSettled"));
    assert.equal(only.sections.rules?.includes("Use read to inspect files"), false);
    assert.ok(only.sections.skills?.includes("Use codemode (tools.read) to load"));
    assert.ok(only.sections.codemode?.includes("### `read`"));
    assert.ok(only.sections.codemode?.includes("### `grep`"));

    policy = { ...policy, codemode: { mode: "only", inlineBudget: 0 } };
    config.update((current) => ({ ...current, toolPolicy: policy }));
    await p.configApplied();
    const zeroBudget = await renderAgentSections(p, firstConversation);
    assert.ok(zeroBudget.sections.codemode?.includes("Some tools are not listed"));
    assert.equal(zeroBudget.sections.codemode?.includes("### `read`"), false);

    policy = { ...policy, codemode: { mode: "on", inlineBudget: 12_000 } };
    config.update((current) => ({ ...current, toolPolicy: policy }));
    await p.configApplied();
    const on = await renderAgentSections(p, firstConversation);
    assert.ok(toolNames(on.agent).includes("read"));
    assert.ok(toolNames(on.agent).includes("codemode"));
    assert.equal(toolNames(on.agent).includes("bash"), false);
    assert.ok(on.sections.skills?.includes("Use read to load"));
    assert.equal(
      (await p.harness.snapshot(AgentDoc, firstConversation.id, BACKGROUND_CONTEXT))?.modelTools,
      undefined,
    );

    const draft2 = await p.tickets.create({ title: "second", body: "second-worker" });
    const started2 = await p.tickets.start(draft2.ticket.id);
    assert.ok(started2.ticket.execution);
    const secondConversation = await p.harness.conversation(
      started2.ticket.execution.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(secondConversation);
    const inherited = await renderAgentSections(p, secondConversation);
    assert.equal(toolNames(inherited.agent).includes("bash"), false);
    assert.ok(toolNames(inherited.agent).includes("powershell"));
    assert.ok(toolNames(inherited.agent).includes("grep"));
    assert.equal(toolNames(inherited.agent).includes("ls"), false);
    assert.ok(toolNames(inherited.agent).includes("codemode"));
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
