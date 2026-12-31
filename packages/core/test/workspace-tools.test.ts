import assert from "node:assert/strict";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  messageText,
  openTestProject,
  roots,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

const base = "eevee:ws-2/";
const path = "eevee:ws-2/note.txt";

async function setup(t: TestContext) {
  const fixture = await openTestProject({
    config: (dir) => ({
      workspaces: roots(dir, join(dir, "材料 B")),
      toolPolicy: { router: { ls: true, find: true, grep: true } },
    }),
    setup: async (dir) => {
      const second = join(dir, "材料 B");
      await mkdir(second);
      await symlink(second, join(dir, "alias"), "junction");
      await writeFile(join(dir, "note.txt"), "first");
      await writeFile(join(second, "note.txt"), "second\ntarget");
    },
  });
  t.after(() => fixture.close());
  const { project, faux, dir } = fixture;
  async function run(name: string, args: Parameters<typeof call>[1], error = false) {
    faux.setResponses([reply([call(name, args)], { stopReason: "toolUse" }), reply("done")]);
    await project.router.send("Run the tool.");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    const result = (await conversationEntries(project.root))
      .flatMap((entry) => entry.model ?? [])
      .findLast((message) => message.role === "toolResult");
    assert.ok(result?.role === "toolResult");
    assert.equal(result.toolName, name);
    assert.equal(result.isError, error, messageText(result));
    return messageText(result);
  }
  return { ...fixture, run, file: join(dir, "材料 B", "note.txt") };
}

test("local_path resolves files and roots without granting write evidence or accepting views", async (t) => {
  const { run, file, project, config } = await setup(t);
  const direct = await run("local_path", { path });
  assert.ok(direct.includes(file));
  assert.ok(direct.includes(path));
  const code = `const result = await tools.local_path({ path:${JSON.stringify(base)} });
    if (result.workingCopy || result.ref !== ${JSON.stringify(base)}) throw Error('wrong target');
    return result.path;`;
  assert.ok((await run("codemode", { code })).includes("材料 B"));
  await run("write", { path, content: "unsafe" }, true);
  for (const target of [`${path}#L1`, `${path}?diff`, "eevee:t-1", "note.txt"]) {
    await run("local_path", { path: target }, true);
  }
  config.update((current) => ({ ...current, toolPolicy: { router: { local_path: false } } }));
  await project.configApplied();
  const agent = await project.root.agent(BACKGROUND_CONTEXT);
  assert.ok(agent.tools.some((tool) => tool.name === "read"));
  for (const tools of [agent.tools, agent.callable])
    assert.ok(!tools.some((tool) => tool.name === "local_path"));
  await run("codemode", { code }, true);
});

test("workspace listings keep a canonical base in native and nested results", async (t) => {
  const { run } = await setup(t);
  const roots = await run("ls", { path: "eevee:" });
  assert.ok(roots.includes(base));
  assert.ok(roots.includes("材料 B"));
  const listing = await run("ls", { path: base });
  assert.ok(listing.includes(base));
  assert.match(listing, /note.txt/);
  const code = `
    const path = ${JSON.stringify(base)};
    const [ls, find, grep] = await Promise.all([
      tools.ls({path}), tools.find({path, pattern: '*.txt'}), tools.grep({path, pattern: 'target'})
    ]);
    if ([ls, find, grep].some(result => result.base !== path)) throw Error('wrong base');
    return [ls.entries, find.paths, grep.matches.map(m => m.path)];`;
  assert.equal((await run("codemode", { code })).match(/note\.txt/g)?.length, 3);
  assert.ok((await run("grep", { path, pattern: "target" })).includes(path));
  await run("find", { path: "eevee:", pattern: "*" }, true);
  await run("ls", { path: `${path}#L1` }, true);
});

test("workspace read, edit and write share the native guard through reorder but not rebind", async (t) => {
  const { run, file, dir, config, project } = await setup(t);
  const alias = join(dir, "alias", "note.txt");
  const [first, second] = config.current().workspaces;
  assert.ok(first && second);
  const line = await run("read", { path: `${path}#L2` });
  assert.match(line, /target/);
  assert.doesNotMatch(line, /second/);
  config.update((current) => ({ ...current, workspaces: [second, first] }));
  await project.configApplied();
  await run("write", { path: alias, content: "new\ntarget" });
  await writeFile(file, "external\ntarget");
  assert.match(await run("write", { path, content: "overwrite" }, true), /changed since your read/);
  const code = `return await tools.edit({path: ${JSON.stringify(path)}, edits: [{oldText:'target', newText:'done'}]})`;
  assert.ok((await run("codemode", { code })).includes(path));
  assert.equal(await readFile(file, "utf8"), "external\ndone");
  await run("write", { path, content: "edited" });
  config.update((current) => ({
    ...current,
    workspaces: [first, { ...second, path: join(dir, "alias"), binding: 2 }],
  }));
  await project.configApplied();
  for (const spelling of [alias, path]) {
    assert.match(
      await run("write", { path: spelling, content: "unsafe" }, true),
      /read the file first/,
    );
  }
  await run("read", { path: alias });
  assert.ok((await run("write", { path, content: "final" })).includes(path));
  assert.equal(await readFile(file, "utf8"), "final");
  assert.equal(await readFile(join(dir, "note.txt"), "utf8"), "first");
});

test("a Worker can discover a root and read a range in Code Mode before writing directly", async (t) => {
  const { project, faux, dir, file } = await setup(t);
  const code = `
    const roots = await tools.ls({path: 'eevee:'});
    if (!roots.entries.includes(${JSON.stringify(base)})) throw Error('missing second root');
    return await tools.read({path: ${JSON.stringify(`${path}#L2`)}});`;
  faux.setResponses([
    reply([call("codemode", { code })], { stopReason: "toolUse" }),
    reply([call("write", { path, content: "from worker" })], { stopReason: "toolUse" }),
    ...fauxResponses(() => reply("finished")),
  ]);
  const ticket = await startTicket(project, { title: "Edit B", prompt: `Open ${path}#L2` });
  await waitFor(() => isProjectQuiet(project), "workspace edit");
  const worker = await project.harness.conversation(
    workerConversationId(ticket.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(worker);
  const [read, write] = (await conversationEntries(worker))
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "toolResult");
  assert.ok(read && write);
  assert.equal(read.isError, false, messageText(read));
  assert.match(messageText(read), /target/);
  assert.doesNotMatch(messageText(read), /^second$/m);
  assert.equal(write.isError, false, messageText(write));
  assert.ok(messageText(write).includes(path));
  assert.equal(await readFile(file, "utf8"), "from worker");
  assert.equal(await readFile(join(dir, "note.txt"), "utf8"), "first");
});

test("workspace operations reject foreign, read-only and view references", async (t) => {
  const { run, dir, file } = await setup(t);
  const foreign = "eevee:p-0123456789/ws-2/note.txt";
  for (const name of ["read", "local_path", "ls"]) {
    assert.match(await run(name, { path: foreign }, true), /another project/);
  }
  await run("read", { path });
  await run("write", { path: foreign, content: "no" }, true);
  assert.equal(await readFile(file, "utf8"), "second\ntarget");
  for (const path of ["eevee:file/note.txt", "eevee:file/missing.txt", "eevee:t-1", "eevee:a-1"]) {
    await run("write", { path, content: "no" }, true);
  }
  for (const view of ["#L1", "?diff", "#section"]) {
    const result = await run(
      "edit",
      { path: path + view, edits: [{ oldText: "second", newText: "no" }] },
      true,
    );
    assert.ok(result.includes(path));
  }
  const created = "eevee:ws-2/sub/new.txt";
  await run("write", { path: created, content: "ok" });
  assert.equal(await readFile(join(dir, "材料 B", "sub", "new.txt"), "utf8"), "ok");
});
