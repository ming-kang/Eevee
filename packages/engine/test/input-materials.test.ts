import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { assetUrl, extractContentText, formatEeveeRef, routerInputData } from "@eevee/protocol";
import { lastMessage, messageText, waitFor, withTempDir, withTestEngine } from "./helpers.ts";

test("open previews visible assets and creates independent path copies without touching originals", async () => {
  const zip = new Uint8Array([80, 75, 5, 6, ...new Array<number>(18).fill(0)]);
  const requests: ReturnType<typeof fauxToolCall>[] = [];
  const results: { text: string; error: boolean }[] = [];
  const workingCopies: string[] = [];
  await withTestEngine(
    async ({ client, engine, dir, home, url }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
      const otherProjectId = (await client.createProject({ workspaces: [dir] })).project.id;
      const upload = (name: string, body: Blob) =>
        client.uploadAsset(
          id,
          { name, requestId: crypto.randomUUID(), size: body.size, mimeType: body.type },
          body,
        );
      const archive = await upload("example.zip", new Blob([zip], { type: "application/zip" }));
      const notes = await upload(
        "notes.txt",
        new Blob(["BM: a line from notes"], { type: "text/plain" }),
      );
      const other = await upload("draft.txt", new Blob(["not submitted"], { type: "text/plain" }));
      const archiveRef = formatEeveeRef({ kind: "asset", assetId: archive.assetId });
      const notesRef = formatEeveeRef({ kind: "asset", projectId: id, assetId: notes.assetId });
      const otherRef = formatEeveeRef({ kind: "asset", assetId: other.assetId });
      const foreign = formatEeveeRef({
        kind: "asset",
        projectId: otherProjectId,
        assetId: notes.assetId,
      });
      const source = join(home, "projects", id, "assets", notes.assetId, "original");
      requests.push(
        fauxToolCall("open", { ref: archiveRef }),
        fauxToolCall("open", { ref: notesRef }),
        fauxToolCall("open", { ref: otherRef }),
        fauxToolCall("open", { ref: archiveRef, as: "path" }),
        fauxToolCall("open", { ref: otherRef, as: "path" }),
        fauxToolCall("codemode", {
          code: `const notes = await tools.open({ ref: '${notesRef}' });
          if(notes.text!=='BM: a line from notes'||notes.truncated)throw Error('invalid preview');
          const binary=await tools.open({ref:'${archiveRef}'});
          if(!binary.unavailable?.includes('cannot be previewed'))throw Error('expected no preview');
          const copy = await tools.open({ ref: '${notesRef}', as: 'path' });
          if (!copy.workingCopy || copy.ref !== '${notesRef}') throw Error('invalid copy');
          return copy.path;`,
        }),
        fauxToolCall("write", { path: source, content: "forbidden" }),
        fauxToolCall("open", { ref: foreign }),
        fauxToolCall("open", { ref: foreign, as: "path" }),
      );
      using lease = await engine.acquireProject(id);
      await client.sendRouterMessage(id, {
        text: "Inspect the originals",
        attachments: [archive, notes],
      });
      await lease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(results.length, 9);
      assert.equal(results[0]?.error, false);
      assert.match(results[0]?.text ?? "", /cannot be previewed/);
      assert.match(results[0]?.text ?? "", /as: "path"/);
      assert.doesNotMatch(results[0]?.text ?? "", /Working copy:/);
      assert.equal(results[1]?.error, false);
      assert.match(results[1]?.text ?? "", /a line from notes/);
      assert.equal(results[2]?.error, true);
      assert.match(results[2]?.text ?? "", /Input asset unavailable/);
      assert.equal(results[3]?.error, false);
      const archiveCopy = results[3]?.text.match(/Working copy: ([^\n]+)/)?.[1]?.trim();
      assert.ok(archiveCopy);
      workingCopies.push(archiveCopy);
      assert.equal(results[4]?.error, true);
      assert.match(results[4]?.text ?? "", /Input asset unavailable/);
      assert.equal(results[5]?.error, false);
      const lastLine = results[5]?.text.trim().split("\n").at(-1)?.trim() ?? "";
      const textCopy = lastLine.replace(/^"|"$/g, "");
      workingCopies.push(textCopy);
      assert.ok(textCopy !== source);
      assert.equal(await readFile(textCopy, "utf8"), "BM: a line from notes");
      assert.equal(results[6]?.error, true);
      assert.match(results[6]?.text ?? "", /read the file first/);
      assert.equal(await readFile(source, "utf8"), "BM: a line from notes");
      assert.deepEqual(new Uint8Array(await readFile(archiveCopy)), zip);
      await writeFile(archiveCopy, "replaced by a tool");
      const res = await fetch(url + assetUrl(id, archive.assetId));
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), zip);
      for (const index of [7, 8]) {
        assert.equal(results[index]?.error, true);
        assert.match(results[index]?.text ?? "", /another project/);
      }
      const { entries } = await client.listAgentEntries(id, { kind: "router" });
      assert.deepEqual(
        entries.flatMap((e) => routerInputData(e)?.attachments ?? []),
        [archive, notes],
      );
    },
    {
      userHomeDir: null,
      responseFactory: (ctx) => {
        const last = lastMessage(ctx);
        if (last?.role === "toolResult")
          results.push({ text: messageText(last), error: last.isError });
        const call = requests.shift();
        return call
          ? fauxAssistantMessage([call], { stopReason: "toolUse" })
          : fauxAssistantMessage("Finished");
      },
    },
  );
  for (const copy of workingCopies) await assert.rejects(readFile(copy), { code: "ENOENT" });
});

test("open and native read policies are independent and cannot be bypassed in Code Mode", async () => {
  const calls: ReturnType<typeof fauxToolCall>[] = [];
  const results: { error: boolean; text: string }[] = [];
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const wsDir = join(dir, "ws");
      await mkdir(wsDir);
      await writeFile(join(wsDir, "ref.txt"), "project ref body");
      const { project } = await client.createProject({
        workspaces: [wsDir],
        tools: { router: { open: false, read: true } },
      });
      const { id } = project;
      const rootKey = project.workspaces[0]?.key;
      assert.ok(rootKey);
      const workspaceRef = formatEeveeRef({
        kind: "file",
        workspace: rootKey,
        path: "ref.txt",
      });
      const body = new Blob([new Uint8Array([0, 1, 2])], { type: "application/octet-stream" });
      const file = await client.uploadAsset(
        id,
        { requestId: "binary", name: "test.bin", mimeType: body.type, size: body.size },
        body,
      );
      const ref = formatEeveeRef({ kind: "asset", assetId: file.assetId });
      const osPath = join(dir, "native.txt");
      await writeFile(osPath, "native secret content");
      using lease = await engine.acquireProject(id);
      const agentToolNames = async () =>
        (await lease.handle.root.agent(BACKGROUND_CONTEXT)).tools.map((tool) => tool.name);
      calls.push(
        fauxToolCall("open", { ref, as: "path" }),
        fauxToolCall("codemode", {
          code: `return await tools.open({ ref: ${JSON.stringify(ref)}, as: 'path' });`,
        }),
        fauxToolCall("read", { path: osPath }),
      );
      await client.sendRouterMessage(id, { text: "inspect", attachments: [file] });
      await lease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.deepEqual(
        results.map((item) => item.error),
        [true, true, false],
      );
      for (const result of results.slice(0, 2)) {
        assert.doesNotMatch(result.text, /Working copy:|eevee-asset-/);
      }
      assert.match(results[2]?.text ?? "", /native secret content/);
      const initialTools = await agentToolNames();
      assert.ok(initialTools.includes("read") && !initialTools.includes("open"));

      await client.updateProject(id, { tools: { router: { open: true, read: false } } });
      await lease.handle.configApplied();
      const switchedTools = await agentToolNames();
      assert.ok(switchedTools.includes("open") && !switchedTools.includes("read"));

      calls.push(
        fauxToolCall("open", { ref }),
        fauxToolCall("open", { ref, as: "path" }),
        fauxToolCall("open", { ref: workspaceRef }),
        fauxToolCall("read", { path: osPath }),
        fauxToolCall("codemode", {
          code: `return await tools.read({ path: ${JSON.stringify(osPath)} });`,
        }),
        fauxToolCall("codemode", {
          code: `const copy = await tools.open({ ref: ${JSON.stringify(ref)}, as: 'path' });\nreturn copy.path;`,
        }),
      );
      await client.sendRouterMessage(id, { text: "inspect again" });
      await lease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(results.length, 9);
      assert.deepEqual(
        results.map((item) => item.error),
        [true, true, false, false, false, false, true, true, false],
      );
      assert.match(results[3]?.text ?? "", /cannot be previewed/);
      assert.match(results[3]?.text ?? "", /as: "path"/);
      assert.doesNotMatch(results[3]?.text ?? "", /Working copy:/);
      assert.match(results[4]?.text ?? "", /Working copy:/);
      assert.match(results[5]?.text ?? "", /project ref body/);
      assert.doesNotMatch(results[6]?.text ?? "", /native secret content/);
      assert.doesNotMatch(results[7]?.text ?? "", /native secret content/);
      const scriptCopyLine = results[8]?.text.trim().split("\n").at(-1)?.trim() ?? "";
      const scriptCopy = scriptCopyLine.replace(/^"|"$/g, "");
      assert.deepEqual(new Uint8Array(await readFile(scriptCopy)), new Uint8Array([0, 1, 2]));
    },
    {
      responseFactory: (ctx) => {
        const last = lastMessage(ctx);
        if (last?.role === "toolResult")
          results.push({ error: last.isError, text: messageText(last) });
        const call = calls.shift();
        return call
          ? fauxAssistantMessage([call], { stopReason: "toolUse" })
          : fauxAssistantMessage("done");
      },
    },
  );
});

test("Router opens only assets already placed in the visible conversation", async () => {
  const hold = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const messages: string[] = [];
  let ref = "";
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
      using lease = await engine.acquireProject(id);
      const { root } = lease.handle;
      const body = new Blob(["visible only after placement"], { type: "text/plain" });
      const asset = await client.uploadAsset(
        id,
        { requestId: "test", name: "sample.txt", mimeType: body.type, size: body.size },
        body,
      );
      ref = formatEeveeRef({ kind: "asset", assetId: asset.assetId });
      await client.sendRouterMessage(id, { text: "wait" });
      await started.promise;
      try {
        const queued = await client.sendRouterMessage(id, {
          text: "withheld",
          attachments: [asset],
          mode: "followUp",
        });
        assert.ok(queued.submissionId);
        await client.withdrawRouterInput(id, queued.submissionId);
      } finally {
        hold.resolve();
      }
      await root.waitForIdle(BACKGROUND_CONTEXT);
      await client.sendRouterMessage(id, { text: "show", attachments: [asset] });
      await root.waitForIdle(BACKGROUND_CONTEXT);
      await root.reset(undefined, BACKGROUND_CONTEXT);
      await client.sendRouterMessage(id, { text: "after reset" });
      await root.waitForIdle(BACKGROUND_CONTEXT);
      assert.deepEqual(
        messages.map((text) => text.includes("visible only after placement")),
        [false, true, false],
      );
    },
    {
      userHomeDir: null,
      responseFactory: async (ctx) => {
        const last = lastMessage(ctx);
        if (last?.role === "toolResult") {
          messages.push(messageText(last));
          return fauxAssistantMessage("done");
        }
        if (last?.role !== "user") return fauxAssistantMessage("done");
        if (messageText(last).endsWith("wait")) {
          started.resolve();
          await hold.promise;
        }
        return fauxAssistantMessage([fauxToolCall("open", { ref })], { stopReason: "toolUse" });
      },
    },
  );
});

test("a very long single line keeps its original and lets the Router locate the omitted part", async () => {
  const text = `First paragraph ${"🌳".repeat(120_000)} last paragraph`;
  const seen: string[] = [];
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
      using lease = await engine.acquireProject(id);
      await client.sendRouterMessage(id, { text, requestId: "long-line" });
      await lease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
      const { entries } = await client.listAgentEntries(id, { kind: "router" });
      const input = entries.find((entry) => routerInputData(entry)?.requestId === "long-line");
      assert.equal(routerInputData(input)?.text, text);
      assert.ok(seen[0] && seen[0].length < 100_000);
      assert.match(seen[0], /First paragraph.*open eevee:input\/long-line.*last paragraph/s);
      assert.doesNotMatch(seen[0], /read eevee:input/);
      assert.ok(seen[1]?.includes(`eevee:m-${input?.id}`));
      assert.match(seen[1] ?? "", /First paragraph/);
    },
    {
      responseFactory: (context) => {
        const last = lastMessage(context);
        if (last) seen.push(messageText(last));
        return last?.role === "user"
          ? fauxAssistantMessage([fauxToolCall("open", { ref: "eevee:input/long-line" })], {
              stopReason: "toolUse",
            })
          : fauxAssistantMessage("done");
      },
    },
  );
});

test("long-input omissions use merged global and project Router tool settings", async () => {
  await withTestEngine(
    async ({ client, dir }) => {
      await client.patchSettings({ tools: { router: { open: false } } });
      const body = new Blob(["small note"], { type: "text/plain" });
      for (const [name, tools, historyAllowed] of [
        ["no-tools", { history: false, read: false }, false],
        ["history-only", { history: true, read: false }, true],
      ] as const) {
        const { project } = await client.createProject({
          workspaces: [dir],
          title: name,
          tools: { router: { ...tools } },
        });
        const asset = await client.uploadAsset(
          project.id,
          { requestId: `upload-${name}`, name: "note.txt", mimeType: body.type, size: body.size },
          body,
        );
        const requestId = `req-${name}`;
        await client.sendRouterMessage(project.id, {
          text: `BEGIN-${"🌳".repeat(120_000)}-END`,
          attachments: [asset],
          requestId,
        });
        await waitFor(
          async () => (await client.getProjectState(project.id)).router.activity === "idle",
          "Router idle",
        );
        const { entries } = await client.listAgentEntries(project.id, { kind: "router" });
        const input = entries.find((entry) => routerInputData(entry)?.requestId === requestId);
        const prepared = input?.model?.map((m) => extractContentText(m.content)).join("\n") ?? "";
        assert.ok(prepared.includes("BEGIN-") && prepared.includes("-END"));
        assert.match(prepared, /omitted/);
        if (historyAllowed) {
          assert.match(prepared, /use history/);
          assert.doesNotMatch(prepared, /\bopen\b|\bread\b/);
        } else {
          assert.doesNotMatch(prepared, /\bopen\b|\bhistory\b|\bread\b/);
        }
      }
    },
    { responseFactory: () => fauxAssistantMessage("done") },
  );
});

test("moving the home and rebuilding the index preserves a command, feedback, external paths and imported originals", async () => {
  await withTempDir(async (dir) => {
    const a = join(dir, "original");
    const b = join(dir, "moved");
    const ws = join(dir, "workspace");
    const big = join(dir, "same.zip");
    await mkdir(ws);
    await writeFile(big, Buffer.from([80, 75, 3, 4]));
    await truncate(big, 500_000_001);
    const options = { dir, userHomeDir: null, responseFactory: () => fauxAssistantMessage("done") };
    const raw = "/example check";
    const annotations = [{ excerpt: "Source excerpt", feedback: "Do not replace me" }];
    const original = new Blob(["archive bytes"], { type: "application/zip" });
    const { id, file, entryId } = await withTestEngine(
      async ({ client, engine }) => {
        const {
          project: { id },
        } = await client.createProject({ workspaces: [ws] });
        await mkdir(join(a, "prompts"), { recursive: true });
        await writeFile(join(a, "prompts", "example.md"), "Initial expansion $1");
        const file = await client.uploadAsset(
          id,
          { name: "same.zip", requestId: "zip", size: original.size, mimeType: original.type },
          original,
        );
        const { file: selected } = await client.listDirectories({
          path: big,
          mode: "files",
          inspect: true,
        });
        assert.ok(selected?.size && selected.modifiedAt);
        const local = {
          kind: "local" as const,
          name: selected.name,
          path: selected.path,
          size: selected.size,
          modifiedAt: selected.modifiedAt,
        };
        using lease = await engine.acquireProject(id);
        await client.sendRouterMessage(id, {
          text: raw,
          annotations,
          attachments: [file, local],
          requestId: "original",
        });
        await lease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
        const { entries } = await client.listAgentEntries(id, { kind: "router" });
        const entry = entries.find((e) => routerInputData(e)?.text === raw);
        assert.ok(entry);
        const entryId = entry.id;
        assert.deepEqual(routerInputData(entry)?.attachments, [file, local]);
        assert.match(JSON.stringify(entry.model), /Initial expansion check/);
        assert.ok(JSON.stringify(entry.model).length < 100_000);
        await client.markRouterMessage(id, { entryId, text: "Keep for review" });
        assert.equal(
          (await client.getRouterTree(id, { marked: true, query: raw })).rows[0]?.entryId,
          entryId,
        );
        assert.deepEqual(await readdir(join(a, "projects", id, "assets")), [file.assetId]);
        return { id, file, entryId };
      },
      { ...options, dataDir: a },
    );
    await rename(a, b);
    await rm(big);
    await rm(join(b, "projects", id, "router-index.sqlite"));
    await writeFile(join(b, "prompts", "example.md"), "Revised template");
    await withTestEngine(
      async ({ client, url }) => {
        const { entries } = await client.listAgentEntries(id, { kind: "router" });
        const saved = entries.find((e) => e.id === entryId);
        const input = routerInputData(saved);
        assert.equal(input?.text, raw);
        assert.deepEqual(input.annotations, annotations);
        assert.equal(input.attachments?.[1]?.kind, "local");
        assert.match(JSON.stringify(saved?.model), /Initial expansion check/);
        for (const query of [raw, "Do not replace me", "same.zip"]) {
          const result = await client.getRouterTree(id, { marked: true, query });
          assert.equal(result.rows[0]?.entryId, entryId);
        }
        assert.equal(
          (await client.getRouterTree(id, { source: "user", query: "Initial expansion" })).rows
            .length,
          0,
        );
        assert.equal(
          await (await fetch(url + assetUrl(id, file.assetId))).text(),
          await original.text(),
        );
      },
      { ...options, dataDir: b },
    );
  });
});
