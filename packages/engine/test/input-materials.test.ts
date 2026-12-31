import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { assetUrl, routerInputData } from "@eevee/protocol";
import { lastMessage, messageText, withTempDir, withTestEngine } from "./helpers.ts";

test("Router can read bound originals but binary tools get a disposable copy", async () => {
  const zip = new Uint8Array([80, 75, 5, 6, ...new Array<number>(18).fill(0)]);
  const requests: ReturnType<typeof fauxToolCall>[] = [];
  const results: string[] = [];
  let copy = "";
  await withTestEngine(
    async ({ client, engine, dir, url }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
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
      const archiveRef = `eevee:${archive.assetId}`;
      const notesRef = `eevee:${id}/${notes.assetId}`;
      const foreign = `eevee:p-0000000001/${notes.assetId}`;
      const source = join(dir, "home", "projects", id, "assets", notes.assetId, "original");
      requests.push(
        ...[archive, notes, other].map((asset) =>
          fauxToolCall("read", { path: `eevee:${asset.assetId}` }),
        ),
        fauxToolCall("local_path", { path: archiveRef }),
        fauxToolCall("local_path", { path: `eevee:${other.assetId}` }),
        fauxToolCall("codemode", {
          code: `const copy = await tools.local_path({path: '${notesRef}'});
          if (!copy.workingCopy || copy.ref !== '${notesRef}') throw Error('invalid copy');
          return copy.path;`,
        }),
        fauxToolCall("write", { path: source, content: "forbidden" }),
        fauxToolCall("read", { path: foreign }),
        fauxToolCall("local_path", { path: foreign }),
      );
      using lease = await engine.acquireProject(id);
      await client.sendRouterMessage(id, {
        text: "Inspect the originals",
        attachments: [archive, notes],
      });
      await lease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(results.length, 9);
      for (const result of results.slice(7)) assert.match(result, /another project/);
      assert.match(results[0] ?? "", /local_path/);
      assert.doesNotMatch(results[0] ?? "", /Working copy:/);
      assert.ok(results[3]?.includes(archiveRef));
      const match = results[3]?.match(/Working copy: (.+)/);
      assert.ok(match?.[1], results[3]);
      assert.match(results[4] ?? "", /Input asset unavailable/);
      const textCopy = results[5]?.trim().split("\n").at(-1);
      assert.ok(textCopy);
      assert.notEqual(textCopy, source);
      assert.equal(await readFile(textCopy, "utf8"), "BM: a line from notes");
      assert.match(results[6] ?? "", /read the file first/);
      assert.equal(await readFile(source, "utf8"), "BM: a line from notes");
      copy = match[1];
      assert.deepEqual(new Uint8Array(await readFile(copy)), zip);
      await writeFile(copy, "replaced by a tool");
      const res = await fetch(url + assetUrl(id, archive.assetId));
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), zip);
      assert.match(results[1] ?? "", /a line from notes/);
      assert.doesNotMatch(results[2] ?? "", /not submitted/);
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
        if (last?.role === "toolResult") results.push(messageText(last));
        const call = requests.shift();
        return call
          ? fauxAssistantMessage([call], { stopReason: "toolUse" })
          : fauxAssistantMessage("Finished");
      },
    },
  );
  await assert.rejects(readFile(copy), { code: "ENOENT" });
});

test("disabled attachment tools cannot be recovered through Code Mode or binary preview hints", async () => {
  const calls: ReturnType<typeof fauxToolCall>[] = [];
  const results: { error: boolean; text: string }[] = [];
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const {
        project: { id },
      } = await client.createProject({
        workspaces: [dir],
        tools: { router: { local_path: false } },
      });
      const body = new Blob([new Uint8Array([0, 1, 2])], { type: "application/octet-stream" });
      const file = await client.uploadAsset(
        id,
        { requestId: "binary", name: "test.bin", mimeType: body.type, size: body.size },
        body,
      );
      const path = `eevee:${file.assetId}`;
      const direct = () => fauxToolCall("local_path", { path });
      const script = () =>
        fauxToolCall("codemode", { code: `return await tools.local_path({path:'${path}'})` });
      using project = await engine.acquireProject(id);
      calls.push(fauxToolCall("read", { path }), direct(), script());
      await client.sendRouterMessage(id, { text: "inspect", attachments: [file] });
      await project.handle.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.match(results[0]?.text ?? "", /cannot be previewed/);
      assert.doesNotMatch(results[0]?.text ?? "", /local_path|Working copy/);
      await client.updateProject(id, { tools: { router: { read: false, local_path: true } } });
      await project.handle.configApplied();
      calls.push(direct(), script());
      await client.sendRouterMessage(id, { text: "inspect again" });
      await project.handle.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.deepEqual(
        results.map((item) => item.error),
        [false, true, true, true, true],
      );
      for (const result of results.slice(1))
        assert.doesNotMatch(result.text, /Working copy:|eevee-asset-/);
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

test("Router reads only assets already placed in the visible conversation", async () => {
  const hold = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const messages: string[] = [];
  let path = "";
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
      path = `eevee:${asset.assetId}`;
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
        return fauxAssistantMessage([fauxToolCall("read", { path })], { stopReason: "toolUse" });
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
      assert.match(seen[0], /First paragraph.*eevee:input\/long-line.*last paragraph/s);
      assert.ok(seen[1]?.includes(`eevee:m-${input?.id}`));
      assert.match(seen[1] ?? "", /First paragraph/);
    },
    {
      responseFactory: (context) => {
        const last = lastMessage(context);
        if (last) seen.push(messageText(last));
        return last?.role === "user"
          ? fauxAssistantMessage([fauxToolCall("read", { path: "eevee:input/long-line" })], {
              stopReason: "toolUse",
            })
          : fauxAssistantMessage("done");
      },
    },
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
