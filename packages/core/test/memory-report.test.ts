import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { InMemoryLeafStore, MemoryQueryError } from "@eevee/memory";
import { openProject } from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";
import { isProjectQuiet, startTicket } from "./ticket-fixture.ts";

async function waitFor(check: () => Promise<boolean>, description: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("a report entry leads back to the Worker's original reply", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-memory-report-"));
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const workerReply = "Implemented MaxWeight in `algorithms/max_weight.py`; unit tests pass.";
  faux.setResponses([fauxAssistantMessage(workerReply), fauxAssistantMessage("Noted.")]);
  const model = { provider: faux.provider.id, modelId: "faux-1" };
  const project = await openProject(new MemoryStorage(), {
    projectId: "memory-report",
    config: createProjectConfigCell({
      title: "Report",
      workspaces: [dir],
      modelSlots: { router: model, worker: model },
    }),
    models: () => models,
    memoryLeafStore: () => new InMemoryLeafStore(),
  });
  try {
    const started = await startTicket(project, { title: "Baseline", prompt: "Add MaxWeight" });
    await waitFor(() => isProjectQuiet(project), "the report reaching the Router");
    const [hit] = (await project.memory.search({ sources: ["report"] })).hits;
    assert.ok(hit?.report?.answerEntryId !== undefined);
    assert.deepEqual(hit.ticketIds, [started.id]);

    const reply = await project.memory.reportReply(hit.leafId);
    assert.equal(reply.conversationId, started.conversationId);
    assert.equal(reply.entryId, hit.report.answerEntryId);
    assert.equal(reply.text, workerReply);

    await assert.rejects(
      project.memory.reportReply(hit.leafId + 5),
      (error: unknown) => error instanceof MemoryQueryError && error.code === "not_found",
    );
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true });
  }
});
