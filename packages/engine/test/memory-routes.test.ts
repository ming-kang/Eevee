import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { EeveeClient } from "@eevee/protocol/client";
import { startForegroundEngine } from "../src/index.ts";

const MODEL_ID = "faux-1";

test("a Router turn reads as one memory line, opens as its calls and is searchable by tool", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-memory-routes-"));
  try {
    const ws = join(dir, "workspace");
    await mkdir(ws, { recursive: true });
    await writeFile(join(ws, "notes.md"), "Storage: SQLite WAL\nSECRET-BODY line\n");
    const faux = fauxProvider({ models: [{ id: MODEL_ID, contextWindow: 1_000_000 }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            { type: "text", text: "Checking the notes." },
            fauxToolCall("read", { path: "notes.md" }),
            fauxToolCall("read", { path: "missing.md" }),
          ],
          { stopReason: "toolUse" },
        ),
      () => fauxAssistantMessage("The notes pick SQLite WAL."),
    ]);
    const foreground = await startForegroundEngine({
      dataDir: join(dir, "home"),
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });
    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const projectId = (await client.createProject({ workspaces: [ws], title: "Turns" })).project
        .id;
      const handle = await foreground.engine.openProject(projectId);
      await client.sendRouterMessage(projectId, { text: "What do the notes say about notes?" });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      const forest = await client.getProjectMemoryForest(projectId);
      assert.deepEqual(
        forest.recent.map(({ label, leafKind }) => [label, leafKind]),
        [
          ["0+1", "user"],
          ["1+1", "assistant"],
          ["2+1", "assistant"],
        ],
      );
      const turnLine = forest.recent[1]?.text ?? "";
      assert.match(turnLine, /^Checking the notes\.; read notes\.md; read missing\.md \(error\)/);
      assert.doesNotMatch(turnLine, /SECRET-BODY/, "a turn's line leaves file contents out");
      assert.match(turnLine, /read missing\.md \(error\): error tool_error: ENOENT/);
      assert.doesNotMatch(turnLine, /<harness>/);

      const turn = (await client.getProjectMemorySpan(projectId, "1+1")).span;
      assert.equal(turn.fullText, "Checking the notes.");
      assert.deepEqual(
        turn.calls?.map(({ tool, args, status }) => [tool, args, status]),
        [
          ["read", { path: "notes.md" }, "done"],
          ["read", { path: "missing.md" }, "failed"],
        ],
      );
      assert.match(turn.calls?.[0]?.output ?? "", /SECRET-BODY/);
      assert.match(turn.calls?.[1]?.output ?? "", /missing\.md/);
      const reply = (await client.getProjectMemorySpan(projectId, "2+1")).span;
      assert.equal(reply.fullText, "The notes pick SQLite WAL.");
      assert.equal(reply.calls, undefined);

      const body = await client.searchProjectMemory(projectId, "SECRET-BODY");
      assert.equal(body.order, "relevance");
      assert.deepEqual(
        body.hits.map(({ id, kind }) => [id, kind]),
        [[1, "assistant"]],
      );
      assert.deepEqual(
        body.hits[0]?.matches.map(({ tool, field }) => [tool, field]),
        [["read", "output"]],
      );
      assert.equal(
        (await client.searchProjectMemory(projectId, "SECRET-BODY", { tool: "bash" })).hits.length,
        0,
      );
      assert.equal(
        (await client.searchProjectMemory(projectId, "SECRET-BODY", { tool: "read" })).hits.length,
        1,
      );

      const first = await client.searchProjectMemory(projectId, "notes", { limit: 1 });
      assert.equal(first.hits.length, 1);
      assert.equal(first.more, true);
      assert.equal(first.nextOffset, 1);
      assert.equal(first.snapshot, 3);
      const second = await client.searchProjectMemory(projectId, "notes", {
        limit: 1,
        snapshot: first.snapshot,
        offset: first.nextOffset,
      });
      assert.equal(second.hits.length, 1);
      assert.notEqual(second.hits[0]?.id, first.hits[0]?.id);

      const recent = await client.searchProjectMemory(projectId, "notes", {
        order: "recent",
        limit: 1,
      });
      assert.equal(recent.order, "recent");
      assert.deepEqual(
        recent.hits.map(({ id }) => id),
        [2],
      );
      assert.equal(recent.nextBefore, 2);
    } finally {
      await foreground.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a long write and a failing command keep their status in memory, and the Router finds the real error in the middle of the log", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-memory-status-"));
  try {
    const ws = join(dir, "workspace");
    await mkdir(ws, { recursive: true });
    const content = "export const value = 1;\n".repeat(900);
    const script = [
      "const pattern='TS2322';",
      "for(let i=0;i<120;i++)console.log('build step '+i+' ok');",
      "console.log('src/api.ts(3,1): error '+pattern+': Type string is not assignable to type number.');",
      "for(let i=120;i<240;i++)console.log('build step '+i+' ok');",
      "process.exit(2);",
    ].join("");
    const command = `node -e "${script}"`;
    const seen: string[] = [];
    const lastToolText = (messages: readonly { role: string; content?: unknown }[]) => {
      const last = messages.at(-1) as { role: string; content: { type: string; text?: string }[] };
      return last.role === "toolResult" ? last.content.map((part) => part.text ?? "").join("") : "";
    };
    const faux = fauxProvider({ models: [{ id: MODEL_ID, contextWindow: 1_000_000 }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            { type: "text", text: "Writing the config, then type-checking." },
            fauxToolCall("write", { path: "big.ts", content }),
            fauxToolCall("bash", { command }),
          ],
          { stopReason: "toolUse" },
        ),
      () => fauxAssistantMessage("The type check failed."),
      () =>
        fauxAssistantMessage([fauxToolCall("memory", { action: "search", query: "TS2322" })], {
          stopReason: "toolUse",
        }),
      (context) => {
        const found = lastToolText(context.messages);
        seen.push(found);
        const hint = /zoom id=(\d+) call=(\d+) field=(\w+) offset=(\d+) length=(\d+)/.exec(found);
        return fauxAssistantMessage(
          [
            fauxToolCall("memory", { action: "zoom", id: Number(hint?.[1] ?? 0) }),
            fauxToolCall("memory", {
              action: "zoom",
              id: Number(hint?.[1] ?? 0),
              call: Number(hint?.[2] ?? 1),
              field: hint?.[3] ?? "output",
              offset: Number(hint?.[4] ?? 0),
              length: Number(hint?.[5] ?? 512),
            }),
          ],
          { stopReason: "toolUse" },
        );
      },
      (context) => {
        const results = context.messages
          .filter((message) => message.role === "toolResult" && message.toolName === "memory")
          .slice(-2);
        for (const result of results) seen.push(lastToolText([result]));
        return fauxAssistantMessage("Found the real error.");
      },
    ]);
    const foreground = await startForegroundEngine({
      dataDir: join(dir, "home"),
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });
    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const projectId = (await client.createProject({ workspaces: [ws], title: "Status" })).project
        .id;
      const handle = await foreground.engine.openProject(projectId);
      await client.sendRouterMessage(projectId, { text: "Write big.ts and type-check it." });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      const forest = await client.getProjectMemoryForest(projectId);
      const line = forest.recent[1]?.text ?? "";
      assert.match(line, /^Writing the config, then type-checking\.; write big\.ts/);
      assert.match(line, /bash .*exit 2/);
      assert.doesNotMatch(line, /export const value/, "the written body stays out of the line");
      const turn = (await client.getProjectMemorySpan(projectId, "1+1")).span;
      assert.deepEqual(
        turn.calls?.map(({ tool, status }) => [tool, status]),
        [
          ["write", "done"],
          ["bash", "failed"],
        ],
      );

      await client.sendRouterMessage(projectId, { text: "What failed in the type check?" });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      const [search, overview, opened] = seen;
      assert.ok(search && overview && opened, JSON.stringify(seen));
      const firstHit = search.split("\n").slice(0, 2).join("\n");
      assert.match(firstHit, /^1\+1\|assistant/);
      const hint = /zoom id=1 call=2 field=output offset=(\d+) length=512/.exec(firstHit);
      assert.ok(hint, `the best hit opens the command's output, not its arguments:\n${search}`);
      assert.ok(Number(hint[1]) > 1_000, "the hint lands in the middle of the log");

      assert.match(
        overview,
        /\ncalls:\n1\. write \{"path":"big\.ts","content":"export const value[^\n]*… → done · output \d+ chars · arguments \d{5} chars\n2\. bash \{"command":[^\n]* → failed \(exit 2\) · output \d+ chars/,
      );
      assert.ok(overview.length < 1_500, "the overview is not drowned by the written body");
      assert.match(
        opened,
        /call 2 bash output → failed \(exit 2\) \(chars \d+\.\.\d+ of \d+; zoom again/,
      );
      assert.match(opened, /src\/api\.ts\(3,1\): error TS2322/);
    } finally {
      await foreground.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
