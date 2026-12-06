import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Engine, EngineError } from "../src/index.ts";

async function withEngine(
  run: (engine: Engine, workspace: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-project-pool-"));
  const workspace = join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  const engine = await Engine.open({
    dataDir: join(dir, "home"),
    userHomeDir: null,
  });
  try {
    await run(engine, workspace);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const isNotFound = (error: unknown) => error instanceof EngineError && error.status === 404;

test("deleting a project while it opens rejects the open and leaves nothing open", async () => {
  await withEngine(async (engine, workspace) => {
    const project = await engine.projects.create({ workspaces: [workspace], title: "Race" });

    const opening = engine.openProject(project.id);
    const deleting = engine.projects.delete(project.id);

    await assert.rejects(opening, isNotFound);
    assert.deepEqual(await deleting, { ok: true, id: project.id });
    assert.equal(engine.isProjectOpen(project.id), false);
    await assert.rejects(engine.openProject(project.id), isNotFound);
  });
});
