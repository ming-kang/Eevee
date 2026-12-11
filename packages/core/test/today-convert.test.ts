import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { applyEvent, type EeveeEvent, stateWithoutRouter } from "@eevee/protocol";
import { openProject } from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";

const MODEL_ID = "faux-1";

test("converting a Today line creates a draft Ticket and mentions it in one commit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-today-convert-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const project = await openProject(new MemoryStorage(), {
    projectId: "today-convert",
    config: createProjectConfigCell({
      title: "Convert",
      workspaces: [dir],
      modelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    }),
    models: () => models,
  });
  const seen: EeveeEvent[] = [];
  const unsubscribe = project.subscribeEvents({ event: (event) => seen.push(event) });
  try {
    const parent = await project.today.edit(undefined, { text: "Ship the release notes" });
    const parentId = parent.nodes[0]?.id;
    assert.ok(parentId);
    const withChild = await project.today.edit(undefined, {
      parentId,
      text: "Collect merged PRs",
    });
    assert.equal(withChild.nodes.length, 2);
    const before = await project.snapshot(BACKGROUND_CONTEXT);

    await assert.rejects(
      project.today.convert(undefined, {
        nodeId: parentId,
        expectedRevision: withChild.revision - 1,
      }),
    );

    const { page, ticket } = await project.today.convert(undefined, {
      nodeId: parentId,
      expectedRevision: withChild.revision,
    });
    assert.equal(ticket.status, "draft");
    assert.equal(ticket.title, "Ship the release notes");
    assert.match(ticket.body, /Collect merged PRs/);
    assert.deepEqual(
      page.nodes.map(({ id, text }) => [id, text]),
      [[parentId, `@${ticket.id}`]],
    );

    const after = await project.snapshot(BACKGROUND_CONTEXT);
    await new Promise<void>((resolve) => {
      const check = () =>
        (seen.at(-1)?.seq ?? 0) >= after.seq ? resolve() : setTimeout(check, 10);
      check();
    });
    const added = seen.filter((event) => event.seq > before.seq && event.seq <= after.seq);
    const types = added.map((event) => event.type);
    assert.ok(types.includes("ticket.created"));
    assert.ok(types.includes("today.changed"));
    assert.ok(types.includes("ticket.mentioned"));
    const seqs = added.map((event) => event.seq);
    assert.deepEqual(
      seqs,
      seqs.map((_, index) => before.seq + 1 + index),
    );
    const folded = added.reduce(applyEvent, before);
    assert.deepEqual(stateWithoutRouter(folded), stateWithoutRouter(after));
    assert.equal(after.tickets.find((item) => item.id === ticket.id)?.status, "draft");
  } finally {
    unsubscribe();
    await project.close();
    await rm(dir, { recursive: true, force: true });
  }
});
