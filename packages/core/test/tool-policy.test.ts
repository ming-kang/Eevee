import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { Agent, Conversation, ConversationId } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { openProject, type ProjectHandle, type ToolPolicy } from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";
import { startTicket } from "./ticket-fixture.ts";

const MODEL_ID = "faux-1";

async function renderAgentSections(project: ProjectHandle, conversation: Conversation) {
  const agent = await conversation.agent(BACKGROUND_CONTEXT);
  const sections: Record<string, string | undefined> = {};
  for (const key of ["tools", "rules", "skills"]) {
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

test("live tool policy reconfigures existing Workers, prompts, and newly dispatched Workers", async () => {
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
      contextDirs: { globalDir: join(dir, "no-global"), userHomeDir: null },
    });
    const p = project;

    const started1 = await startTicket(p, { title: "first", prompt: "first-worker" });
    const firstConversation = await p.harness.conversation(
      started1.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(firstConversation);
    await firstConversation.waitForIdle(BACKGROUND_CONTEXT);

    const initial = await renderAgentSections(p, firstConversation);
    for (const name of ["read", "write", "edit", "bash"]) {
      assert.ok(toolNames(initial.agent).includes(name), `initial Worker offers ${name}`);
    }
    for (const name of ["powershell", "ls", "find", "grep"]) {
      assert.equal(toolNames(initial.agent).includes(name), false, `default disables ${name}`);
      assert.equal(
        initial.agent.callable.some((tool) => tool.name === name),
        name !== "powershell",
        `only codemode's structured search tools stay callable by default: ${name}`,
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

    const started2 = await startTicket(p, { title: "second", prompt: "second-worker" });
    const secondConversation = await p.harness.conversation(
      started2.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(secondConversation);
    const inherited = await renderAgentSections(p, secondConversation);
    assert.equal(toolNames(inherited.agent).includes("bash"), false);
    assert.ok(toolNames(inherited.agent).includes("powershell"));
    assert.ok(toolNames(inherited.agent).includes("grep"));
    assert.equal(toolNames(inherited.agent).includes("ls"), false);
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
