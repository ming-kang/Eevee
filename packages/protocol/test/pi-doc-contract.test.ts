import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import {
  AgentDoc,
  type ConversationId,
  ConversationTranscript,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  InboxDoc,
  LiveDoc,
  MemoryStorage,
  ToolResultEntry,
  UsageDoc,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { contextTokensOfMessages, messageTotalTokens } from "../src/context-budget.ts";
import {
  agentStateOf,
  inboxStateOf,
  liveStateOf,
  partialTextOf,
  selectQueuedInputs,
} from "../src/conversation-view.ts";

const CTX = BACKGROUND_CONTEXT;

test("real Harness wire docs expose LiveState, AgentState, InboxState and UsageState shapes", async () => {
  let release: (() => void) | undefined;
  let liveDuringTool: Record<string, unknown> | undefined;
  let conversationId: ConversationId | undefined;
  let harnessRef: Harness | undefined;
  const faux = fauxProvider({ models: [{ id: "contract-model" }] });
  faux.setResponses([
    async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return fauxAssistantMessage([fauxToolCall("contract_tool", {})], {
        stopReason: "toolUse",
      });
    },
    fauxAssistantMessage("final answer"),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const extension = defineExtension({
    name: "contract-extension",
    tools: [
      defineTool({
        name: "contract_tool",
        description: "Returns contract output with a warning diagnostic.",
        parameters: obj({}),
        execute: async () => {
          if (harnessRef && conversationId !== undefined) {
            liveDuringTool = JSON.parse(
              JSON.stringify(await harnessRef.snapshot(LiveDoc, conversationId, CTX)),
            );
          }
          return {
            output: [{ type: "text" as const, text: "tool body" }],
            details: { answer: 42 },
            diagnostics: [{ severity: "warn" as const, message: "be careful", code: "care" }],
          };
        },
      }),
    ],
  });
  registry.install(extension);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, CTX);
  harnessRef = harness;
  try {
    const conversation = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: faux.provider.id, modelId: "contract-model" },
          extensions: [extension],
        },
      },
      CTX,
    );
    conversationId = conversation.id;
    const watch = await conversation.watch(CTX);
    try {
      let latestView = watch.value;
      watch.start(async (call) => {
        if (call.kind === "value") latestView = call.value;
      });

      const submission = await conversation.submit(
        { type: "input", content: "start contract" },
        CTX,
      );
      for (let i = 0; i < 200 && !release; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.ok(release, "faux model started the held response");

      const wireLive = JSON.parse(
        JSON.stringify(await harness.snapshot(LiveDoc, conversation.id, CTX)),
      );
      const live = liveStateOf({ docs: { "pi.live": wireLive } });
      assert.ok(live);
      assert.ok(live.run);
      assert.equal(typeof live.run.taskId, "number");
      assert.ok(Array.isArray(live.run.inputs));
      assert.equal(typeof live.run.turns, "number");
      assert.equal(typeof live.generation?.attempt, "number");
      assert.equal(partialTextOf(live), "");

      const agent = agentStateOf({
        docs: { "pi.agent": await harness.snapshot(AgentDoc, conversation.id, CTX) },
      });
      assert.equal(agent.model?.modelId, "contract-model");
      assert.equal(agent.model?.provider, faux.provider.id);
      const inboxDoc = await harness.snapshot(InboxDoc, conversation.id, CTX);
      assert.ok(inboxDoc && Array.isArray(inboxDoc.items));
      assert.equal(inboxStateOf({ docs: { "pi.inbox": inboxDoc } }), inboxDoc);

      release?.();
      await submission.wait(CTX);
      await conversation.waitForIdle(CTX);
      for (let i = 0; i < 50 && !liveDuringTool; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }

      assert.ok(liveDuringTool, "captured pi.live while the tool task was running");
      const toolLive = liveStateOf({ docs: { "pi.live": liveDuringTool } });
      const slot = toolLive?.tools?.[0];
      assert.ok(slot);
      assert.equal(slot.name, "contract_tool");
      assert.equal(typeof slot.callId, "string");

      const settledView = JSON.parse(JSON.stringify(latestView));
      const settledLive = liveStateOf(settledView);
      assert.equal(settledLive?.run, undefined);
      assert.equal(settledLive?.generation, undefined);
      assert.equal(settledLive?.tools, undefined);

      const usage = JSON.parse(
        JSON.stringify(await harness.snapshot(UsageDoc, conversation.id, CTX)),
      ) as { models: Record<string, { totalTokens?: number }>; tools: Record<string, unknown> };
      assert.ok(usage && typeof usage.models === "object" && usage.models !== null);
      const modelUsage = usage.models[`${faux.provider.id}/contract-model`];
      assert.ok(modelUsage);
      assert.ok((modelUsage.totalTokens ?? 0) > 0);

      const entriesPage = await conversation.entries({ order: "ascending" }, 50, undefined, CTX);
      const toolEntry = entriesPage.items.find((entry) => ToolResultEntry.is(entry));
      assert.ok(toolEntry && ToolResultEntry.is(toolEntry));
      assert.deepEqual(toolEntry.data.diagnostics, [
        { severity: "warn", message: "be careful", code: "care" },
      ]);
      const resultMessage = toolEntry.model?.[0];
      assert.equal(resultMessage?.role, "toolResult");
      if (resultMessage?.role === "toolResult") {
        assert.equal(typeof resultMessage.durationMs, "number");
        assert.deepEqual(resultMessage.details, { answer: 42 });
        const tail = resultMessage.content.at(-1) as { text: string };
        assert.equal(tail.text.includes("be careful"), true);
      }

      const transcript = new ConversationTranscript(async () => ({ items: [] }));
      const merged = transcript.merge(settledView);
      assert.deepEqual(
        merged.items.flatMap((item) => (item.kind === "entry" ? [Number(item.entry.id)] : [])),
        entriesPage.items.map((item) => Number(item.id)),
      );
      assert.deepEqual(transcript.resume, {
        from: Number(entriesPage.items.at(-1)?.id) + 1,
      });
      assert.equal(selectQueuedInputs(inboxStateOf(settledView)).length, 0);
    } finally {
      await watch.stop();
    }
  } finally {
    await harness.close(CTX);
  }
});

test("context token helpers delegate to pi-ai estimate utilities", () => {
  const messages = [
    { role: "user", content: "hello world", timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      api: "faux",
      provider: "faux",
      model: "m",
      usage: {
        input: 100,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 110,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 2,
    },
    { role: "user", content: "abcd", timestamp: 3 },
  ] as unknown as Message[];
  assert.equal(contextTokensOfMessages(messages), 110 + 2);
  assert.equal(messageTotalTokens({ totalTokens: 50 }), 50);
  assert.equal(messageTotalTokens({ totalTokens: 0, input: 3, output: 4 }), 7);
  assert.equal(messageTotalTokens({ input: 0, output: 0 }), undefined);
  assert.equal(messageTotalTokens(undefined), undefined);
});
