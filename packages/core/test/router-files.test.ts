import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { AssistantEntry, LiveDoc } from "@earendil-works/pi-durable";
import type { LinkOrigin } from "@eevee/protocol";
import { locateWorkspacePath } from "../src/workspace-paths.ts";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  type ProjectFixture,
  roots,
  routerCreateTicket,
  routerEditTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

async function target(fixture: ProjectFixture, origin: LinkOrigin | number, ref: { path: string }) {
  return fixture.project.fileTarget(typeof origin === "number" ? { entryId: origin } : origin, ref);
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

test("workspace paths only accept keys and deleted-file checks use paths", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const workspaces = fixture.config.current().workspaces;
  const [main, docs] = workspaces;
  assert.ok(main && docs);
  for (const workspace of [docs.path, "docs", "1"]) {
    await assert.rejects(locateWorkspacePath(workspaces, { workspace, path: "paper.md" }), {
      code: "workspace_not_found",
    });
  }
  const deleted = { workspace: main.key, path: "deleted.md" };
  const match = await locateWorkspacePath(workspaces, deleted, {
    isDeleted: async (root, path) => root === main.path && path === deleted.path,
  });
  assert.deepEqual(match?.target, deleted);
});

test("user, Worker, report and Ticket links share the project work directory across revisions", async (t) => {
  const f = await setup();
  t.after(() => f.close());
  const { project } = f;
  const [main, docs] = f.config.current().workspaces;
  assert.ok(main && docs);
  const ref = { path: "fig.png" };
  const pinned = { ...ref, workspace: "work" };
  const link = "[picture](fig.png)";
  f.faux.setResponses(
    fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last).endsWith("Send report"))
        return fauxAssistantMessage([fauxToolCall("message_router", { message: link })], {
          stopReason: "toolUse",
        });
      return fauxAssistantMessage(link);
    }),
  );
  await project.router.send("Prepared", {
    original: { text: link },
    request: { requestId: "original", fingerprint: "test" },
  });
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const input = (await conversationEntries(project.root)).find(
    (entry) => entry.model?.[0]?.role === "user",
  );
  assert.ok(input);
  const ticket = await routerCreateTicket(project, { content: `# Source\n${link}` });
  const { id: ticketId, workerId } = await startTicket(project, {
    title: "Reporting",
    prompt: "Send report",
  });
  await waitFor(() => isProjectQuiet(project), "report delivered");
  const { rows } = await project.agents.messages({ kind: "worker", ticketId, workerId });
  const report = rows.find((row) => row.kind === "report");
  const reply = rows.find((row) => row.kind === "text");
  assert.ok(report && reply);
  await project.settled();
  await writeFile(join(main.path, ref.path), "shadow");
  const updated = await routerEditTicket(project, ticket.id, {
    oldText: "Source",
    newText: "Updated",
  });
  await f.restart();
  for (const source of [
    { entryId: input.id },
    { entryId: report.entryId },
    { entryId: reply.entryId },
    { ticketId: ticket.id, revision: ticket.revision },
    { ticketId: ticket.id, revision: updated.revision },
  ])
    assert.deepEqual(await target(f, source, ref), pinned, JSON.stringify(source));
});

test("Router replies keep a logical base across project reconfiguration, including tool rounds", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const { project, config, faux } = fixture;
  const [main, docs] = config.current().workspaces;
  assert.ok(main && docs);
  const text = "![paper](paper.md)";
  config.update((current) => ({ ...current, workspaces: [main] }));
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
  for (const reply of replies) {
    const ref = { path: "paper.md" };
    assert.deepEqual(await target(fixture, reply.id, ref), { ...ref, workspace: "work" });
  }
});

test("a link copied while streaming follows the published reply across retries and restarts", async (t) => {
  const fixture = await setup();
  t.after(() => fixture.close());
  const { project, config, faux } = fixture;
  const [main, docs] = config.current().workspaces;
  assert.ok(main && docs);
  let generation: Extract<LinkOrigin, { attempt: number }> | undefined;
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
        generation = {
          conversationId: project.root.id,
          taskId: live.run.taskId,
          attempt: live.generation.attempt,
        };
      return fauxAssistantMessage("[picture](fig.png)");
    },
  ]);
  await project.router.send("Show the paper");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.ok(generation);
  assert.equal(generation.attempt, 2);
  config.update((current) => ({ ...current, workspaces: [main, docs] }));
  await fixture.restart();
  const ref = { path: "fig.png" };
  assert.deepEqual(await target(fixture, generation, ref), { workspace: "work", ...ref });
  assert.equal(await target(fixture, 999999, ref), undefined);
});

test("a reference is a location, not a search or a snapshot of the files there", async (t) => {
  const f = await setup();
  t.after(() => f.close());
  const { project, config, faux } = f;
  const ref = { path: "not-created.md" };
  const text = "[draft](not-created.md)";
  const ticket = await routerCreateTicket(project, { content: `# Draft\n${text}` });
  const origin = { ticketId: ticket.id, revision: ticket.revision };
  config.update((current) => ({ ...current, workspaces: roots(join(f.dir, "offline")) }));
  await project.configApplied();
  faux.setResponses([fauxAssistantMessage(text)]);
  await project.router.send(text);
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const entries = await conversationEntries(project.root);
  const reply = entries.find((e) => AssistantEntry.is(e));
  assert.ok(reply);
  for (const source of [origin, reply.id]) {
    assert.deepEqual(await target(f, source, ref), { workspace: "work", ...ref });
  }
  assert.ok(
    !entries.some((e) => e.model?.some((m) => messageText(m).includes("[File references:"))),
  );
  await writeFile(join(f.workDir, ref.path), "now available");
  await f.restart();
  assert.deepEqual(await target(f, reply.id, ref), { workspace: "work", ...ref });
});
