import assert from "node:assert/strict";
import test from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  acceptSummary,
  createSummarizer,
  DREAMER_RETRY_DELAYS_MS,
  Dreamer,
  MAX_NODE_TOKENS,
  MAX_SUMMARY_TOKENS,
  MemoryForest,
  type Summarize,
  type SummaryTask,
  storeLeafReader,
} from "../src/index.ts";
import { FakeSummaryStore, leafStore, until } from "./helpers.ts";

const usage = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
};

type Call = { task: SummaryTask; signal: AbortSignal; resolve: (text: string) => void };

function scripted(): { summarize: Summarize; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    summarize: (task, signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
        calls.push({
          task,
          signal,
          resolve: (text) => resolve({ text, usage: [{ modelKey: "faux/dream", usage }] }),
        });
      }),
  };
}

test("the Dreamer works bottom-up, oldest first, two at a time, and commits usage", async () => {
  const over = MAX_NODE_TOKENS + 100;
  const store = leafStore([over, over, over, over, 5, 5]);
  const summaries = new FakeSummaryStore();
  const forest = new MemoryForest(storeLeafReader(store), summaries);
  const { summarize, calls } = scripted();
  const dreamer = new Dreamer({ forest, summaries, summarizer: () => summarize });
  try {
    dreamer.wake();
    await until(() => calls.length === 2, "two calls");
    assert.deepEqual(
      calls.map((call) => call.task.span),
      ["0+1", "1+1"],
    );
    assert.equal(dreamer.status().inFlight, 2);
    const long = "要".repeat(Math.floor(MAX_NODE_TOKENS * 0.6));
    calls[1]?.resolve(long);
    await until(() => calls.length === 3, "third call");
    assert.equal(calls[2]?.task.span, "2+1");
    calls[0]?.resolve(long);
    await until(() => calls.length === 4, "fourth call");
    calls[2]?.resolve(long);
    calls[3]?.resolve(long);
    await until(() => calls.length === 6, "branch calls");
    assert.deepEqual(
      calls.slice(4).map((call) => call.task.span),
      ["0+2", "2+2"],
    );
    const branch = calls[4]?.task;
    assert.equal(branch?.kind, "branch");
    if (branch?.kind === "branch") assert.match(branch.first, /^0\+1 12-01 09:00 user \| 要/);
    calls[4]?.resolve("first half");
    calls[5]?.resolve("second half");
    await until(() => summaries.map.size === 6, "six summaries");
    assert.equal(forest.node({ start: 0, size: 4 }).state, "ready");
    assert.equal(summaries.usage.length, 6);
    assert.deepEqual(dreamer.status(), { active: true, inFlight: 0, pending: 0, failed: 0 });
  } finally {
    await dreamer.close();
  }
});

test("rejected summaries back off and stop after three attempts", async () => {
  const store = leafStore([MAX_NODE_TOKENS + 100]);
  const summaries = new FakeSummaryStore();
  const forest = new MemoryForest(storeLeafReader(store), summaries);
  let now = 1_000_000;
  const outputs = ["", "要".repeat(MAX_SUMMARY_TOKENS + 50), "  "];
  let attempts = 0;
  const dreamer = new Dreamer({
    forest,
    summaries,
    now: () => now,
    summarizer: () => async () => ({
      text: outputs[attempts++] ?? "never",
      usage: [{ modelKey: "faux/dream", usage }],
    }),
  });
  try {
    for (const [index, delay] of DREAMER_RETRY_DELAYS_MS.entries()) {
      dreamer.wake();
      await until(() => summaries.failure("0+1")?.count === index + 1, `failure ${index + 1}`);
      assert.equal(summaries.failure("0+1")?.nextRetryAt, now + delay);
      dreamer.wake();
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(attempts, index + 1, "no retry before the backoff ends");
      now += delay;
    }
    dreamer.wake();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(attempts, 3);
    assert.match(summaries.failure("0+1")?.lastError ?? "", /empty/);
    assert.equal(summaries.usage.length, 3);
    assert.deepEqual(
      { ...dreamer.status(), lastError: undefined },
      { active: true, inFlight: 0, pending: 1, failed: 1, lastError: undefined },
    );
    await dreamer.restart({ retryFailed: true });
    await until(() => attempts === 4, "retry after restart");
  } finally {
    await dreamer.close();
  }
});

test("closing aborts in-flight summaries without recording failures", async () => {
  const over = MAX_NODE_TOKENS + 100;
  const store = leafStore([over, over]);
  const summaries = new FakeSummaryStore();
  const { summarize, calls } = scripted();
  const dreamer = new Dreamer({
    forest: new MemoryForest(storeLeafReader(store), summaries),
    summaries,
    summarizer: () => summarize,
  });
  dreamer.wake();
  await until(() => calls.length === 2, "two calls");
  await dreamer.close();
  assert.equal(
    calls.every((call) => call.signal.aborted),
    true,
  );
  assert.equal(summaries.failureMap.size, 0);
  assert.equal(summaries.map.size, 0);
});

test("without a Dreamer model nothing is summarized and pending work stays visible", async () => {
  const store = leafStore([MAX_NODE_TOKENS + 100, 5, 5, 5]);
  const summaries = new FakeSummaryStore();
  const dreamer = new Dreamer({
    forest: new MemoryForest(storeLeafReader(store), summaries),
    summaries,
    summarizer: () => undefined,
  });
  dreamer.wake();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(dreamer.status(), { active: false, inFlight: 0, pending: 1, failed: 0 });
  await dreamer.close();
});

test("a leaf larger than the model window is condensed in parts into one summary", async () => {
  const faux = fauxProvider({ models: [{ id: "small", contextWindow: 4_000, maxTokens: 256 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const prompts: string[] = [];
  const reply = (text: string) => (context: { messages: { content: unknown }[] }) => {
    prompts.push(String(context.messages.at(-1)?.content ?? ""));
    return fauxAssistantMessage(text);
  };
  faux.setResponses([reply("part one"), reply("part two"), reply("part three"), reply("final")]);
  const summarize = createSummarizer(models, { provider: faux.provider.id, modelId: "small" });
  assert.ok(summarize);
  const paragraph = "这是一段很长的报告正文。".repeat(180);
  const text = [paragraph, paragraph, paragraph].join("\n\n");
  const output = await summarize(
    { kind: "leaf", span: "0+1", source: "report", at: 0, text },
    new AbortController().signal,
  );
  assert.equal(output.text, "final");
  assert.equal(output.usage.length, 4);
  assert.match(prompts.at(-1) ?? "", /part one\n\npart two\n\npart three/);
  assert.equal(
    createSummarizer(models, { provider: faux.provider.id, modelId: "missing" }),
    undefined,
  );
});

test("summaries between the node trigger and summary guardrail are accepted and trigger parent summarization", async () => {
  const mid = "要".repeat(MAX_NODE_TOKENS + 50);
  assert.equal(acceptSummary(mid), mid);
  assert.throws(() => acceptSummary("要".repeat(MAX_SUMMARY_TOKENS + 1)), /limit/);
  const store = leafStore([MAX_NODE_TOKENS + 100, 10]);
  const summaries = new FakeSummaryStore();
  const forest = new MemoryForest(storeLeafReader(store), summaries);
  const { summarize, calls } = scripted();
  const dreamer = new Dreamer({ forest, summaries, summarizer: () => summarize });
  try {
    dreamer.wake();
    await until(() => calls.length === 1, "leaf call");
    calls[0]?.resolve(mid);
    await until(() => calls.length === 2, "parent call");
    assert.equal(calls[1]?.task.span, "0+2");
    calls[1]?.resolve("condensed pair");
    await until(() => summaries.map.size === 2, "both summaries committed");
    assert.equal(forest.node({ start: 0, size: 2 }).state, "ready");
  } finally {
    await dreamer.close();
  }
});

test("branch summarization scales its prompt guidance with span size", async () => {
  const faux = fauxProvider({ models: [{ id: "small", contextWindow: 16_000, maxTokens: 512 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const prompts: string[] = [];
  const capture = (context: { messages: { content: unknown }[] }) => {
    prompts.push(String(context.messages.at(-1)?.content ?? ""));
    return fauxAssistantMessage("ok");
  };
  faux.setResponses([capture, capture, capture]);
  const summarize = createSummarizer(models, { provider: faux.provider.id, modelId: "small" });
  assert.ok(summarize);
  for (const span of ["0+4", "0+16", "0+32"]) {
    await summarize(
      { kind: "branch", span, from: 0, to: 1_000, first: "a", second: "b" },
      new AbortController().signal,
    );
  }
  assert.match(prompts[0] ?? "", /covers 4 records/);
  assert.match(prompts[1] ?? "", /covers 16 records.*milestone/);
  assert.match(prompts[2] ?? "", /high-level summary covering 32 records/);
});

test("a Dreamer failure stays reported while other spans succeed", async () => {
  const over = MAX_NODE_TOKENS + 100;
  const store = leafStore([over, over]);
  const summaries = new FakeSummaryStore();
  const forest = new MemoryForest(storeLeafReader(store), summaries);
  const { summarize, calls } = scripted();
  const dreamer = new Dreamer({ forest, summaries, summarizer: () => summarize });
  try {
    dreamer.wake();
    await until(() => calls.length === 2, "two calls");
    calls[1]?.resolve("");
    await until(() => summaries.failure("1+1") !== undefined, "failure");
    calls[0]?.resolve("第一条摘要");
    await until(() => summaries.summary("0+1") !== undefined, "summary");
    assert.match(dreamer.status().lastError ?? "", /^1\+1: /);
  } finally {
    await dreamer.close();
  }
});

test("restart clears pending scan and retry timers before awaiting idle", async () => {
  const over = MAX_NODE_TOKENS + 100;
  const store = leafStore([over, over]);
  const summaries = new FakeSummaryStore();
  let now = 1_000_000;
  summaries.failureMap.set("1+1", {
    count: 1,
    nextRetryAt: now + 30,
    lastError: "transient",
  });
  const forest = new MemoryForest(storeLeafReader(store), summaries);

  let releaseFirst: (() => void) | undefined;
  const calls: { span: string; signal: AbortSignal }[] = [];
  const summarize: Summarize = (task, signal) =>
    new Promise((resolve, reject) => {
      calls.push({ span: task.span, signal });
      if (calls.length === 1) {
        releaseFirst = () => reject(new Error("aborted late"));
        return;
      }
      signal.addEventListener("abort", () => reject(new Error("aborted")));
      resolve({ text: "ok", usage: [{ modelKey: "faux/dream", usage }] });
    });

  const dreamer = new Dreamer({
    forest,
    summaries,
    summarizer: () => summarize,
    concurrency: 1,
    now: () => now,
  });

  try {
    dreamer.wake();
    await until(() => calls.length === 1, "first call started");
    now += 40;
    dreamer.wake();

    const restarting = dreamer.restart();
    assert.equal(calls[0]?.signal.aborted, true);

    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(calls.length, 1, "no pending timer should launch work during restart idle wait");

    releaseFirst?.();
    await restarting;
    await until(() => calls.length >= 2, "fresh work starts after restart completes");
  } finally {
    releaseFirst?.();
    await dreamer.close();
  }
});
