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
const ref = "eevee:ws-2/note.txt";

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

test("open resolves live paths; previews and paths do not grant permission to overwrite", async (t) => {
  const { run, file, project, config } = await setup(t);
  const direct = await run("open", { ref, as: "path" });
  assert.ok(direct.includes(file) && direct.includes(ref), direct);
  const code = `const result = await tools.open({ ref:${JSON.stringify(base)},as:"path" });
    if (result.workingCopy || result.ref !== ${JSON.stringify(base)}) throw Error('wrong target');
    return result.path;`;
  assert.ok((await run("codemode", { code })).includes("材料 B"));
  assert.match(await run("write", { path: file, content: "unsafe" }, true), /read the file first/);
  const line = await run("open", { ref: `${ref}#L2` });
  assert.match(line, /target/);
  assert.doesNotMatch(line, /^second$/m);
  assert.match(await run("write", { path: file, content: "unsafe" }, true), /read the file first/);
  for (const target of [
    `${ref}#L1`,
    `${ref}?diff`,
    "eevee:t-1",
    "note.txt",
    "eevee:work/no-such-file",
  ]) {
    await run("open", { ref: target, as: "path" }, true);
  }
  await run("open", { ref, as: "path", limit: 1 }, true);
  assert.equal(await readFile(file, "utf8"), "second\ntarget");
  config.update((current) => ({ ...current, toolPolicy: { router: { open: false } } }));
  await project.configApplied();
  const agent = await project.root.agent(BACKGROUND_CONTEXT);
  for (const tools of [agent.tools, agent.callable]) {
    assert.ok(tools.some((tool) => tool.name === "read"));
    assert.ok(!tools.some((tool) => tool.name === "open"));
  }
  await run("codemode", { code }, true);
});

test("open lists project directories and file tools take local paths directly", async (t) => {
  const { run, dir, workDir } = await setup(t);
  await writeFile(join(workDir, "note.txt"), "project");
  assert.match(await run("read", { path: "note.txt" }), /project/);
  assert.match(await run("open", { ref: "eevee:work/note.txt" }), /project/);
  assert.match(await run("open", { ref: "eevee:ws-1/note.txt" }), /first/);
  const listing = await run("open", { ref: base });
  assert.ok(listing.includes(base) && listing.includes("note.txt"));
  const code = `
   const ref=${JSON.stringify(base)};
   const {path}=await tools.open({ref,as:"path"});
   const dir=await tools.open({ref});
   if(dir.ref!==ref||dir.truncated) throw Error("wrong directory");
   const [ls,find,grep]=await Promise.all([tools.ls({path}),tools.find({path,pattern:"*.txt"}),tools.grep({path,pattern:"target"})]);
   return [dir.entries, ls.entries,find.paths,grep.matches.map(m=>m.path)];
 `;
  assert.equal((await run("codemode", { code })).match(/note\.txt/g)?.length, 4);
  assert.match(await run("grep", { path: join(dir, "材料 B"), pattern: "target" }), /note\.txt/);
  for (const name of ["read", "ls", "find", "grep"]) {
    const extra: Record<string, string> =
      name === "find" || name === "grep" ? { pattern: "target" } : {};
    await run(name, { path: name === "read" ? ref : base, ...extra }, true);
  }
  const foreign = "eevee:p-0123456789/ws-2/note.txt";
  for (const as of ["content", "path"])
    assert.match(await run("open", { ref: foreign, as }, true), /another project/);
  await run("open", { ref: base, offset: 2 }, true);
});

test("Code Mode can resume text pages without treating clipped file data as complete", async (t) => {
  const { run, file } = await setup(t);
  await writeFile(file, Array.from({ length: 3000 }, (_, i) => String(i + 1)).join("\n"));
  const code = `
    let next = {ref: "${ref}"}, pages = 0;
    const lines = [];
    while (next && pages++ < 5) {
      const part = await tools.open(next);
      if (part.truncated !== !!part.next) throw Error("missing cursor");
      lines.push(...part.text.split("\\n"));
      next = part.next;
    }
    if (pages < 2 || lines.length !== 3000 || lines.some((s,i) => s !== String(i+1))) throw Error("gap");

    const line = await tools.open({ref: "${ref}#L3"});
    if (line.text !== "3" || line.next || line.truncated) throw Error("wrong line");
    const range = await tools.open({ref: "${ref}#L500-L2600"});
    const rest = await tools.open(range.next);
    if (rest.truncated || !rest.text.endsWith("\\n2600")) throw Error("lost range end");

    const page = await tools.open({ref: "${ref}", offset: 10, limit: 2});
    if (page.text !== "10\\n11" || page.next.offset !== 12 || page.next.ref !== "${ref}") throw Error("wrong page");
    return "complete";
  `;
  assert.match(await run("codemode", { code }), /complete/);
  await writeFile(file, "a".repeat(60_000));
  const long = `
    const page = await tools.open({ref: "${ref}"});
    if (!page.truncated || page.next || page.text.length !== 51200) throw Error("invalid long line");
    return page.notice;
  `;
  const result = await run("codemode", { code: long });
  assert.match(result, /exceeds/);
  assert.doesNotMatch(result, /Use bash/);
});

test("a long native line does not prescribe a disabled shell", async (t) => {
  const { file, run, config, project } = await setup(t);
  config.update((c) => ({ ...c, toolPolicy: { router: { bash: false, powershell: false } } }));
  await project.configApplied();
  await writeFile(file, "a".repeat(60_000));
  const result = await run("read", { path: file });
  assert.match(result, /exceeds/);
  assert.doesNotMatch(result, /Use bash/);
});

test("disabled read leaves create and tracked writes available without invalid recovery suggestions", async (t) => {
  const { run, config, project, file, workDir } = await setup(t);
  config.update((c) => ({ ...c, toolPolicy: { router: { read: false, grep: true } } }));
  await project.configApplied();
  await writeFile(file, "target".repeat(500));
  const grep = await run("grep", { path: file, pattern: "target" });
  assert.match(grep, /truncated/);
  assert.doesNotMatch(grep, /Use read/);
  await run("open", { ref });
  const error = await run("write", { path: file, content: "unsafe" }, true);
  assert.doesNotMatch(error, /read the file first/);
  assert.match(error, /read.*disabled|no verified version/i);
  assert.doesNotMatch(
    (await project.root.agent(BACKGROUND_CONTEXT)).tools.find((t) => t.name === "write")
      ?.description ?? "",
    /reread/,
  );
  await run("write", { path: "demo", content: "a" });
  await run("write", { path: "demo", content: "b" });
  const path = join(workDir, "demo");
  await writeFile(path, "external");
  const stale = await run("write", { path, content: "unsafe" }, true);
  assert.match(stale, /changed.*merge/i);
  assert.doesNotMatch(stale, /read it again/i);
  assert.equal(await readFile(path, "utf8"), "external");
});

test("native read, edit and write share the same guard through reorder but not rebind", async (t) => {
  const { run, file, dir, config, project } = await setup(t);
  const alias = join(dir, "alias", "note.txt");
  const [first, second] = config.current().workspaces;
  assert.ok(first && second);
  assert.match(await run("read", { path: file, offset: 2 }), /target/);
  config.update((current) => ({ ...current, workspaces: [second, first] }));
  await project.configApplied();
  await run("write", { path: alias, content: "new\ntarget" });
  await writeFile(file, "external\ntarget");
  assert.match(
    await run("write", { path: file, content: "overwrite" }, true),
    /changed since your read/,
  );
  const code = `return await tools.edit({path:${JSON.stringify(file)},edits:[{oldText:"target",newText:"done"}]})`;
  await run("codemode", { code });
  assert.equal(await readFile(file, "utf8"), "external\ndone");
  await run("write", { path: file, content: "edited" });
  config.update((current) => ({
    ...current,
    workspaces: [first, { ...second, path: join(dir, "alias"), binding: 2 }],
  }));
  await project.configApplied();
  for (const path of [alias, file])
    assert.match(await run("write", { path, content: "unsafe" }, true), /read the file first/);
  await run("read", { path: alias });
  await run("write", { path: file, content: "final" });
  assert.equal(await readFile(file, "utf8"), "final");
  assert.equal(await readFile(join(dir, "note.txt"), "utf8"), "first");
});

test("a Worker can resolve a file, read natively in Code Mode and write directly", async (t) => {
  const { project, faux, dir, file } = await setup(t);
  const code = `const {path}=await tools.open({ref:${JSON.stringify(ref)},as:"path"});
 return await tools.read({path,offset:2,limit:1})`;
  faux.setResponses([
    reply([call("codemode", { code })], { stopReason: "toolUse" }),
    reply([call("write", { path: file, content: "from worker" })], { stopReason: "toolUse" }),
    ...fauxResponses(() => reply("finished")),
  ]);
  const ticket = await startTicket(project, { title: "Edit B", prompt: `Open ${ref}#L2` });
  await waitFor(() => isProjectQuiet(project), "native edit");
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
  assert.equal(await readFile(file, "utf8"), "from worker");
  assert.equal(await readFile(join(dir, "note.txt"), "utf8"), "first");
});
