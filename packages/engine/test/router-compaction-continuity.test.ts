import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { lastMessage, messageText, waitFor, withTestEngine } from "./helpers.ts";

test("Router keeps a proposal in the handoff and its approval and concurrent reply verbatim", async () => {
  const question = "怎么简化导出？";
  const proposal = "建议默认导出 CSV、保留列顺序、隐藏内部编号。PDF 暂缓。";
  const approval = "现在可以开始实施啦";
  const acknowledgment = "我先改导出格式。";
  const followUp = "暂缓的是哪项？";
  const summary = "用户想简化导出。我提议 CSV 为默认、按原顺序排列、不显示内部编号，先不做 PDF。";
  const foreground = Promise.withResolvers<void>();
  const background = Promise.withResolvers<void>();
  const requests: string[][] = [];
  const compactions: string[][] = [];
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const { id, workDir } = (await client.createProject({ workspaces: [dir] })).project;
      using lease = await engine.acquireProject(id);
      const { root, router } = lease.handle;
      await root.configure({ compaction: { keepRecentTokens: 1, backgroundTokens: 0 } }, context);
      await writeFile(join(workDir, "archive.txt"), "旧问题的答案");
      await router.send("查一下旧问题");
      await root.waitForIdle(context);
      await router.send(question);
      await root.waitForIdle(context);
      try {
        await router.send(approval);
        await waitFor(() => requests.at(-1)?.at(-1) === approval, "approval turn");
        const compacting = router.compact();
        await waitFor(() => compactions.length > 0, "summary request");
        foreground.resolve();
        await waitFor(
          async () =>
            (await root.context(context)).messages.some((m) => messageText(m) === acknowledgment),
          "reply during compaction",
        );
        background.resolve();
        assert.equal((await compacting).compacted, true);
      } finally {
        foreground.resolve();
        background.resolve();
      }
      await root.waitForIdle(context);
      await router.send(followUp);
      await root.waitForIdle(context);
      assert.equal(compactions.length, 1);
      const prefix = compactions[0] ?? [];
      assert.deepEqual(prefix.slice(-3, -1), [question, proposal]);
      assert.ok(prefix.some((text) => text.includes("旧问题的答案")));
      assert.ok(!prefix.join("\n").includes(approval));
      const resumed = requests.at(-1) ?? [];
      const handoff = resumed.findIndex((text) => text.includes(summary));
      assert.ok(handoff >= 0);
      assert.deepEqual(resumed.slice(handoff + 1), [approval, acknowledgment, followUp]);
      const transcript = resumed.join("\n");
      for (const text of [summary, approval, acknowledgment, followUp]) {
        assert.equal(transcript.indexOf(text), transcript.lastIndexOf(text), text);
      }
      assert.doesNotMatch(
        transcript,
        /<opening>|<directions>|<files>|archive\.txt|旧问题|怎么简化导出|建议默认导出/,
      );
    },
    {
      responseFactory: async (ctx) => {
        const last = lastMessage(ctx);
        const text = last && messageText(last);
        if (text?.startsWith("<compaction-request>")) {
          compactions.push(ctx.messages.map(messageText));
          await background.promise;
          return reply(summary);
        }
        requests.push(ctx.messages.map(messageText));
        if (text === "查一下旧问题")
          return reply(fauxToolCall("read", { path: "archive.txt" }), { stopReason: "toolUse" });
        if (text === question) return reply(proposal);
        if (text === approval) {
          await foreground.promise;
          return reply(acknowledgment);
        }
        return reply(text === followUp ? "PDF。" : "旧问题已解决。");
      },
    },
  );
});
