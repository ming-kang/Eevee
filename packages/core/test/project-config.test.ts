import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { AgentDoc } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { createProjectConfigCell, openProject, type ProjectHandle } from "../src/index.ts";

async function waitFor(check: () => Promise<boolean>, description: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
}

test("project config changes reconfigure the Router and launch queued Tickets when the worker limit rises", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-project-config-"));
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("ack")));
  const router = { provider: faux.provider.id, modelId: "faux-1" };
  const config = createProjectConfigCell({
    workspaces: [dir],
    modelSlots: { router, worker: router },
    limits: { maxActiveWorkers: 0 },
  });

  let project: ProjectHandle | undefined;
  try {
    project = await openProject(new MemoryStorage(), {
      config,
      models: () => models,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global"), userHomeDir: null },
    });
    const opened = project;
    const routerModel = async () =>
      (await opened.harness.snapshot(AgentDoc, opened.root.id, BACKGROUND_CONTEXT))?.model;

    const draft = await opened.tickets.create({ title: "Queued", body: "queued-work" });
    const started = await opened.tickets.start(draft.ticket.id);
    assert.equal(started.activity, "queued");
    assert.deepEqual(await routerModel(), router);

    config.update((current) => ({
      ...current,
      modelSlots: { ...current.modelSlots, router: { ...router, modelId: "faux-2" } },
    }));
    await opened.configApplied();
    assert.deepEqual(await routerModel(), { ...router, modelId: "faux-2" });
    assert.equal((await opened.tickets.get(draft.ticket.id)).activity, "queued");

    config.update((current) => ({ ...current, limits: { maxActiveWorkers: 1 } }));
    await opened.configApplied();
    await waitFor(
      async () => (await opened.tickets.get(draft.ticket.id)).activity !== "queued",
      "queued Ticket to launch",
    );
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("an invalid project config is rejected while the last applied config stays in effect", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-project-config-"));
  const nextDir = await mkdtemp(join(tmpdir(), "eevee-core-project-config-next-"));
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("ack")));
  const config = createProjectConfigCell({
    workspaces: [dir],
    modelSlots: { router: { provider: faux.provider.id, modelId: "faux-1" } },
  });

  let project: ProjectHandle | undefined;
  try {
    project = await openProject(new MemoryStorage(), {
      config,
      models: () => models,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global"), userHomeDir: null },
    });

    config.update((current) => ({ ...current, workspaces: [] }));
    await assert.rejects(project.configApplied(), RangeError);
    assert.equal((await project.root.agent(BACKGROUND_CONTEXT)).cwd, resolve(dir));
    const draft = await project.tickets.create({ title: "Stays", body: "stays" });
    const started = await project.tickets.start(draft.ticket.id);
    assert.equal(started.ticket.execution?.cwd, resolve(dir));

    config.update((current) => ({ ...current, workspaces: [nextDir] }));
    await project.configApplied();
    assert.equal((await project.root.agent(BACKGROUND_CONTEXT)).cwd, resolve(nextDir));
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(nextDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
