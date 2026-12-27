import assert from "node:assert/strict";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { conversationEntries, openTestProject, type ProjectFixture } from "./project-fixture.ts";

async function publish(fixture: ProjectFixture) {
  const { harness, root } = fixture.project;
  const tool = fauxAssistantMessage(
    [
      fauxText("![fig](eevee:file/docs/fig.png) [named](eevee:file/fig.png?workspace=DOCS)"),
      fauxToolCall("ticket", { action: "list" }),
    ],
    { stopReason: "toolUse" },
  );
  const reply = fauxAssistantMessage(
    "```genui\n<Card><Link href='eevee:file/fig.png?workspace=1'>Figure</Link></Card>\n```\n\n[paper](eevee:file/paper.md#L1) [again](eevee:file/paper.md#L2) [index](eevee:file/paper.md?workspace=0) [other](eevee:file/paper.md?workspace=1) [missing](eevee:file/missing.md) ![plain](docs/fig.png)",
  );
  return harness.commit(async (tx) => {
    const first = await tx.appendEntry(AssistantEntry, root.id, { model: [tool] });
    const last = await tx.appendEntry(AssistantEntry, root.id, { model: [reply] });
    return { first, last };
  }, BACKGROUND_CONTEXT);
}

async function setup() {
  return openTestProject({
    config: (dir) => ({ workspaces: [join(dir, "main"), join(dir, "docs")] }),
    async setup(dir) {
      for (const name of ["main", "docs", "other/docs"]) {
        const root = join(dir, name);
        await mkdir(root, { recursive: true });
        await writeFile(join(root, "paper.md"), name);
        if (name !== "main") await writeFile(join(root, "fig.png"), name);
      }
    },
  });
}

test("Router links bind at publication, before the first read in a later project life", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const [main, docs] = fixture.config.current().workspaces;
  assert.ok(docs);
  const { first, last } = await publish(fixture);
  fixture.config.update((config) => ({ ...config, workspaces: [docs, main] }));
  await fixture.restart();
  const paper = { path: "paper.md" };
  const pinned = { workspace: main, ...paper };
  assert.deepEqual(await fixture.project.router.fileTarget(last.id, paper), pinned);
  assert.deepEqual(
    await fixture.project.router.fileTarget(last.id, { ...paper, workspace: "0" }),
    pinned,
  );
  assert.deepEqual(await fixture.project.router.fileTarget(last.id, { ...paper, workspace: "1" }), {
    workspace: docs,
    ...paper,
  });
  assert.deepEqual(await fixture.project.router.fileTarget(last.id, { path: "docs/fig.png" }), {
    workspace: docs,
    path: "fig.png",
  });
  assert.deepEqual(
    await fixture.project.router.fileTarget(last.id, { path: "fig.png", workspace: "1" }),
    { workspace: docs, path: "fig.png" },
  );
  assert.equal(await fixture.project.router.fileTarget(first.id, paper), undefined);
  assert.equal(
    await fixture.project.router.fileTarget(last.id, { ...paper, workspace: "docs" }),
    undefined,
  );
  const entries = (await conversationEntries(fixture.project.root)).filter((entry) =>
    AssistantEntry.is(entry),
  );
  assert.deepEqual(
    entries.map((entry) => entry.model),
    [first.model, last.model],
  );
  const next = await publish(fixture);
  await fixture.restart();
  assert.deepEqual(await fixture.project.router.fileTarget(next.last.id, paper), {
    workspace: docs,
    ...paper,
  });
  assert.deepEqual(await fixture.project.router.fileTarget(last.id, paper), pinned);
});

test("Router tool text keeps the named fallback, never a shadow, deleted source or replacement root", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const [main, docs] = fixture.config.current().workspaces;
  assert.ok(docs);
  const { first, last } = await publish(fixture);
  const image = { path: "docs/fig.png" };
  const named = { path: "fig.png", workspace: "DOCS" };
  const pinned = { workspace: docs, path: "fig.png" };
  assert.deepEqual(await fixture.project.router.fileTarget(first.id, named), pinned);
  await fixture.project.settled();
  await mkdir(join(main, "docs"));
  await writeFile(join(main, image.path), "shadow");
  await writeFile(join(main, "missing.md"), "too late");
  await fixture.restart();
  assert.deepEqual(await fixture.project.router.fileTarget(first.id, image), pinned);
  assert.equal(await fixture.project.router.fileTarget(last.id, { path: "missing.md" }), undefined);
  await rm(join(docs, "fig.png"));
  assert.equal(await fixture.project.router.fileTarget(first.id, image), undefined);
  await writeFile(join(docs, "fig.png"), "updated");
  assert.deepEqual(await fixture.project.router.fileTarget(first.id, image), pinned);
  for (const workspaces of [[main], [main, join(fixture.dir, "other/docs")]] as const) {
    fixture.config.update((config) => ({ ...config, workspaces: [...workspaces] }));
    await fixture.restart();
    assert.equal(await fixture.project.router.fileTarget(first.id, image), undefined);
    assert.equal(await fixture.project.router.fileTarget(first.id, named), undefined);
  }
});

test("Unbound entries never re-resolve printed links against the current workspace", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const [main, docs] = fixture.config.current().workspaces;
  assert.ok(docs);
  const outside = join(fixture.dir, "other/docs");
  await symlink(outside, join(main, "outside"), process.platform === "win32" ? "junction" : "dir");
  let id = 0;
  await fixture.restart(async (storage, models) => {
    const harness = await Harness.open(
      storage,
      { models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    try {
      const entry = await harness.commit(
        (tx) =>
          tx.appendEntry(AssistantEntry, ROOT_CONVERSATION_ID, {
            model: [
              fauxAssistantMessage(
                "[paper](eevee:file/paper.md?workspace=1) [outside](eevee:file/outside/fig.png)",
              ),
            ],
          }),
        BACKGROUND_CONTEXT,
      );
      id = entry.id;
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
  const { fileTarget } = fixture.project.router;
  assert.equal(await fileTarget(id, { path: "paper.md", workspace: "1" }), undefined);
  assert.equal(await fileTarget(id, { path: "paper.md" }), undefined);
  assert.equal(await fileTarget(id, { path: "outside/fig.png" }), undefined);
  assert.equal(await fileTarget(id + 1, { path: "paper.md", workspace: "1" }), undefined);
});

test("Images in a stopped reply stay bound to the files they showed", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const [main, docs] = fixture.config.current().workspaces;
  assert.ok(main && docs);
  const text = [
    "[paper](eevee:file/paper.md) [![wrapped](eevee:file/docs/fig.png)](https://example.com)",
    "```genui",
    '<Image src="eevee:file/fig.png?workspace=1" alt="Figure" />',
    '<Image src="eevee:file/gone.png" alt="Gone" />',
    '<Image src="eevee:file/fig.png',
  ].join("\n");
  const { harness, root } = fixture.project;
  const stop = (stopReason: "aborted" | "error" | "stop") =>
    harness.commit(
      (tx) =>
        tx.appendEntry(AssistantEntry, root.id, {
          model: [fauxAssistantMessage(text, { stopReason })],
        }),
      BACKGROUND_CONTEXT,
    );
  const stopped = await stop("aborted");
  const broken = await stop("error");
  const finished = await stop("stop");
  const image = { path: "fig.png", workspace: "1" };
  const pinned = { workspace: docs, path: "fig.png" };
  const target = (id: number, ref: { path: string; workspace?: string }) =>
    fixture.project.router.fileTarget(id, ref);
  assert.deepEqual(await target(stopped.id, image), pinned);
  for (const entry of [stopped, finished])
    assert.deepEqual(await target(entry.id, { path: "docs/fig.png" }), pinned);
  for (const ref of [{ path: "paper.md" }, { path: "fig.png" }])
    assert.equal(await target(stopped.id, ref), undefined);
  assert.equal(await target(broken.id, image), undefined);

  await writeFile(join(main, "gone.png"), "too late");
  await writeFile(join(main, "fig.png"), "same name");
  fixture.config.update((config) => ({ ...config, workspaces: [docs, main] }));
  await fixture.restart();
  assert.deepEqual(await target(stopped.id, image), pinned);
  assert.equal(await target(stopped.id, { path: "gone.png" }), undefined);
  await rm(join(docs, "fig.png"));
  assert.equal(await target(stopped.id, image), undefined);
  await writeFile(join(docs, "fig.png"), "back");
  fixture.config.update((config) => ({ ...config, workspaces: [main] }));
  await fixture.restart();
  assert.equal(await target(stopped.id, image), undefined);
});
