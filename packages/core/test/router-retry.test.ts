import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  fauxToolCall,
  fauxAssistantMessage as reply,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { LiveDoc, UserEntry } from "@earendil-works/pi-durable";
import { parseCompaction } from "@eevee/protocol";
import { conversationEntries, messageText, openTestProject } from "./project-fixture.ts";

test("a failed retry uses Pi continue and keeps prior messages, tool results, and read state", async (t) => {
  const requests: string[][] = [];
  const rawRequests: unknown[][] = [];
  let step = 0;
  const brain = (ctx: TranscriptContext) => {
    step += 1;
    requests.push(ctx.messages.filter((m) => m.role !== "system").map(messageText));
    rawRequests.push(ctx.messages);
    switch (step) {
      case 1:
        return reply([fauxToolCall("read", { path: "note.txt" })], { stopReason: "toolUse" });
      case 2:
        return reply([fauxToolCall("write", { path: "note.txt", content: "v1" })], {
          stopReason: "toolUse",
        });
      case 3:
        return reply("failed partial", { stopReason: "error", errorMessage: "fixture error" });
      case 4:
        return reply([fauxToolCall("write", { path: "note.txt", content: "v2" })], {
          stopReason: "toolUse",
        });
      case 5:
        return reply("Recovered answer.");
      default:
        throw new Error(`unexpected model request at step ${step}`);
    }
  };
  const fixture = await openTestProject({
    setup: async (_, workDir) => {
      await writeFile(join(workDir, "note.txt"), "initial content");
    },
    responses: Array.from({ length: 10 }, () => brain),
  });
  t.after(() => fixture.close());
  const { router, root, harness } = fixture.project;
  const notePath = join(fixture.workDir, "note.txt");

  await router.send("Update note.txt.");
  await root.waitForIdle(context);
  assert.equal(await readFile(notePath, "utf8"), "v1");
  assert.equal(
    (await harness.snapshot(LiveDoc, root.id, context))?.runFailure?.reason,
    "model_error",
  );
  const before = await conversationEntries(root);

  await router.retry();
  await root.waitForIdle(context);

  assert.equal(await readFile(notePath, "utf8"), "v2");
  assert.equal(step, 5);
  assert.equal(requests.length, 5);
  const retryContext = requests[2] ?? [];
  assert.ok(retryContext.includes("initial content"));
  assert.ok(
    rawRequests[2]?.some(
      (message) =>
        message !== null &&
        typeof message === "object" &&
        "role" in message &&
        message.role === "assistant" &&
        JSON.stringify(message).includes('"v1"'),
    ),
  );
  assert.equal(retryContext.includes("<prior-side-effects>"), false);
  assert.equal(retryContext.filter((text) => text === "Update note.txt.").length, 1);

  const raw = await conversationEntries(root);
  assert.equal(raw.filter((entry) => UserEntry.is(entry)).length, 1);
  assert.equal(
    raw.some((entry) => entry.edits?.length),
    false,
  );
  assert.equal(
    raw.some((entry) => entry.kind === "eevee.router-retry"),
    false,
  );
  assert.deepEqual(raw.slice(0, before.length), before);
  assert.ok(raw.some((entry) => entry.model?.some((m) => messageText(m) === "Recovered answer.")));
});

test("retry after compaction keeps the failed request and its completed write", async (t) => {
  const requests: string[][] = [];
  const answers = [
    reply("Earlier answer."),
    reply([fauxToolCall("write", { path: "note.txt", content: "v1" })], { stopReason: "toolUse" }),
    reply("", { stopReason: "error", errorMessage: "fixture error" }),
    reply("Compacted earlier work."),
    reply("Recovered answer."),
  ];
  const fixture = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 1, backgroundTokens: 0 } } },
    responses: answers.map((answer) => (ctx: TranscriptContext) => {
      requests.push(ctx.messages.filter((m) => m.role !== "system").map(messageText));
      return answer;
    }),
  });
  t.after(() => fixture.close());
  const { router, root } = fixture.project;
  for (const prompt of ["Earlier prompt.", "Write note.txt once."]) {
    await router.send(prompt);
    await root.waitForIdle(context);
  }
  assert.equal((await router.compact()).compacted, true);
  const notePath = join(fixture.workDir, "note.txt");
  await writeFile(notePath, "edited by the user");

  await router.retry();
  await root.waitForIdle(context);
  assert.equal(requests.length, 5);
  const request = requests[4]?.join("\n") ?? "";
  assert.match(request, /Compacted earlier work\./);
  const input = (await conversationEntries(root)).filter(UserEntry.is);
  assert.equal(input.length, 2);
  assert.ok(request.includes(`eevee:m-${input[1]?.id}`));
  assert.doesNotMatch(request, /Earlier prompt\.|<directions>/);
  assert.equal(request.split("Write note.txt once.").length, 2);
  assert.match(request, /Successfully wrote to note\.txt/);
  assert.equal(await readFile(notePath, "utf8"), "edited by the user");
  assert.equal((await root.context(context)).messages.map(messageText).at(-1), "Recovered answer.");
});

test("repeated failed retries carry only the last correction, not the superseded request", async (t) => {
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const read = () => reply([fauxToolCall("read", { path: "note.txt" })], { stopReason: "toolUse" });
  const fail = () => reply("", { stopReason: "error", errorMessage: "fixture error" });
  const retries: string[] = [];
  const correction = "Read only. Do not write.";
  const fixture = await openTestProject({
    setup: (_, workDir) => writeFile(join(workDir, "note.txt"), "original"),
    project: { settings: { compaction: { keepRecentTokens: 1, backgroundTokens: 0 } } },
    responses: [
      async () => {
        started.resolve();
        await proceed.promise;
        return read();
      },
      read(),
      fail(),
      reply("A correction arrived."),
      (ctx) => {
        retries.push(ctx.messages.map(messageText).join("\n"));
        return read();
      },
      fail(),
      reply("Work interrupted."),
      (ctx) => {
        retries.push(ctx.messages.map(messageText).join("\n"));
        return reply("Recovered.");
      },
    ],
  });
  t.after(() => fixture.close());
  const { router, root } = fixture.project;
  await router.send("Change note.txt.");
  await started.promise;
  try {
    await router.send(correction, { original: { text: correction } });
  } finally {
    proceed.resolve();
  }
  await root.waitForIdle(context);
  for (let i = 0; i < 2; i++) {
    assert.equal((await router.compact()).compacted, true);
    const head = (await root.context(context)).head?.model?.[0];
    assert.ok(head);
    const recap = parseCompaction(messageText(head));
    assert.deepEqual(recap.sections, []);
    assert.match(recap.text, /failed turn.*eevee:m-\d+/);
    await router.retry();
    await root.waitForIdle(context);
  }
  assert.equal(retries.length, 2);
  for (const request of retries) {
    assert.equal(request.split(correction).length, 2);
    assert.doesNotMatch(request, /Change note\.txt\./);
  }
});

test("a failed request still in the retained tail is not quoted again", async (t) => {
  const fixture = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 1, backgroundTokens: 0 } } },
    responses: [
      reply("Earlier."),
      reply("", { stopReason: "error", errorMessage: "fixture error" }),
      reply("Earlier recap."),
      reply("Recovered."),
    ],
  });
  t.after(() => fixture.close());
  const { router, root } = fixture.project;
  for (const prompt of ["First.", "Keep this verbatim."]) {
    await router.send(prompt);
    await root.waitForIdle(context);
  }
  assert.equal((await router.compact()).compacted, true);
  const messages = (await root.context(context)).messages.map(messageText);
  assert.equal(messages.at(-1), "Keep this verbatim.");
  assert.equal(messages.join("\n").split("Keep this verbatim.").length, 2);
  await router.retry();
  await root.waitForIdle(context);
});

test("a failed turn started by an answer cites the question, not a message link", async (t) => {
  const fixture = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 1, backgroundTokens: 0 } } },
    responses: [
      reply([fauxToolCall("read", { path: "note.txt" })], { stopReason: "toolUse" }),
      reply("", { stopReason: "error", errorMessage: "fixture error" }),
      reply("Interrupted."),
    ],
  });
  t.after(() => fixture.close());
  const { router, root, questions } = fixture.project;
  const question = await questions.create({ items: [{ question: "Ship?" }] });
  await questions.answer(question.id, { answers: ["No, review only."] });
  await root.waitForIdle(context);
  assert.equal((await router.compact()).compacted, true);
  const head = (await root.context(context)).head?.model?.[0];
  assert.ok(head);
  const { text } = parseCompaction(messageText(head));
  assert.ok(text.includes(`failed turn (${question.id})`));
  assert.match(text, /No, review only\./);
  assert.doesNotMatch(text, /eevee:m-/);
});

test("manual compaction does not bring a stopped turn back as an unanswered request", async (t) => {
  const started = Promise.withResolvers<void>();
  const fixture = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 1, backgroundTokens: 0 } } },
    responses: [
      reply([fauxToolCall("read", { path: "note.txt" })], { stopReason: "toolUse" }),
      async (_, options) => {
        assert.ok(options?.signal);
        started.resolve();
        await once(options.signal, "abort");
        return reply("", { stopReason: "aborted" });
      },
      reply("Stopped."),
    ],
  });
  t.after(() => fixture.close());
  const { router, root, harness } = fixture.project;
  await router.send("Abandoned request.");
  await started.promise;
  await root.abort(context);
  await root.waitForIdle(context);
  assert.equal((await harness.snapshot(LiveDoc, root.id, context))?.runFailure?.reason, "aborted");
  assert.equal((await router.compact()).compacted, true);
  assert.doesNotMatch(
    (await root.context(context)).messages.map(messageText).join("\n"),
    /Abandoned request/,
  );
  await assert.rejects(router.retry(), { code: "nothing_to_retry" });
});

test("retry rejects completed, nothing-to-answer, and post-reset turns without a model request", async (t) => {
  let calls = 0;
  const fixture = await openTestProject({
    responses: Array.from({ length: 4 }, () => () => {
      calls += 1;
      return reply("Done.");
    }),
  });
  t.after(() => fixture.close());
  const { router, root, harness } = fixture.project;

  await assert.rejects(router.retry(), { code: "nothing_to_retry" });

  await router.send("Question.");
  await root.waitForIdle(context);
  assert.equal(calls, 1);
  await assert.rejects(router.retry(), { code: "nothing_to_retry" });

  await root.submit({ type: "continue" }, context);
  await root.waitForIdle(context);
  assert.equal(
    (await harness.snapshot(LiveDoc, root.id, context))?.runFailure?.reason,
    "nothing_to_answer",
  );
  await assert.rejects(router.retry(), { code: "nothing_to_retry" });

  await root.reset(undefined, context);
  await assert.rejects(router.retry(), { code: "nothing_to_retry" });
  assert.equal(calls, 1);
  const entries = await conversationEntries(root);
  assert.equal(entries.filter((entry) => UserEntry.is(entry)).length, 1);
});

test("retry rejects a reset run failure even when context ends in a user message", async (t) => {
  let calls = 0;
  const fixture = await openTestProject({
    responses: Array.from({ length: 4 }, () => () => {
      calls += 1;
      return reply("Unexpected.", { stopReason: "error", errorMessage: "fixture error" });
    }),
  });
  t.after(() => fixture.close());
  const { router, root, harness } = fixture.project;
  await router.send("Start.");
  await root.waitForIdle(context);
  await harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, root.id);
    assert.ok(live.runFailure);
    live.runFailure.reason = "reset";
  }, context);
  await assert.rejects(router.retry(), { code: "nothing_to_retry" });
  assert.equal(calls, 1);
});

test("retry rejects a running Router with router_busy and leaves its single answer alone", async (t) => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let calls = 0;
  const fixture = await openTestProject({
    responses: [
      async () => {
        calls += 1;
        started.resolve();
        await finish.promise;
        return reply("Only answer.");
      },
    ],
  });
  t.after(() => fixture.close());
  const { router, root } = fixture.project;
  await router.send("Work.");
  await started.promise;
  try {
    await assert.rejects(router.retry(), { code: "router_busy" });
  } finally {
    finish.resolve();
  }
  await root.waitForIdle(context);
  await assert.rejects(router.retry(), { code: "nothing_to_retry" });
  assert.equal(calls, 1);
});

test("Stop restores the original of a message queued just before the abort commits", async (t) => {
  const started = Promise.withResolvers<void>();
  const fixture = await openTestProject({
    responses: [
      async (_, options) => {
        assert.ok(options?.signal);
        started.resolve();
        await once(options.signal, "abort");
        return reply("", { stopReason: "aborted" });
      },
    ],
  });
  t.after(() => fixture.close());
  const { router, root } = fixture.project;
  await router.send("Start work.");
  await started.promise;

  const original = { text: "/review notes" };
  const abort = root.abort.bind(root);
  let id: number | undefined;
  root.abort = async (...args) => {
    await root.submit(
      { type: "input", content: "Internal", entry: { kind: "test.notice" } },
      context,
    );
    const sent = await router.send("Review the notes in detail.", {
      mode: "followUp",
      original,
      request: { requestId: "late", fingerprint: "late" },
    });
    id = sent.submissionId;
    return abort(...args);
  };

  const { restored } = await router.restoreInputs();
  assert.deepEqual(restored, [{ id, ...original }]);
  await root.waitForIdle(context);
  assert.equal(
    (await fixture.project.harness.snapshot(LiveDoc, root.id, context))?.runFailure?.reason,
    "aborted",
  );
  await assert.rejects(router.retry(), { code: "nothing_to_retry" });
});
