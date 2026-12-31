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
  roots,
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
      "codemode",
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
    assert.match(routerBaseline.sections?.references ?? "", /eevee:ws-1\//);
    assert.ok(routerBaseline.sections?.references?.includes("eevee:ws-1/src/main.ts#L18-L24"));
    const routerAgent = await project.root.agent(BACKGROUND_CONTEXT);
    const routerTool = (name: string) => routerAgent.tools.find((tool) => tool.name === name);
    assert.match(
      routerBaseline.sections?.["model-profiles"] ?? "",
      /`profile` on every `worker start`/,
    );
    assert.doesNotMatch(JSON.stringify(routerTool("ticket")?.parameters), /profile/i);
    const workerParameters = JSON.stringify(routerTool("worker")?.parameters);
    assert.match(workerParameters, /Required for start only/);
    assert.doesNotMatch(workerParameters, /Quick|Precise|unless the Ticket/);
    assert.doesNotMatch(workerParameters, /trace|turns|offset/);
    assert.match(
      routerTool("worker")?.description ?? "",
      /same Ticket in one turn normally report back together/,
    );
    assert.equal(routerTool("history"), undefined);
    assert.match(routerBaseline.sections?.codemode ?? "", /\bfind\b/);
    assert.doesNotMatch(
      routerBaseline.sections?.codemode ?? "",
      /\b(ask_user|end_turn|worker|ticket)\b/,
    );
    for (const name of [
      "ticket",
      "worker",
      "open",
      "read",
      "write",
      "edit",
      "bash",
      "tasks",
      "ask_user",
      "codemode",
    ]) {
      assert.ok(routerTool(name)?.description.length, `Router offers ${name}`);
    }
    for (const name of ["powershell", "ls", "find", "grep"]) {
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
    assert.ok(workerBaseline.sections?.codemode?.includes("open"));
    assert.doesNotMatch(workerTool("read")?.description ?? "", /eevee:/);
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
      { kind: "start", profile: "Balanced", title: "cachew follow-up" },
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

test("a project directive appears once, separate from the built-in role and repository context", async () => {
  const fixture = await openTestProject({
    prefix: "eevee-core-custom-role-",
    setup: async (dir) => {
      await mkdir(join(dir, "extra"), { recursive: true });
      await writeFile(join(dir, "AGENTS.md"), "Repository directive.");
    },
    config: (dir) => ({
      workspaces: roots(dir, join(dir, "extra")),
      sharedInstructions: "Project directive.",
    }),
  });
  const { faux, project } = fixture;
  try {
    faux.setResponses(fauxResponses(() => fauxAssistantMessage("ok"), 10));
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
    assert.ok(routerSys.sections?.references?.includes("eevee:ws-"));
    const workerSys = (await systemEntries(workerConv))[0]?.model?.[0] as SystemMessage;
    for (const { sections } of [routerSys, workerSys]) {
      const prompt = Object.values(sections ?? {}).join("\n");
      assert.match(sections?.["shared-instructions"] ?? "", /Project directive\./);
      assert.match(sections?.["agent-context"] ?? "", /Repository directive\./);
      assert.equal(prompt.match(/Project directive\./g)?.length, 1);
      assert.equal(prompt.match(/Repository directive\./g)?.length, 1);
    }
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
