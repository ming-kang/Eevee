import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Context, Models } from "@earendil-works/pi-ai";
import { builtinModels, getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { createRegistry, Harness, LiveDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { extractPublicSummary, PUBLIC_SUMMARY_MARKER } from "@eevee/protocol";
import { guardRequestWindow } from "../src/request-window.ts";

const model = { ...getBuiltinModel("openai", "gpt-4.1"), baseUrl: "http://127.0.0.1:1" };
const input: Context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };
const created = { type: "response.created", response: { id: "resp_1" } };
const reasoning = { id: "rs_1", type: "reasoning" };
const added = { type: "response.output_item.added", output_index: 0, item: reasoning };
const ref = { output_index: 0, item_id: reasoning.id, summary_index: 0 };
const delta = { ...ref, type: "response.reasoning_summary_text.delta", delta: "Checking" };
const part = { type: "summary_text", text: "Checking" };
const partDone = { ...ref, type: "response.reasoning_summary_part.done", part };
const item = { ...reasoning, summary: [part] };
const done = { type: "response.output_item.done", output_index: 0, item };
const completed = {
  type: "response.completed",
  response: { id: "resp_1", status: "completed", output: [item] },
};
const valid = [created, added, delta, partDone, done, completed];

function local(events: unknown[]) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return {
    apiKey: "synthetic",
    fetch: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
  };
}

test("Pi Responses marks explicit summary deltas and their matching final block only", async () => {
  const models = guardRequestWindow(builtinModels());
  let observed = 0;
  const stream = models.streamSimple(model, input, {
    ...local(valid),
    onProviderStreamEvent: () => {
      observed++;
    },
  });
  const live: string[] = [];
  for await (const event of stream) {
    if (event.type === "thinking_delta") {
      const summary = extractPublicSummary(event.partial.content);
      if (summary) live.push(summary);
    }
  }
  const result = await stream.result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(observed, valid.length);
  assert.ok(live.includes("Checking"));
  assert.equal(extractPublicSummary(result.content), "Checking");
  const requests: Context[] = [];
  const record = (_model: unknown, context: Context) => {
    requests.push(context);
  };
  const boundary = guardRequestWindow({
    streamSimple: record,
    completeSimple: record,
    stream: record,
    complete: record,
  } as unknown as Models);
  for (const method of ["streamSimple", "completeSimple", "stream", "complete"] as const) {
    boundary[method]({ ...model, api: "openai-completions" }, { messages: [result] });
  }
  assert.equal(requests.length, 4);
  for (const request of requests) {
    assert.ok(!JSON.stringify(request).includes(PUBLIC_SUMMARY_MARKER));
    assert.equal(request.messages[0]?.role, "assistant");
  }
  assert.equal(extractPublicSummary(result.content), "Checking");
});

test("Pi Durable preserves the provenance marker in live and settled conversation views", {
  timeout: 10000,
}, async () => {
  const models = builtinModels();
  const original = models.streamSimple.bind(models);
  const hold = Promise.withResolvers<void>();
  const answer = {
    type: "message",
    id: "msg_1",
    content: [{ type: "output_text", text: "Answer" }],
  };
  const source = local([
    ...valid.slice(0, -1),
    { ...added, output_index: 1, item: answer },
    { ...done, output_index: 1, item: answer },
    completed,
  ]);
  models.streamSimple = (_model, context, options) =>
    original(model, context, {
      ...options,
      ...source,
      async onProviderStreamEvent(event, source) {
        if (event && typeof event === "object" && "type" in event && event.type === partDone.type)
          await hold.promise;
        await options?.onProviderStreamEvent?.(event, source);
      },
    });
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: guardRequestWindow(models), registry: createRegistry() },
    ctx,
  );
  try {
    const conversation = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider: model.provider, modelId: model.id } },
      },
      ctx,
    );
    const submission = await conversation.submit({ type: "input", content: "hello" }, ctx);
    let summary: string | undefined;
    for (let i = 0; i < 200 && !summary; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const live = await harness.snapshot(LiveDoc, conversation.id, ctx);
      summary = extractPublicSummary(live?.generation?.message?.content);
    }
    hold.resolve();
    assert.equal(summary, "Checking");
    await submission.wait(ctx);
    await conversation.waitForIdle(ctx);
    const entries = await conversation.entries({}, 10, undefined, ctx);
    const assistant = entries.items.find((entry) => entry.kind === "pi.assistant");
    assert.equal(extractPublicSummary(assistant?.model?.[0]?.content), "Checking");
  } finally {
    hold.resolve();
    await harness.close(ctx);
  }
});

test("provider callback failures and cancellations keep their terminal reason without a summary", async () => {
  const models = guardRequestWindow(builtinModels());
  for (const reason of ["error", "aborted"] as const) {
    const controller = new AbortController();
    const stream = models.streamSimple(model, input, {
      ...local(valid),
      signal: controller.signal,
      onProviderStreamEvent(event) {
        if (
          event &&
          typeof event === "object" &&
          "type" in event &&
          event.type === completed.type
        ) {
          if (reason === "aborted") controller.abort();
          throw new Error("Synthetic stop");
        }
      },
    });
    const result = await stream.result();
    assert.equal(result.stopReason, reason);
    assert.equal(extractPublicSummary(result.content), undefined);
  }
});

test("concurrent Responses streams with reused ids reject mixed, redacted, retried and unmatched summaries", async () => {
  const models = guardRequestWindow(builtinModels());
  const invalid = [
    [created, added, { ...delta, type: "response.reasoning_text.delta" }, done],
    [created, added, delta, { ...delta, type: "response.reasoning_text.delta" }, done],
    [created, added, { ...delta, item_id: "other" }, done],
    [created, added, { ...delta, summary_index: 1 }, done],
    [created, added, { ...delta, delta: "Check" }, done],
    [created, added, delta, { ...done, item: { ...item, redacted: true } }],
    [created, added, delta, created, done],
    [created, added, delta],
  ];
  const results = await Promise.all(
    [valid, ...invalid.map((events) => [...events, completed])].map((events) =>
      models.streamSimple(model, input, local(events)).result(),
    ),
  );
  assert.equal(extractPublicSummary(results[0]?.content), "Checking");
  for (const result of results.slice(1))
    assert.equal(extractPublicSummary(result.content), undefined);
});
