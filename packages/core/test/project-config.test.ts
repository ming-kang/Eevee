import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { type Agent, AgentDoc, type Conversation } from "@earendil-works/pi-durable";
import type { WorkerId } from "@eevee/protocol";
import type { ProjectHandle } from "../src/index.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  lastNonSystem,
  messageText,
  openTestProject,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

test("project config changes reconfigure the Router and dispatch Workers immediately", async () => {
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
  const fixture = await openTestProject({
    faux,
    prefix: "eevee-core-project-config-",
    responses: fauxResponses(() => fauxAssistantMessage("ack"), 10),
  });
  const { config, project } = fixture;
  try {
    const routerModel = async () =>
      (await project.harness.snapshot(AgentDoc, project.root.id, BACKGROUND_CONTEXT))?.model;
    const started = await startTicket(project, { title: "Queued", prompt: "queued-work" });
    assert.ok(["queued", "running"].includes(started.workers[0]?.activity ?? ""));
    assert.deepEqual(await routerModel(), { provider: faux.provider.id, modelId: "faux-1" });
    config.update((current) => ({
      ...current,
      modelSlots: {
        ...current.modelSlots,
        router: { provider: faux.provider.id, modelId: "faux-2" },
      },
    }));
    await project.configApplied();
    assert.deepEqual(await routerModel(), { provider: faux.provider.id, modelId: "faux-2" });
    await waitFor(
      async () => (await workerOf(project, started.id, started.workerId)).activity === "idle",
      "Ticket reached idle without a start action",
    );
  } finally {
    await fixture.close();
  }
});

test("changing workspaces refreshes instructions without moving the Router or new Workers", async () => {
  const fixture = await openTestProject({
    config: { workspaces: [] },
    setup: (_, workDir) => writeFile(join(workDir, "AGENTS.md"), "project-files-not-instructions"),
  });
  const dir2 = await mkdtemp(join(tmpdir(), "eevee-core-workspace-"));
  try {
    await writeFile(join(dir2, "AGENTS.md"), "dir2-workspace-instructions-marker");
    let firstSystem = "";
    let secondSystem = "";
    const brain: FauxResponseFactory = (context: TranscriptContext) => {
      const last = lastNonSystem(context);
      const serialized = JSON.stringify(context.messages);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("second-prompt")) {
          secondSystem = serialized;
          return fauxAssistantMessage("second answer");
        }
        if (text.includes("first-prompt")) {
          firstSystem = serialized;
          return fauxAssistantMessage("first answer");
        }
        if (text.includes("mover-task")) return fauxAssistantMessage("mover final report");
        if (text.includes("mover final report"))
          return fauxAssistantMessage("router saw mover handoff");
      }
      throw new Error(`unexpected model context: ${serialized}`);
    };
    fixture.faux.setResponses(fauxResponses(brain));
    await fixture.project.router.send("first-prompt");
    await fixture.project.root.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(firstSystem.includes("Project files:"));
    assert.ok(!firstSystem.includes("project-files-not-instructions"));
    assert.equal(firstSystem.includes("dir2-workspace-instructions-marker"), false);
    fixture.config.update((current) => ({
      ...current,
      workspaces: [{ key: "ws-1", path: dir2, binding: 2 }],
    }));
    await fixture.project.configApplied();
    const agent = await fixture.project.root.agent(BACKGROUND_CONTEXT);
    assert.equal(agent.cwd, fixture.config.current().workDir);
    await fixture.project.router.send("second-prompt");
    await fixture.project.root.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(secondSystem.includes("dir2-workspace-instructions-marker"));
    const started = await startTicket(fixture.project, { title: "mover", prompt: "mover-task" });
    assert.equal(started.worker.cwd, fixture.config.current().workDir);
    await waitFor(
      async () =>
        (await workerOf(fixture.project, started.id, started.workerId)).activity === "idle",
      "Worker reply",
    );
  } finally {
    await fixture.close();
    await rm(dir2, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function renderAgentSections(project: ProjectHandle, conversation: Conversation) {
  const agent = await conversation.agent(BACKGROUND_CONTEXT);
  const sections: Record<string, string | undefined> = {};
  for (const key of ["tools", "rules", "skills", "codemode"]) {
    const entry = agent.sections.find((section) => section.key === key);
    sections[key] = await entry?.render(
      { conversationId: conversation.id, agent, env: undefined, shown: {}, read: project.harness },
      BACKGROUND_CONTEXT,
    );
  }
  return { agent, sections };
}

const toolNames = (agent: Agent): string[] => agent.tools.map((tool) => tool.name);

test("live tool policy reconfigures queued Workers, prompts, and newly dispatched Workers", async () => {
  const fixture = await openTestProject({
    prefix: "eevee-core-tool-policy-",
    config: { limits: { maxActiveWorkers: 0 } },
    setup: async (dir) => {
      await mkdir(join(dir, ".agents", "skills", "demo"), { recursive: true });
      await writeFile(
        join(dir, ".agents", "skills", "demo", "SKILL.md"),
        "---\nname: demo\ndescription: Demo skill\n---\n",
      );
    },
    responses: fauxResponses(() => fauxAssistantMessage("ack"), 40),
  });
  const { config, project } = fixture;
  try {
    const started1 = await startTicket(project, { title: "first", prompt: "first-worker" });
    const firstConversation = await project.harness.conversation(
      workerConversationId(started1.workerId),
      BACKGROUND_CONTEXT,
    );
    assert.ok(firstConversation);
    await firstConversation.waitForIdle(BACKGROUND_CONTEXT);
    const initial = await renderAgentSections(project, firstConversation);
    for (const name of [
      "read",
      "write",
      "edit",
      "bash",
      "tasks",
      "message_router",
      "end_turn",
      "history",
      "codemode",
    ]) {
      assert.ok(toolNames(initial.agent).includes(name), `initial Worker offers ${name}`);
    }
    assert.equal(toolNames(initial.agent).includes("ask_router"), false);
    for (const name of ["message_router", "end_turn"]) {
      assert.ok(!initial.agent.callable.some((tool) => tool.name === name));
    }
    assert.doesNotMatch(initial.sections.codemode ?? "", /\b(?:message_router|end_turn)\b/);
    for (const name of ["ticket", "report"]) {
      assert.equal(toolNames(initial.agent).includes(name), false, `Worker lacks ${name}`);
    }
    assert.match(initial.sections.rules ?? "", /bash.*ls, rg, find/i);
    assert.doesNotMatch(initial.sections.rules ?? "", /api\(|nested ls|powershell/i);
    for (const name of ["powershell", "ls", "find", "grep"]) {
      assert.equal(toolNames(initial.agent).includes(name), false, `default disables ${name}`);
      assert.equal(
        initial.agent.callable.some((tool) => tool.name === name),
        name !== "powershell",
        `only codemode's structured search tools stay callable by default: ${name}`,
      );
    }
    const initialTool = (name: string) => initial.agent.tools.find((tool) => tool.name === name);
    assert.match(initialTool("bash")?.description ?? "", /POSIX shell/);
    assert.equal(initialTool("powershell"), undefined);
    assert.ok(initial.sections.skills?.includes("Use read to load"));

    const initialRouter = await renderAgentSections(project, project.root);
    const offered = new Set(toolNames(initialRouter.agent));
    const nested = new Set(initialRouter.agent.callable.map((tool) => tool.name));
    for (const name of ["read", "write", "edit", "bash", "tasks"]) {
      assert.ok(offered.has(name) && nested.has(name), `Router can also call ${name} in scripts`);
    }
    for (const name of [
      "codemode",
      "ticket",
      "worker",
      "ask_user",
      "withdraw_question",
      "end_turn",
    ]) {
      assert.ok(offered.has(name) && !nested.has(name), `Router calls ${name} directly`);
    }
    for (const name of ["ls", "find", "grep"]) {
      assert.ok(!offered.has(name) && nested.has(name), `Router scripts can call ${name}`);
    }
    assert.ok(!offered.has("powershell") && !nested.has("powershell"));
    assert.match(initialRouter.sections.codemode ?? "", /\bgrep\b/);
    assert.doesNotMatch(
      initialRouter.sections.codemode ?? "",
      /\b(?:ticket|worker|ask_user|withdraw_question|end_turn)\b/,
    );
    assert.ok(initialRouter.sections.skills?.includes("Use read to load"));

    config.update((current) => ({
      ...current,
      toolPolicy: {
        router: { ls: false, codemode: true, edit: true },
        worker: { bash: false, powershell: true, grep: true },
      },
    }));
    await project.configApplied();
    const toggled = await renderAgentSections(project, firstConversation);
    assert.equal(toolNames(toggled.agent).includes("bash"), false);
    assert.ok(toolNames(toggled.agent).includes("powershell"));
    assert.ok(toolNames(toggled.agent).includes("grep"));
    assert.equal(
      toggled.agent.callable.some((tool) => tool.name === "bash"),
      false,
    );
    const toggledTool = (name: string) => toggled.agent.tools.find((tool) => tool.name === name);
    assert.match(toggledTool("powershell")?.description ?? "", /\$null/);
    assert.ok(toggledTool("grep")?.description.includes("Use grep"));
    assert.equal(toggledTool("bash"), undefined);
    assert.equal(toggled.sections.rules?.includes("$null"), false);
    assert.equal(
      toggled.sections.rules?.includes("Use bash for builds, tests, and system commands."),
      false,
    );
    const router = await renderAgentSections(project, project.root);
    assert.ok(toolNames(router.agent).includes("edit"));
    assert.ok(toolNames(router.agent).includes("codemode"));
    assert.ok(toolNames(router.agent).includes("bash"));
    assert.ok(toolNames(router.agent).includes("tasks"));
    for (const name of ["find", "grep"]) {
      assert.equal(toolNames(router.agent).includes(name), false, `${name} stays nested-only`);
      assert.ok(
        router.agent.callable.some((tool) => tool.name === name),
        `${name} stays nested-callable`,
      );
    }
    assert.equal(
      router.agent.callable.some((tool) => tool.name === "ls"),
      false,
      "ls is truly absent",
    );
    const routerTool = (name: string) => router.agent.tools.find((tool) => tool.name === name);
    assert.equal(routerTool("ls"), undefined);
    assert.ok(routerTool("edit")?.description.length);
    assert.ok(routerTool("codemode")?.description.includes("batch independent calls"));

    const started2 = await startTicket(project, { title: "second", prompt: "second-worker" });
    const secondConversation = await project.harness.conversation(
      workerConversationId(started2.workerId),
      BACKGROUND_CONTEXT,
    );
    assert.ok(secondConversation);
    const inherited = await renderAgentSections(project, secondConversation);
    assert.equal(toolNames(inherited.agent).includes("bash"), false);
    assert.ok(toolNames(inherited.agent).includes("powershell"));
    assert.ok(toolNames(inherited.agent).includes("grep"));
    assert.equal(toolNames(inherited.agent).includes("ls"), false);

    config.update((current) => ({
      ...current,
      toolPolicy: { worker: { grep: false, tasks: false } },
    }));
    await project.configApplied();
    const limited = await renderAgentSections(project, firstConversation);
    assert.ok(toolNames(limited.agent).includes("codemode"));
    assert.equal(
      limited.agent.callable.some((tool) => tool.name === "grep" || tool.name === "tasks"),
      false,
    );
    assert.match(limited.sections.codemode ?? "", /\bfind\b/);
    assert.doesNotMatch(limited.sections.codemode ?? "", /\bgrep\b|\btasks\b/);
    assert.doesNotMatch(limited.sections.rules ?? "", /\bgrep\b|\btasks\b/);
    config.update((current) => ({
      ...current,
      toolPolicy: { worker: { codemode: false }, router: { codemode: false, find: true } },
    }));
    await project.configApplied();
    const routerDirect = await renderAgentSections(project, project.root);
    assert.equal(routerDirect.sections.codemode, undefined);
    assert.ok(!toolNames(routerDirect.agent).includes("codemode"));
    assert.ok(toolNames(routerDirect.agent).includes("find"));
    assert.ok(!routerDirect.agent.callable.some((tool) => tool.name === "grep"));
    const direct = await renderAgentSections(project, firstConversation);
    assert.equal(direct.sections.codemode, undefined);
    assert.doesNotMatch(direct.sections.rules ?? "", /codemode|api\(/i);
    assert.match(direct.sections.rules ?? "", /bash.*ls, rg, find/i);
    assert.ok(toolNames(direct.agent).includes("bash"));
    config.update((current) => ({ ...current, toolPolicy: undefined }));
    await project.configApplied();
    const reset = await renderAgentSections(project, project.root);
    assert.deepEqual(
      toolNames(reset.agent),
      toolNames(initialRouter.agent),
      "no modelTools leak after toggling back",
    );
    assert.deepEqual(
      reset.agent.callable.map((tool) => tool.name),
      initialRouter.agent.callable.map((tool) => tool.name),
    );
  } finally {
    await fixture.close();
  }
});

test("running and queued Workers retain their model and its budget when profiles change", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const faux = fauxProvider({
    models: [
      { id: "faux-1", contextWindow: 128_000 },
      { id: "small", contextWindow: 32_000 },
    ],
  });
  const fixture = await openTestProject({
    faux,
    config: {
      limits: { maxActiveWorkers: 1 },
      modelSlots: {
        router: { provider: faux.provider.id, modelId: "faux-1" },
        workers: {
          Balanced: { provider: faux.provider.id, modelId: "faux-1" },
          Quick: { provider: faux.provider.id, modelId: "small" },
        },
      },
    },
    responses: fauxResponses(async () => {
      entered.resolve();
      await release.promise;
      return fauxAssistantMessage("Done");
    }),
  });
  try {
    const { project, config } = fixture;
    const active = await startTicket(project, { title: "Active", prompt: "Run" });
    await entered.promise;
    const queued = await startTicket(project, {
      title: "Queued",
      prompt: "Wait",
      profile: "Quick",
    });
    config.update((current) => ({
      ...current,
      modelSlots: {
        ...current.modelSlots,
        workers: { Balanced: { provider: faux.provider.id, modelId: "small" } },
      },
    }));
    await project.configApplied();
    const agent = (id: WorkerId) =>
      project.harness.snapshot(AgentDoc, workerConversationId(id), BACKGROUND_CONTEXT);
    const running = await agent(active.workerId);
    const waiting = await agent(queued.workerId);
    assert.equal(running?.model?.modelId, "faux-1");
    assert.deepEqual(running?.compaction, {
      reserveTokens: 19_200,
      backgroundTokens: 6_400,
      keepRecentTokens: 0,
    });
    assert.equal(waiting?.model?.modelId, "small");
    assert.deepEqual(waiting?.compaction, {
      reserveTokens: 8_096,
      backgroundTokens: 1_600,
      keepRecentTokens: 0,
    });
  } finally {
    release.resolve();
    await fixture.close();
  }
});

test("a new config supersedes a failed in-flight update even when reverting to the original model", async (t) => {
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
  const fixture = await openTestProject({ faux });
  const { config, project } = fixture;
  const changed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => {
    release.resolve();
    return fixture.close();
  });

  await project.configApplied();
  const original = config.current();
  const intermediate = { provider: faux.provider.id, modelId: "faux-2" };
  const configure = project.root.configure.bind(project.root);
  project.root.configure = async (change, context) => {
    project.root.configure = configure;
    await configure(change, context);
    changed.resolve();
    await release.promise;
    throw new Error("stale configure failure");
  };
  config.update((current) => ({
    ...current,
    modelSlots: { ...current.modelSlots, router: intermediate },
  }));
  await changed.promise;
  assert.deepEqual((await project.root.agent(BACKGROUND_CONTEXT)).model, intermediate);

  config.update(() => original);
  const applied = project.configApplied();
  release.resolve();
  await applied;
  assert.deepEqual(
    (await project.root.agent(BACKGROUND_CONTEXT)).model,
    original.modelSlots?.router,
  );
  assert.equal(project.configStatus.appliedGeneration, project.configStatus.desiredGeneration);
});
