import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { AgentDoc } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { openProject, type ProjectHandle } from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";
import { startTicket } from "./ticket-fixture.ts";

async function waitFor(check: () => Promise<boolean>, description: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
}

test("project config changes reconfigure the Router and dispatch Workers immediately", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-project-config-"));
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("ack")));
  const router = { provider: faux.provider.id, modelId: "faux-1" };
  const config = createProjectConfigCell({
    workspaces: [dir],
    modelSlots: { router, worker: router },
  });

  let project: ProjectHandle | undefined;
  try {
    project = await openProject(new MemoryStorage(), {
      projectId: "test-project",
      config,
      models: () => models,
      contextDirs: { globalDir: join(dir, "no-global"), userHomeDir: null },
    });
    const opened = project;
    const routerModel = async () =>
      (await opened.harness.snapshot(AgentDoc, opened.root.id, BACKGROUND_CONTEXT))?.model;

    const started = await startTicket(opened, { title: "Queued", prompt: "queued-work" });
    assert.equal(started.status, "running");
    assert.deepEqual(await routerModel(), router);

    config.update((current) => ({
      ...current,
      modelSlots: { ...current.modelSlots, router: { ...router, modelId: "faux-2" } },
    }));
    await opened.configApplied();
    assert.deepEqual(await routerModel(), { ...router, modelId: "faux-2" });
    await waitFor(
      async () => (await opened.tickets.get(started.id)).status === "review",
      "Ticket reached review without a start action",
    );
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
