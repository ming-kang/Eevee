import assert from "node:assert/strict";
import { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { publicWorkspaceHint } from "@eevee/protocol";
import { resolveUniqueWorkspacePath } from "../src/workspace-paths.ts";
import {
  conversationEntries,
  openTestProject,
  type ProjectFixture,
  roots,
  waitFor,
} from "./project-fixture.ts";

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
    project: { settings: { retry: { baseDelayMs: 1 } } },
    config: (dir) => ({ workspaces: roots(join(dir, "main"), join(dir, "docs")) }),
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

test("workspace candidates only accept keys and deleted-file checks use paths", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const workspaces = fixture.config.current().workspaces;
  const [main, docs] = workspaces;
  assert.ok(docs);
  for (const workspace of [docs.path, "docs", "1"]) {
    const match = await resolveUniqueWorkspacePath(workspaces, { workspace, path: "paper.md" });
    assert.equal(match, undefined);
  }
  const deleted = { workspace: main.key, path: "deleted.md" };
  const match = await resolveUniqueWorkspacePath(
    workspaces,
    deleted,
    async (root, path) => root === main.path && path === deleted.path,
  );
  assert.deepEqual(match?.target, deleted);
});

test("published links follow a relocated root, not a replacement at the same path", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const [main, docs] = fixture.config.current().workspaces;
  assert.ok(docs);
  const { first } = await publish(fixture);
  const ref = { path: "docs/fig.png" };
  const target = () => fixture.project.router.fileTarget(first.id, ref);
  const original = await target();
  assert.ok(original);
  const moved = { ...docs, path: join(fixture.dir, "other/docs"), binding: 2 };
  fixture.config.update((config) => ({ ...config, workspaces: [moved, main] }));
  await fixture.restart();
  assert.deepEqual(await target(), original);
  fixture.config.update((config) => ({ ...config, workspaces: [main] }));
  fixture.config.update((config) => ({
    ...config,
    workspaces: [main, { ...moved, key: "ws-new", binding: 1 }],
  }));
  await fixture.restart();
  assert.equal(await target(), undefined);
});

test("a partial restored after shutdown keeps the generating request's workspace", async (t) => {
  const fixture = await openTestProject({
    faux: fauxProvider({ models: [{ id: "faux-1" }], tokensPerSecond: 400 }),
    config: (dir) => ({ workspaces: roots(join(dir, "app"), join(dir, "docs")) }),
    async setup(dir) {
      for (const root of ["app", "docs"]) {
        await mkdir(join(dir, root));
        await writeFile(join(dir, root, "pic.png"), root);
      }
    },
    project: { settings: { retry: { enabled: false } } },
  });
  t.after(() => fixture.close());
  const { project, config } = fixture;
  const [app, docs] = config.current().workspaces;
  assert.ok(docs);
  const hint = publicWorkspaceHint(docs.path);
  assert.ok(hint);
  const hinted = { path: "pic.png", workspace: hint };
  fixture.faux.setResponses([
    fauxAssistantMessage(
      `![img](eevee:file/pic.png) ![named](eevee:file/docs/pic.png) ![absolute](eevee:file/pic.png?workspace=${encodeURIComponent(docs.path)}) ready ${"stream ".repeat(4000)}`,
    ),
  ]);
  await project.router.send("Show it");
  await waitFor(async () => {
    const live = await project.harness.snapshot(LiveDoc, project.root.id, BACKGROUND_CONTEXT);
    return JSON.stringify(live?.generation?.message?.content ?? "").includes("ready");
  }, "streamed picture");
  const live = await project.harness.snapshot(LiveDoc, project.root.id, BACKGROUND_CONTEXT);
  assert.ok(live?.run && live.generation);
  const generation = `${live.run.taskId}.${live.generation.attempt}`;
  const named = { path: "docs/pic.png" };
  const picture = { workspace: docs.key, path: "pic.png" };
  assert.deepEqual(await project.router.fileTarget(generation, named), picture);
  await mkdir(join(app.path, "docs"));
  await writeFile(join(app.path, named.path), "shadow");
  const moved = { ...docs, path: join(fixture.dir, "moved"), binding: 2 };
  await rename(docs.path, moved.path);
  config.update((current) => ({ ...current, workspaces: [moved, app] }));
  assert.deepEqual(await project.router.fileTarget(generation, named), picture);
  const newHint = publicWorkspaceHint(moved.path);
  assert.ok(newHint);
  assert.equal(
    await project.router.fileTarget(generation, { ...hinted, workspace: newHint }),
    undefined,
  );
  assert.deepEqual(await project.router.fileTarget(generation, hinted), picture);
  const resumed = await fixture.restart();
  await resumed.root.waitForIdle(BACKGROUND_CONTEXT);
  const partial = (await conversationEntries(resumed.root)).find((entry) =>
    entry.model?.some((m) => m.role === "assistant" && m.stopReason === "aborted"),
  );
  assert.ok(partial);
  const ref = { path: "pic.png" };
  assert.equal(await resumed.router.fileTarget(partial.id, ref), undefined);
  assert.deepEqual(await resumed.router.fileTarget(partial.id, named), picture);
  assert.deepEqual(await resumed.router.fileTarget(partial.id, hinted), picture);
  assert.deepEqual(await resumed.router.fileTarget(generation, hinted), picture);
});

test("a move during generation resolves prompt names against the snapshot and reads the new directory", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const { project, config, faux } = fixture;
  const [main, docs] = config.current().workspaces;
  assert.ok(docs);
  faux.setResponses([
    async () => {
      const moved = { ...docs, path: join(fixture.dir, "renamed"), binding: 2 };
      await rename(docs.path, moved.path);
      config.update((current) => ({ ...current, workspaces: [moved, main] }));
      return fauxAssistantMessage(
        "[named](eevee:file/fig.png?workspace=docs) [labelled](eevee:file/docs/fig.png)",
      );
    },
  ]);
  await project.router.send("Show it");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const reply = (await conversationEntries(project.root)).find((entry) => AssistantEntry.is(entry));
  assert.ok(reply);
  const resumed = await fixture.restart();
  for (const ref of [{ path: "fig.png", workspace: "docs" }, { path: "docs/fig.png" }]) {
    assert.deepEqual(await resumed.router.fileTarget(reply.id, ref), {
      workspace: docs.key,
      path: "fig.png",
    });
  }
});

test("each Router request binds links to the list in its own prompt, including tool rounds", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const { project, config, faux } = fixture;
  const [main, docs] = config.current().workspaces;
  assert.ok(docs);
  const text = "![paper](eevee:file/paper.md) [link](eevee:file/paper.md?workspace=0)";
  faux.setResponses([
    () => {
      config.update((current) => ({ ...current, workspaces: [docs, main] }));
      return fauxAssistantMessage([fauxText(text), fauxToolCall("ticket", { action: "list" })], {
        stopReason: "toolUse",
      });
    },
    () => {
      config.update((current) => ({ ...current, workspaces: [main, docs] }));
      return fauxAssistantMessage(text);
    },
  ]);
  await project.router.send("Show both");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const replies = (await conversationEntries(project.root)).filter((entry) =>
    AssistantEntry.is(entry),
  );
  assert.equal(replies.length, 2);
  await fixture.restart();
  for (const [index, reply] of replies.entries()) {
    const ref = { path: "paper.md" };
    assert.equal(await fixture.project.router.fileTarget(reply.id, ref), undefined);
    assert.deepEqual(
      await fixture.project.router.fileTarget(reply.id, { ...ref, workspace: "0" }),
      {
        path: "paper.md",
        workspace: index === 0 ? main.key : docs.key,
      },
    );
  }
});

test("a link copied while streaming follows the published reply across retries and restarts", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const { project, config, faux } = fixture;
  const [main, docs] = config.current().workspaces;
  assert.ok(docs);
  let generation = "";
  faux.setResponses([
    () => {
      config.update((current) => ({ ...current, workspaces: [docs, main] }));
      return fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
      });
    },
    async () => {
      const live = await project.harness.snapshot(LiveDoc, project.root.id, BACKGROUND_CONTEXT);
      if (live?.run && live.generation)
        generation = `${live.run.taskId}.${live.generation.attempt}`;
      return fauxAssistantMessage("[paper](eevee:file/paper.md?workspace=0)");
    },
  ]);
  await project.router.send("Show the paper");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.match(generation, /^[1-9]\d*\.2$/);
  config.update((current) => ({ ...current, workspaces: [main, docs] }));
  const resumed = await fixture.restart();
  const ref = { path: "paper.md", workspace: "0" };
  assert.deepEqual(await resumed.router.fileTarget(generation, ref), {
    workspace: docs.key,
    path: "paper.md",
  });
  assert.equal(await resumed.router.fileTarget(generation, { path: "paper.md" }), undefined);
  assert.equal(await resumed.router.fileTarget(generation.replace(".2", ".1"), ref), undefined);
});

test("Router links bind at publication, before the first read in a later project life", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const [main, docs] = fixture.config.current().workspaces;
  assert.ok(docs);
  const { first, last } = await publish(fixture);
  fixture.config.update((config) => ({ ...config, workspaces: [docs, main] }));
  await fixture.restart();
  const paper = { path: "paper.md" };
  const pinned = { workspace: main.key, ...paper };
  assert.equal(await fixture.project.router.fileTarget(last.id, paper), undefined);
  assert.deepEqual(
    await fixture.project.router.fileTarget(last.id, { ...paper, workspace: "0" }),
    pinned,
  );
  assert.deepEqual(await fixture.project.router.fileTarget(last.id, { ...paper, workspace: "1" }), {
    workspace: docs.key,
    ...paper,
  });
  assert.deepEqual(await fixture.project.router.fileTarget(last.id, { path: "docs/fig.png" }), {
    workspace: docs.key,
    path: "fig.png",
  });
  assert.deepEqual(
    await fixture.project.router.fileTarget(last.id, { path: "fig.png", workspace: "1" }),
    { workspace: docs.key, path: "fig.png" },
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
  await rm(join(main.path, "paper.md"));
  const next = await publish(fixture);
  await fixture.restart();
  assert.deepEqual(await fixture.project.router.fileTarget(next.last.id, paper), {
    workspace: docs.key,
    ...paper,
  });
  assert.equal(await fixture.project.router.fileTarget(last.id, paper), undefined);
});

test("Router tool text keeps the named fallback, never a shadow, deleted source or replacement root", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const [main, docs] = fixture.config.current().workspaces;
  assert.ok(docs);
  const { first, last } = await publish(fixture);
  const image = { path: "docs/fig.png" };
  const named = { path: "fig.png", workspace: "DOCS" };
  const pinned = { workspace: docs.key, path: "fig.png" };
  assert.deepEqual(await fixture.project.router.fileTarget(first.id, named), pinned);
  await fixture.project.settled();
  await mkdir(join(main.path, "docs"));
  await writeFile(join(main.path, image.path), "shadow");
  await writeFile(join(main.path, "missing.md"), "too late");
  await fixture.restart();
  assert.deepEqual(await fixture.project.router.fileTarget(first.id, image), pinned);
  assert.equal(await fixture.project.router.fileTarget(last.id, { path: "missing.md" }), undefined);
  await rm(join(docs.path, "fig.png"));
  assert.equal(await fixture.project.router.fileTarget(first.id, image), undefined);
  await writeFile(join(docs.path, "fig.png"), "updated");
  assert.deepEqual(await fixture.project.router.fileTarget(first.id, image), pinned);
  for (const workspaces of [
    [main],
    [main, { key: "ws-new", path: join(fixture.dir, "other/docs"), binding: 1 }],
  ] as const) {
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
  await symlink(
    outside,
    join(main.path, "outside"),
    process.platform === "win32" ? "junction" : "dir",
  );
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
  const pinned = { workspace: docs.key, path: "fig.png" };
  const target = (id: number, ref: { path: string; workspace?: string }) =>
    fixture.project.router.fileTarget(id, ref);
  assert.deepEqual(await target(stopped.id, image), pinned);
  for (const entry of [stopped, finished])
    assert.deepEqual(await target(entry.id, { path: "docs/fig.png" }), pinned);
  for (const ref of [{ path: "paper.md" }, { path: "fig.png" }])
    assert.equal(await target(stopped.id, ref), undefined);
  assert.equal(await target(broken.id, image), undefined);

  await writeFile(join(main.path, "gone.png"), "too late");
  await writeFile(join(main.path, "fig.png"), "same name");
  fixture.config.update((config) => ({ ...config, workspaces: [docs, main] }));
  await fixture.restart();
  assert.deepEqual(await target(stopped.id, image), pinned);
  assert.equal(await target(stopped.id, { path: "gone.png" }), undefined);
  await rm(join(docs.path, "fig.png"));
  assert.equal(await target(stopped.id, image), undefined);
  await writeFile(join(docs.path, "fig.png"), "back");
  fixture.config.update((config) => ({ ...config, workspaces: [main] }));
  await fixture.restart();
  assert.equal(await target(stopped.id, image), undefined);
});
