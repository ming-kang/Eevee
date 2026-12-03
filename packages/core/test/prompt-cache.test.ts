import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  contentText,
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
  type SystemMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  type Conversation,
  type ConversationId,
  defineExtension,
  type EntryRecord,
  SystemEntry,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  type McpToolSource,
  openProject,
  type ProjectHandle,
  ROUTER_PREAMBLE,
  WORKER_PREAMBLE,
} from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";

const MODEL_ID = "faux-1";

function lastMessage(context: TranscriptContext): Message | undefined {
  return context.messages.findLast((message) => message.role !== "system");
}

function messageText(message: Message): string {
  if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
    return contentText(message.content);
  }
  return "";
}

async function systemEntries(conversation: Conversation): Promise<EntryRecord[]> {
  const page = await conversation.entries(
    { order: "ascending" },
    200,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return page.items.filter((entry) => SystemEntry.is(entry));
}

async function waitFor(
  check: () => Promise<boolean> | boolean,
  description: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("Router and Worker enforce exact prompt-cache section ordering, concise preambles, and minimal volatile deltas", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-prompt-cache-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = new MemoryStorage();

  await writeFile(join(dir, "AGENTS.md"), "Project context rules.");
  await mkdir(join(dir, ".agents", "skills", "demo"), { recursive: true });
  await writeFile(
    join(dir, ".agents", "skills", "demo", "SKILL.md"),
    "---\nname: demo\ndescription: Demo skill\n---\n",
  );

  const mcpExtension = defineExtension({
    name: "eevee.mcp",
    sections: [{ key: "mcp_servers", render: () => "- mcp__docs (deferred; idle): Demo MCP docs" }],
  });
  const mcp: McpToolSource = {
    bindRegistry: (registry) => {
      registry.install(mcpExtension);
      return () => registry.uninstall({ name: mcpExtension.name });
    },
    extensionNamesFor: () => [mcpExtension.name],
    subscribe: () => () => {},
  };

  let createdTicketId = "";

  let project: ProjectHandle | undefined;
  try {
    const config = createProjectConfigCell({
      workspaces: [dir],
      title: "Prompt Cache Project",
      modelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
      memory: "Initial memory fact.",
      modelProfiles: { profiles: [], notes: "fast: faux-1" },
    });
    project = await openProject(storage, {
      projectId: "test-project",
      config,
      models: () => models,
      mcp,
      codemode: { mode: "inline", models: false },
      contextDirs: { globalDir: join(dir, "no-global"), userHomeDir: null },
    });

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("router-turn-1")) {
          return fauxAssistantMessage(
            [fauxToolCall("ticket", { action: "create", title: "cachew", body: "worker-turn-1" })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("worker-turn-1")) return fauxAssistantMessage("worker-done-1");
        if (text.includes("worker-done-1")) return fauxAssistantMessage("router-saw-worker-1");
        if (text.includes("router-turn-2")) return fauxAssistantMessage("router-done-2");
        if (text.includes("worker-turn-2")) return fauxAssistantMessage("worker-done-2");
        if (text.includes("worker-done-2")) return fauxAssistantMessage("router-saw-worker-2");
      }
      if (last?.role === "toolResult" && last.toolName === "ticket") {
        const text = messageText(last);
        if (text.includes("Created draft ticket")) {
          createdTicketId = /ticket-[a-z0-9]{6}/.exec(text)?.[0] ?? "";
          return fauxAssistantMessage(
            [fauxToolCall("ticket", { action: "start", ticketId: createdTicketId })],
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage("started cachew");
      }
      throw new Error(`unexpected context: ${JSON.stringify(context.messages)}`);
    };
    faux.setResponses(Array.from({ length: 20 }, () => brain));

    const p = project;
    await p.router.send("router-turn-1");
    await waitFor(async () => {
      const page = await p.root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
      return page.items.some((entry) => {
        const msg = entry.model?.[0];
        return (
          msg?.role === "assistant" && contentText(msg.content).includes("router-saw-worker-1")
        );
      });
    }, "worker handoff observed by router");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    const view = await project.tickets.get(createdTicketId);
    assert.ok(view.ticket.execution);
    const workerConv = await project.harness.conversation(
      view.ticket.execution.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(workerConv);

    const routerSysEntries1 = await systemEntries(project.root);
    const routerBaseline = routerSysEntries1[0]?.model?.[0] as SystemMessage;
    const routerKeys = Object.keys(routerBaseline.sections ?? {});
    assert.deepEqual(routerKeys, [
      "preamble",
      "tools",
      "rules",
      "cwd",
      "agent-context",
      "skills",
      "codemode",
      "memory",
      "project",
      "router-role",
      "model-profiles",
      "project-memory",
      "project-overview",
      "mcp_servers",
    ]);
    assert.equal(routerBaseline.sections?.preamble, ROUTER_PREAMBLE);
    assert.equal(routerBaseline.sections?.instructions, undefined);
    assert.equal(routerBaseline.sections?.tools?.includes("- worker:"), false);
    assert.ok(routerBaseline.sections?.tools?.includes("- ticket:"));
    assert.ok(routerBaseline.sections?.tools?.includes("- ask_user:"));
    assert.ok(routerBaseline.sections?.rules?.includes("self-contained briefing"));
    assert.ok(routerBaseline.sections?.rules?.includes("final decisions"));

    const overviewOnlyDelta = routerSysEntries1.at(-1)?.model?.[0] as SystemMessage | undefined;
    assert.ok(routerSysEntries1.length >= 2);
    assert.deepEqual(Object.keys(overviewOnlyDelta?.sections ?? {}), ["project-overview"]);
    assert.equal(
      Object.values(overviewOnlyDelta?.sections ?? {}).some((value) => value === null),
      false,
    );

    const workerSysEntries1 = await systemEntries(workerConv);
    const workerBaseline = workerSysEntries1[0]?.model?.[0] as SystemMessage;
    const workerKeys = Object.keys(workerBaseline.sections ?? {});
    assert.deepEqual(workerKeys, [
      "preamble",
      "tools",
      "rules",
      "cwd",
      "agent-context",
      "skills",
      "codemode",
      "worker-role",
      "project-memory",
      "mcp_servers",
    ]);
    assert.equal(workerKeys.at(-1), "mcp_servers");
    assert.equal(workerBaseline.sections?.preamble, WORKER_PREAMBLE);
    assert.equal(workerBaseline.sections?.instructions, undefined);
    assert.equal(workerBaseline.sections?.["worker-role"]?.includes("You are"), false);
    assert.ok(workerBaseline.sections?.["worker-role"]?.includes("Ticket"));
    assert.ok(workerBaseline.sections?.rules?.includes("Never poll tasks"));

    const routerSysCountBefore = (await systemEntries(project.root)).length;
    const workerSysCountBefore = (await systemEntries(workerConv)).length;
    config.update((current) => ({ ...current, memory: "Updated memory fact." }));

    await project.router.send("router-turn-2");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    const routerSysAfter = await systemEntries(project.root);
    assert.equal(routerSysAfter.length, routerSysCountBefore + 1);
    const routerMemDelta = routerSysAfter.at(-1)?.model?.[0] as SystemMessage;
    assert.deepEqual(Object.keys(routerMemDelta.sections ?? {}), ["project-memory"]);

    await project.tickets.send(createdTicketId, { content: "worker-turn-2" });
    await workerConv.waitForIdle(BACKGROUND_CONTEXT);
    const workerSysAfter = await systemEntries(workerConv);
    assert.equal(workerSysAfter.length, workerSysCountBefore + 1);
    const workerMemDelta = workerSysAfter.at(-1)?.model?.[0] as SystemMessage;
    assert.deepEqual(Object.keys(workerMemDelta.sections ?? {}), ["project-memory"]);
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("custom routerInstructions and workerInstructions render inside router-role and worker-role keeping volatile tails last", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-custom-role-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = new MemoryStorage();

  let project: ProjectHandle | undefined;
  try {
    project = await openProject(storage, {
      projectId: "test-project",
      config: createProjectConfigCell({
        workspaces: [dir],
        modelSlots: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
        routerInstructions: "Custom Router directive.",
        workerInstructions: "Custom Worker directive.",
      }),
      models: () => models,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global"), userHomeDir: null },
    });

    faux.setResponses(
      Array.from({ length: 10 }, () => (context: TranscriptContext) => {
        const last = lastMessage(context);
        const text = last ? messageText(last) : "";
        if (text.includes("run-custom")) return fauxAssistantMessage("worker-ok");
        return fauxAssistantMessage("router-ok");
      }),
    );

    const p = project;
    await p.router.send("hello");
    await p.root.waitForIdle(BACKGROUND_CONTEXT);

    const draft = await p.tickets.create({ title: "customw", body: "run-custom" });
    const started = await p.tickets.start(draft.ticket.id);
    assert.ok(started.ticket.execution);
    const workerConv = await project.harness.conversation(
      started.ticket.execution.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(workerConv);

    await waitFor(async () => (await systemEntries(workerConv)).length >= 1, "worker system entry");

    const routerSys = (await systemEntries(project.root))[0]?.model?.[0] as SystemMessage;
    assert.ok(routerSys.sections?.["router-role"]?.includes("Custom Router directive."));
    assert.equal(routerSys.sections?.instructions, undefined);
    assert.equal(Object.keys(routerSys.sections ?? {}).at(-1), "project-overview");

    const workerSys = (await systemEntries(workerConv))[0]?.model?.[0] as SystemMessage;
    assert.ok(workerSys.sections?.["worker-role"]?.includes("Custom Worker directive."));
    assert.equal(workerSys.sections?.instructions, undefined);
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
