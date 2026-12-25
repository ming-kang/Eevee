import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type SystemMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { defineExtension } from "@earendil-works/pi-durable";
import type { McpToolSource } from "../src/mcp-source.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  conversationEntries,
  fauxResponses,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  startTicket,
  systemEntries,
  waitFor,
} from "./project-fixture.ts";

test("Router and Worker enforce exact prompt-cache section ordering, concise preambles, and minimal volatile deltas", async () => {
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
  const fixture = await openTestProject({
    prefix: "eevee-core-prompt-cache-",
    setup: async (dir) => {
      await writeFile(join(dir, "AGENTS.md"), "Project context rules.");
      await mkdir(join(dir, ".agents", "skills", "demo"), { recursive: true });
      await writeFile(
        join(dir, ".agents", "skills", "demo", "SKILL.md"),
        "---\nname: demo\ndescription: Demo skill\n---\n",
      );
    },
    config: {
      title: "Prompt Cache Project",
      sharedInstructions: "Initial shared directive.",
      modelProfiles: {
        profiles: [
          {
            id: "Balanced",
            description: "Everyday",
            model: { provider: "faux", modelId: "faux-1" },
          },
        ],
      },
    },
    project: { mcp },
  });
  const { faux, project } = fixture;
  try {
    const draft = await routerCreateTicket(project, {
      content: "# cachew\n\nCheck cache\n",
    });
    const brain: FauxResponseFactory = (context) => {
      const last = lastNonSystem(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("router-turn-1")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("worker", {
                action: "start",
                profile: "Balanced",
                ticketId: draft.id,
                title: "cachew",
                prompt: "worker-turn-1",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("worker-turn-1")) return fauxAssistantMessage("worker-done-1");
        if (text.includes("worker-done-1")) return fauxAssistantMessage("router-saw-worker-1");
        if (text.includes("router-turn-2")) return fauxAssistantMessage("router-done-2");
        if (text.includes("worker-turn-2")) return fauxAssistantMessage("worker-done-2");
        if (text.includes("worker-done-2")) return fauxAssistantMessage("router-saw-worker-2");
      }
      if (last?.role === "toolResult" && last.toolName === "worker")
        return fauxAssistantMessage("started cachew");
      throw new Error(`unexpected context: ${JSON.stringify(context.messages)}`);
    };
    faux.setResponses(Array.from({ length: 20 }, () => brain));

    const p = project;
    await p.router.send("router-turn-1");
    await waitFor(async () => {
      const page = await p.root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
      return page.items.some((entry) => {
        const msg = entry.model?.[0];
        return msg?.role === "assistant" && messageText(msg).includes("router-saw-worker-1");
      });
    }, "worker handoff observed by router");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    const [worker] = (await project.tickets.get(draft.id)).workers;
    assert.ok(worker);
    const workerConv = await project.harness.conversation(
      workerConversationId(worker.id),
      BACKGROUND_CONTEXT,
    );
    assert.ok(workerConv);
    const workerOpen = (await conversationEntries(workerConv))
      .flatMap((entry) => entry.model ?? [])
      .find((message) => message.role === "user" && messageText(message).includes("<ticket "));
    assert.ok(workerOpen);
    assert.equal(
      messageText(workerOpen),
      '[Router]\n<ticket id="t-1" title="cachew">\n# cachew\n\nCheck cache\n</ticket>\n\n[Assignment]\nworker-turn-1',
    );

    const routerSysEntries1 = await systemEntries(project.root);
    const routerBaseline = routerSysEntries1[0]?.model?.[0] as SystemMessage;
    const routerKeys = Object.keys(routerBaseline.sections ?? {});
    assert.deepEqual(routerKeys, [
      "preamble",
      "rules",
      "model",
      "cwd",
      "agent-context",
      "skills",
      "date",
      "project",
      "router-role",
      "references",
      "guides",
      "model-profiles",
      "shared-instructions",
      "mcp_servers",
    ]);
    assert.match(
      routerBaseline.sections?.["shared-instructions"] ?? "",
      /Initial shared directive\./,
    );
    assert.match(routerBaseline.sections?.references ?? "", /eevee:file\//);
    assert.equal(routerBaseline.sections?.references?.includes("?workspace="), false);
    const routerAgent = await project.root.agent(BACKGROUND_CONTEXT);
    const routerTool = (name: string) => routerAgent.tools.find((tool) => tool.name === name);
    assert.ok(routerTool("ticket")?.description.includes("Manage Ticket Markdown documents"));
    assert.ok(routerTool("worker")?.description.includes("Manage Workers on a Ticket"));
    assert.match(routerBaseline.sections?.["model-profiles"] ?? "", /`profile`.*`worker start`/);
    assert.equal(routerTool("history"), undefined);
    assert.ok(routerTool("ask_user")?.description.includes("final decisions"));
    for (const name of ["read", "write", "edit", "bash", "tasks"]) {
      assert.ok(routerTool(name)?.description.length, `Router offers ${name}`);
    }
    for (const name of ["powershell", "codemode", "ls", "find", "grep"]) {
      assert.equal(routerTool(name), undefined, `Router hides ${name}`);
    }
    const routerRules = routerBaseline.sections?.rules ?? "";
    assert.ok(routerRules.includes("bash"));
    assert.equal(routerRules.includes("powershell"), false);
    assert.ok(routerTool("tasks")?.description.includes("Never poll tasks"));
    assert.equal(routerRules.includes("Never poll tasks"), false);

    const workerSysEntries1 = await systemEntries(workerConv);
    const workerBaseline = workerSysEntries1[0]?.model?.[0] as SystemMessage;
    const workerKeys = Object.keys(workerBaseline.sections ?? {});
    assert.deepEqual(workerKeys, [
      "preamble",
      "rules",
      "model",
      "cwd",
      "agent-context",
      "skills",
      "codemode",
      "date",
      "project",
      "worker-role",
      "shared-instructions",
      "mcp_servers",
    ]);
    const workerAgent = await workerConv.agent(BACKGROUND_CONTEXT);
    const workerTool = (name: string) => workerAgent.tools.find((tool) => tool.name === name);
    assert.ok(workerTool("history")?.description.includes("earlier transcript"));
    assert.ok(workerBaseline.sections?.codemode?.includes("Tools scripts can call:"));
    assert.ok(workerBaseline.sections?.codemode?.includes("find"));
    assert.ok(workerBaseline.sections?.codemode?.includes("grep"));
    assert.equal(workerBaseline.sections?.codemode?.includes("models."), false);
    assert.equal(
      workerBaseline.sections?.["shared-instructions"],
      routerBaseline.sections?.["shared-instructions"],
    );
    assert.ok(workerTool("tasks")?.description.includes("Never poll tasks"));
    assert.equal(workerBaseline.sections?.rules?.includes("Never poll tasks"), false);
    assert.ok(workerBaseline.sections?.model?.includes(faux.provider.id));
    assert.ok(workerBaseline.sections?.model?.includes("faux-1"));
    assert.match(workerBaseline.sections?.preamble ?? "", /Eevee Worker/);
    assert.equal(
      (workerBaseline.sections?.["agent-context"]?.match(/Project context rules\./g) ?? []).length,
      1,
    );

    const routerSysCountBefore = (await systemEntries(project.root)).length;
    fixture.config.update((current) => ({
      ...current,
      sharedInstructions: "Updated shared directive.",
    }));

    await project.router.send("router-turn-2");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    const routerSysAfter = await systemEntries(project.root);
    assert.equal(routerSysAfter.length, routerSysCountBefore + 1);
    const routerSharedDelta = routerSysAfter.at(-1)?.model?.[0] as SystemMessage;
    assert.deepEqual(routerSharedDelta.sections, {
      "shared-instructions":
        "<shared-instructions>\nUpdated shared directive.\n</shared-instructions>",
    });

    const second = await routerSendTicket(
      project,
      draft.id,
      { kind: "start", title: "cachew follow-up" },
      "worker-turn-2",
    );
    const secondWorkerConv = await project.harness.conversation(
      workerConversationId(second.workerId),
      BACKGROUND_CONTEXT,
    );
    assert.ok(secondWorkerConv);
    await waitFor(
      async () => (await systemEntries(secondWorkerConv)).length >= 1,
      "new Worker prompt",
    );
    const secondWorkerSys = (await systemEntries(secondWorkerConv))[0]?.model?.[0] as SystemMessage;
    assert.equal(
      secondWorkerSys.sections?.["shared-instructions"],
      routerSharedDelta.sections?.["shared-instructions"],
    );
  } finally {
    await fixture.close();
  }
});

test("custom routerInstructions and workerInstructions append to core role guidance without dropping it", async () => {
  const fixture = await openTestProject({
    prefix: "eevee-core-custom-role-",
    setup: async (dir) => {
      await mkdir(join(dir, "extra"), { recursive: true });
    },
    config: (dir) => ({
      workspaces: [dir, join(dir, "extra")],
      routerInstructions: "Custom Router directive.",
      workerInstructions: "Custom Worker directive.",
    }),
  });
  const { faux, project } = fixture;
  try {
    faux.setResponses(
      fauxResponses((context: TranscriptContext) => {
        const last = lastNonSystem(context);
        const text = last ? messageText(last) : "";
        if (text.includes("run-custom")) return fauxAssistantMessage("worker-ok");
        return fauxAssistantMessage("router-ok");
      }, 10),
    );
    const p = project;
    await p.router.send("hello");
    await p.root.waitForIdle(BACKGROUND_CONTEXT);

    const started = await startTicket(p, { title: "customw", prompt: "run-custom" });
    const workerConv = await project.harness.conversation(
      workerConversationId(started.workerId),
      BACKGROUND_CONTEXT,
    );
    assert.ok(workerConv);

    await waitFor(async () => (await systemEntries(workerConv)).length >= 1, "worker system entry");

    const routerSys = (await systemEntries(project.root))[0]?.model?.[0] as SystemMessage;
    assert.ok(routerSys.sections?.["router-role"]?.includes("Custom Router directive."));
    assert.ok(routerSys.sections?.["router-role"]?.includes("Silence is not consent."));
    assert.ok(routerSys.sections?.references?.includes("?workspace="));
    assert.equal(routerSys.sections?.instructions, undefined);

    const workerSys = (await systemEntries(workerConv))[0]?.model?.[0] as SystemMessage;
    assert.ok(workerSys.sections?.["worker-role"]?.includes("Custom Worker directive."));
    assert.ok(
      workerSys.sections?.["worker-role"]?.includes("Report issues outside your assignment"),
    );
    assert.doesNotMatch(
      Object.values(workerSys.sections ?? {}).join("\n"),
      /Custom Router directive/,
    );
  } finally {
    await fixture.close();
  }
});

test("switching models updates only the model identity on the next request", async () => {
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
  const f = await openTestProject({
    faux,
    responses: fauxResponses(() => fauxAssistantMessage("ok")),
  });
  try {
    const { project, config } = f;
    await project.router.send("before");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    config.update((current) => ({
      ...current,
      modelSlots: {
        ...current.modelSlots,
        router: { provider: faux.provider.id, modelId: "faux-2" },
      },
    }));
    await project.configApplied();
    await project.router.send("after");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    const entries = await systemEntries(project.root);
    const delta = entries.at(-1)?.model?.[0];
    assert.ok(delta?.role === "system");
    assert.deepEqual(Object.keys(delta.sections ?? {}), ["model"]);
    assert.match(delta.sections?.model ?? "", /faux-2/);
    assert.doesNotMatch(delta.sections?.model ?? "", /faux-1/);
  } finally {
    await f.close();
  }
});
