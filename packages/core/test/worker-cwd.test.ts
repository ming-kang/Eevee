import assert from "node:assert/strict";
import fs, { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  getCurrentSystemPrompt,
  fauxAssistantMessage as reply,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { projectFileRoots, type WorkerTarget } from "@eevee/protocol";
import { workerConversationId } from "../src/ticket-workers.ts";
import { locateWorkspacePath } from "../src/workspace-paths.ts";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  roots,
  routerCreateTicket,
  routerSendTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";
import { isWorkerCall, rootWorkerReplies } from "./task-fixture.ts";

const cwd = "eevee:ws-2/data/";
const start = {
  kind: "start",
  title: "Check",
  profile: "Balanced",
  cwd,
} as const satisfies WorkerTarget;

async function setup(
  t: TestContext,
  brain: (input: TranscriptContext) => ReturnType<typeof reply> | Promise<ReturnType<typeof reply>>,
) {
  const f = await openTestProject({
    config: (dir) => ({
      workspaces: roots(join(dir, "A"), join(dir, "B")),
      limits: { maxActiveWorkers: 0 },
    }),
    async setup(dir, work) {
      for (const name of ["A", "B"]) {
        const folder = join(dir, name, "data");
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, "results.csv"), `${name}-mark`);
      }
      await writeFile(join(work, "results.csv"), "project-mark");
      await symlink(work, join(dir, "B", "escape"), "junction");
    },
    responses: fauxResponses(brain),
  });
  t.after(() => f.close());
  const ticket = await routerCreateTicket(f.project, { content: "# Check\n[shared](results.csv)" });
  return {
    f,
    ticket,
    activate: async () => {
      f.config.update((c) => ({ ...c, limits: { ...c.limits, maxActiveWorkers: 2 } }));
      await f.project.configApplied();
    },
  };
}

test("queued Workers follow their own directories across moves and restart; the author determines relative links", async (t) => {
  const workerInputs: string[] = [];
  const { f, ticket, activate } = await setup(t, (input) => {
    const last = lastNonSystem(input);
    if (!isWorkerCall(input)) return reply("Noted.");
    if (last?.role === "toolResult") {
      if (last.toolName === "read") {
        const mark = messageText(last);
        workerInputs.push(mark);
        return reply([call("message_router", { message: "[source](results.csv#L1)" })], {
          stopReason: "toolUse",
        });
      }
      return reply("Done. [source](results.csv#L1)");
    }
    return reply([call("read", { path: "results.csv" })], { stopReason: "toolUse" });
  });
  const one = await routerSendTicket(f.project, ticket.id, start, "Read B. [shared](results.csv)");
  const two = await routerSendTicket(
    f.project,
    ticket.id,
    { ...start, cwd: "eevee:ws-1/data/" },
    "Read A.",
  );
  assert.equal(one.ticket.workers[0]?.cwd, cwd);
  assert.equal(one.ticket.workers[0]?.activity, "queued");
  const [a, b] = f.config.current().workspaces;
  assert.ok(a && b);
  const moved = join(f.dir, "moved");
  await f.restart(async () => {
    await rename(b.path, moved);
    await mkdir(join(b.path, "data"), { recursive: true });
    await writeFile(join(b.path, "data", "results.csv"), "wrong mark");
    f.config.update((c) => ({ ...c, workspaces: [{ ...b, path: moved, binding: 2 }, a] }));
  });
  await activate();
  await waitFor(() => isProjectQuiet(f.project), "both replies");
  assert.equal(workerInputs.length, 2);
  assert.deepEqual(workerInputs.map((text) => /[AB]-mark/.exec(text)?.[0]).sort(), [
    "A-mark",
    "B-mark",
  ]);
  const routerText = (await conversationEntries(f.project.root))
    .flatMap((e) => e.model ?? [])
    .map(messageText)
    .join("\n");
  for (const key of ["ws-1", "ws-2"])
    assert.ok(routerText.includes(`eevee:${key}/data/results.csv#L1`), routerText);
  await f.restart();
  for (const [id, key, expected] of [
    [one.workerId, "ws-2", "B-mark"],
    [two.workerId, "ws-1", "A-mark"],
  ] as const) {
    const conversationId = workerConversationId(id);
    const worker = await f.project.harness.conversation(conversationId, ctx);
    assert.ok(worker);
    assert.equal((await worker.agent(ctx)).cwd, join(key === "ws-2" ? moved : a.path, "data"));
    const { rows } = await f.project.agents.messages({
      kind: "worker",
      workerId: id,
      ticketId: ticket.id,
    });
    for (const kind of ["instruction", "report", "text"]) {
      const entry = rows.find((row) => row.kind === kind);
      assert.ok(entry);
      const target = await f.project.fileTarget(
        { entryId: entry.entryId },
        { path: "results.csv" },
      );
      assert.ok(target);
      assert.equal(target.workspace, kind === "instruction" ? "work" : key);
      const file = await locateWorkspacePath(projectFileRoots(f.config.current()), target);
      assert.equal(
        await readFile(file.nativePath, "utf8"),
        kind === "instruction" ? "project-mark" : expected,
      );
    }
  }
  assert.equal((await f.project.root.agent(ctx)).cwd, f.workDir);
});

test("removing a queued Worker's root fails that assignment without trying the replacement", async (t) => {
  let calls = 0;
  const { f, ticket, activate } = await setup(t, (input) => {
    if (isWorkerCall(input)) calls++;
    return reply("OK");
  });
  const { workerId } = await routerSendTicket(f.project, ticket.id, start, "Read B.");
  const [a, b] = f.config.current().workspaces;
  assert.ok(a && b);
  f.config.update((c) => ({ ...c, workspaces: [a, { ...b, key: "ws-3" }] }));
  await f.restart();
  await activate();
  await waitFor(() => isProjectQuiet(f.project), "failure delivered");
  assert.equal(calls, 0);
  const worker = await workerOf(f.project, ticket.id, workerId);
  assert.equal(worker.failure?.reason, "working_directory_unavailable");
  const notice = (await rootWorkerReplies(f.project)).find((r) => r.workerId === workerId);
  assert.equal(notice?.status, "failed");
  assert.ok(notice?.body.includes(cwd));
});

test("a queued default assignment cannot recreate or follow a replaced project directory", async (t) => {
  let calls = 0;
  let routerPrompt = "";
  const { f, ticket, activate } = await setup(t, (input) => {
    if (!isWorkerCall(input)) {
      routerPrompt = getCurrentSystemPrompt(input.messages);
      return reply("Noted.");
    }
    calls++;
    if (lastNonSystem(input)?.role === "toolResult") return reply("Done.");
    return reply([call("write", { path: "result.txt", content: "wrong target" })], {
      stopReason: "toolUse",
    });
  });
  const { workerId } = await routerSendTicket(
    f.project,
    ticket.id,
    { kind: "start", title: "Default", profile: "Balanced" },
    "Write.",
  );
  const saved = join(f.dir, "saved");
  await rename(f.workDir, saved);
  await activate();
  await waitFor(() => isProjectQuiet(f.project), "missing project directory");
  assert.equal(calls, 0);
  assert.equal(
    (await workerOf(f.project, ticket.id, workerId)).failure?.reason,
    "working_directory_unavailable",
  );
  await assert.rejects(fs.lstat(f.workDir), { code: "ENOENT" });
  assert.match(routerPrompt, /<cwd>\s*Unavailable/);
  await symlink(saved, f.workDir, "junction");
  await routerSendTicket(f.project, ticket.id, { kind: "send", workerId }, "Write again.");
  await waitFor(() => isProjectQuiet(f.project), "replaced project directory");
  assert.equal(calls, 0);
  assert.equal(
    (await rootWorkerReplies(f.project)).filter(
      (n) => n.workerId === workerId && n.status === "failed",
    ).length,
    2,
  );
  await assert.rejects(readFile(join(saved, "result.txt")), { code: "ENOENT" });
  await assert.rejects(
    locateWorkspacePath(projectFileRoots(f.config.current()), {
      workspace: "work",
      path: "results.csv",
    }),
    { code: "workspace_unreadable" },
  );
});

test("losing the active directory stops the run before another request and allows an explicit retry", async (t) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const { f, ticket, activate } = await setup(t, async (input) => {
    if (!isWorkerCall(input)) return reply("Noted.");
    calls++;
    if (calls > 1) return reply("Resumed.");
    started.resolve();
    await release.promise;
    return reply([call("write", { path: "run.txt", content: "result" })], {
      stopReason: "toolUse",
    });
  });
  const { workerId } = await routerSendTicket(f.project, ticket.id, start, "Write B.");
  const data = join(f.dir, "B", "data");
  const saved = join(f.dir, "saved");
  try {
    await activate();
    await started.promise;
    await rename(data, saved);
    await symlink(join(f.dir, "A", "data"), data, "junction");
    await routerSendTicket(f.project, ticket.id, { kind: "send", workerId }, "Check B too.");
  } finally {
    release.resolve();
  }
  await waitFor(() => isProjectQuiet(f.project), "stop after losing B");
  assert.equal(calls, 1);
  const worker = await workerOf(f.project, ticket.id, workerId);
  assert.equal(worker.reply, undefined);
  assert.equal(worker.failure?.reason, "working_directory_unavailable");
  const failures = (await rootWorkerReplies(f.project)).filter((n) => n.workerId === workerId);
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.status, "failed");
  assert.ok(failures[0]?.body.includes(cwd));
  await assert.rejects(readFile(join(data, "run.txt")), { code: "ENOENT" });
  await fs.unlink(data);
  await rename(saved, data);
  await routerSendTicket(f.project, ticket.id, { kind: "send", workerId }, "Resume.");
  await waitFor(() => isProjectQuiet(f.project), "restored B");
  const retried = await workerOf(f.project, ticket.id, workerId);
  assert.equal(retried.failure, undefined);
  assert.equal(retried.reply?.summary, "Resumed.");
});

test("a running command keeps its directory while the next tool and prompt follow the moved root", async (t) => {
  const node = JSON.stringify(process.execPath.replaceAll("\\", "/"));
  const command = `${node} -e 'const fs=require("fs"); fs.writeFileSync("ready","1"); setInterval(()=>{if(fs.existsSync("release")){fs.writeFileSync("finished",fs.readFileSync("results.csv"));process.exit()}},20)'`;
  let read = "";
  let prompt = "";
  const { f, ticket, activate } = await setup(t, (input) => {
    if (!isWorkerCall(input)) return reply("Noted.");
    const last = lastNonSystem(input);
    if (last?.role === "toolResult") {
      if (last.toolName === "read") {
        read = messageText(last);
        prompt = getCurrentSystemPrompt(input.messages);
        return reply("Read.");
      }
      return reply("Running.");
    }
    if (last && messageText(last).endsWith("Read again."))
      return reply([call("read", { path: "results.csv" })], { stopReason: "toolUse" });
    if (last && messageText(last).endsWith("Run."))
      return reply([call("bash", { command, async: true })], { stopReason: "toolUse" });
    return reply("Done.");
  });
  const { workerId } = await routerSendTicket(f.project, ticket.id, start, "Run.");
  await activate();
  const old = join(f.dir, "B", "data");
  const moved = join(f.dir, "moved");
  await waitFor(
    async () =>
      (await fs.stat(join(old, "ready")).catch(() => undefined)) !== undefined &&
      (await isProjectQuiet(f.project)),
    "background process started",
  );
  await mkdir(join(moved, "data"), { recursive: true });
  await writeFile(join(moved, "data", "results.csv"), "moved mark");
  f.config.update((c) => ({
    ...c,
    workspaces: c.workspaces.map((w) =>
      w.key === "ws-2" ? { ...w, path: moved, binding: w.binding + 1 } : w,
    ),
  }));
  await f.project.configApplied();
  await routerSendTicket(f.project, ticket.id, { kind: "send", workerId }, "Read again.");
  await waitFor(() => isProjectQuiet(f.project), "read after move");
  assert.match(read, /moved mark/);
  assert.ok(prompt.includes(join(moved, "data").replaceAll("\\", "/")));
  await writeFile(join(old, "release"), "1");
  await waitFor(
    async () => (await readFile(join(old, "finished"), "utf8").catch(() => undefined)) === "B-mark",
    "original process finished in original directory",
  );
});

test("an unrelated assignment can finish during a slow directory check", async (t) => {
  const { f, ticket, activate } = await setup(t, () => reply("OK"));
  const a = await routerSendTicket(f.project, ticket.id, start, "Check B.");
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const realpath = fs.realpath;
  const path = join(f.dir, "B", "data");
  const mock = t.mock.method(fs, "realpath", async (target: string) => {
    if (target === path) {
      entered.resolve();
      await gate.promise;
    }
    return realpath(target);
  });
  syncBuiltinESMExports();
  try {
    await activate();
    await entered.promise;
    const other = await routerCreateTicket(f.project, { content: "# Different ticket" });
    const b = await routerSendTicket(
      f.project,
      other.id,
      { kind: "start", profile: "Balanced", title: "Independent" },
      "No file access",
    );
    await waitFor(
      async () => !!(await workerOf(f.project, other.id, b.workerId)).reply,
      "independent reply",
    );
    assert.equal((await workerOf(f.project, ticket.id, a.workerId)).activity, "queued");
  } finally {
    gate.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  await waitFor(() => isProjectQuiet(f.project), "directory check completed");
  assert.ok((await workerOf(f.project, ticket.id, a.workerId)).reply);
});

test("Worker start accepts only directories in this project, with no views or escapes", async (t) => {
  const { f, ticket } = await setup(t, () => reply("OK"));
  for (const path of [
    ".",
    f.workDir,
    "eevee:a-1",
    "eevee:ws-2/escape/",
    "eevee:ws-2/missing/",
    "eevee:ws-2/data/results.csv",
    "eevee:work/../",
    "eevee:ws-2/data#L1",
    "eevee:ws-2/data?diff",
    "eevee:p-0123456789/ws-2/data/",
  ]) {
    await assert.rejects(
      routerSendTicket(f.project, ticket.id, { ...start, cwd: path }, "Read."),
      { code: "invalid_request" },
      path,
    );
  }
  assert.equal((await f.project.tickets.get(ticket.id)).workers.length, 0);
});
