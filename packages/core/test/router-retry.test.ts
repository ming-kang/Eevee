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
import { CompactionEntry, UserEntry } from "@earendil-works/pi-durable";
import {
  conversationEntries,
  fauxResponses,
  lastNonSystem,
  messageText,
  openTestProject,
} from "./project-fixture.ts";

test("Router regeneration restores the prompt lost to compaction without duplicating the input", async (t) => {
  let request: string[] = [];
  const fixture = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 1, backgroundTokens: 0 } } },
    responses: [
      reply("Earlier answer."),
      reply("Old answer."),
      reply("Compacted earlier context."),
      (ctx) => {
        request = ctx.messages.filter((m) => m.role !== "system").map(messageText);
        return reply("Fresh answer.");
      },
    ],
  });
  t.after(() => fixture.close());
  const { router, root } = fixture.project;
  for (const prompt of ["Earlier prompt.", "Retry this prompt."]) {
    await router.send(prompt);
    await root.waitForIdle(context);
  }
  await router.compact();
  const { head, entries } = await root.context(context);
  assert.ok(head && CompactionEntry.is(head));
  assert.deepEqual(
    entries.slice(1).flatMap((entry) => entry.model?.map(messageText) ?? []),
    ["Old answer."],
  );

  await router.retry();
  await root.waitForIdle(context);
  assert.match(request[0] ?? "", /Compacted earlier context\./);
  assert.deepEqual(request.slice(1), ["Retry this prompt."]);
  const raw = await conversationEntries(root);
  assert.equal(raw.filter((entry) => UserEntry.is(entry)).length, 2);
  assert.deepEqual((await root.context(context)).messages.slice(-2).map(messageText), [
    "Retry this prompt.",
    "Fresh answer.",
  ]);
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
    const sent = await router.send("Review the notes in detail.", context, {
      mode: "followUp",
      original,
      request: { requestId: "late", fingerprint: "late" },
    });
    id = sent.submissionId;
    return abort(...args);
  };

  const { restored } = await router.restoreInputs();
  assert.deepEqual(restored, [{ id, ...original }]);
});

const image = (data: string) => ({ type: "image" as const, mimeType: "image/png", data });

test("replacing the last message drops it and every reply to it from what the Router reads", async (t) => {
  let request: string[] = [];
  const fixture = await openTestProject({
    responses: [
      reply("Kept answer."),
      reply("Old answer."),
      reply("Regenerated answer."),
      (ctx) => {
        request = ctx.messages.filter((m) => m.role !== "system").map(messageText);
        return reply("Answer to the edit.");
      },
    ],
  });
  t.after(() => fixture.close());
  const { router, root } = fixture.project;
  const send = async (...args: Parameters<typeof router.send>) => {
    const sent = await router.send(...args);
    await root.waitForIdle(context);
    return sent;
  };
  await send("Keep this.");
  const [kept] = (await conversationEntries(root)).filter((entry) => UserEntry.is(entry));
  await send("Fix the tpyo.");
  await router.retry();
  await root.waitForIdle(context);
  const old = (await conversationEntries(root)).findLast((entry) => UserEntry.is(entry));
  assert.ok(kept && old);

  await assert.rejects(send("Too late.", context, { replaces: kept.id }), {
    code: "message_not_editable",
  });
  const edit = {
    replaces: old.id,
    request: { requestId: "edit", fingerprint: "edit" },
  };
  await send("Fix the typo.", context, edit);
  assert.deepEqual(
    request.filter((text) => !text.startsWith("[Date:")),
    ["Keep this.", "Kept answer.", "Fix the typo."],
  );
  assert.equal((await send("Fix the typo.", context, edit)).deduplicated, true);
  await assert.rejects(send("Again.", context, { replaces: old.id }), {
    code: "message_not_editable",
  });
});

test("a message is read back as it was written, with its pictures and files", async (t) => {
  const fixture = await openTestProject({ responses: [reply("One."), reply("Two.")] });
  t.after(() => fixture.close());
  const { router, root } = fixture.project;
  const latest = async () => {
    const entry = (await conversationEntries(root)).findLast((item) => UserEntry.is(item));
    assert.ok(entry);
    return entry.id;
  };
  const original = {
    text: "/review the header",
    attachments: [
      { kind: "workspace" as const, workspace: 0, path: "shot.png" },
      { kind: "inline" as const, name: "a.png", mimeType: "image/png", data: "QUFB" },
      { kind: "inline" as const, name: "notes.txt", mimeType: "text/plain", data: "Tm90ZXM=" },
    ],
  };
  await router.send(
    [
      image("Qk9Y"),
      image("QUFB"),
      { type: "text", text: "<file>" },
      { type: "text", text: "Expanded" },
    ],
    context,
    { original },
  );
  await root.waitForIdle(context);
  const first = await latest();
  assert.deepEqual(await router.message(first), original);

  await router.send([image("Qk9Y"), { type: "text", text: "No draft kept" }]);
  await root.waitForIdle(context);
  assert.deepEqual(await router.message(await latest()), {
    text: "No draft kept",
    attachments: [{ kind: "inline", mimeType: "image/png", data: "Qk9Y" }],
  });
  await assert.rejects(router.message(first + 1), { code: "message_not_editable" });
});

test("regenerating after non-readonly tools keeps prior side effects model-only across two retries and invalidates write tracking", async (t) => {
  const requests: string[][] = [];
  let step = 0;
  const brain = (ctx: TranscriptContext) => {
    step += 1;
    requests.push(ctx.messages.filter((m) => m.role !== "system").map(messageText));
    const last = lastNonSystem(ctx);
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
      reply([fauxToolCall(name, args)], { stopReason: "toolUse" });
    switch (step) {
      case 1:
        return call("read", { path: "note.txt" });
      case 2:
        return call("write", { path: "note.txt", content: "v1-side-effect" });
      case 3:
        return reply("Attempt one answer.");
      case 4:
        return call("write", { path: "note.txt", content: "must-be-blocked" });
      case 5:
        return call("read", { path: "note.txt" });
      case 6:
        return call("write", { path: "note.txt", content: "v2-side-effect" });
      case 7:
        return reply("Attempt two answer.");
      case 8:
        return call("write", { path: "note.txt", content: "also-blocked" });
      case 9:
        assert.equal(last?.role, "toolResult");
        assert.ok(messageText(last).includes("read the file first"));
        return reply("Attempt three answer.");
      default:
        throw new Error(`unexpected model request at step ${step}`);
    }
  };
  const fixture = await openTestProject({
    setup: async (dir) => {
      await writeFile(join(dir, "note.txt"), "initial content");
    },
    responses: fauxResponses(brain, 20),
  });
  t.after(() => fixture.close());
  const { router, root } = fixture.project;
  const notePath = join(fixture.dir, "note.txt");

  await router.send("Update note.txt.");
  await root.waitForIdle(context);
  assert.equal(await readFile(notePath, "utf8"), "v1-side-effect");

  await router.retry();
  await root.waitForIdle(context);
  assert.equal(await readFile(notePath, "utf8"), "v2-side-effect");

  const secondRequest = requests[3] ?? [];
  const secondText = secondRequest.join("\n");
  assert.equal(secondText.split("<prior-side-effects>").length - 1, 1);
  assert.match(secondText, /v1-side-effect/);
  assert.ok(secondText.includes("Update note.txt."));
  assert.equal(secondText.includes("Attempt one answer."), false);
  assert.equal(secondText.includes("initial content"), false);

  const retryContext2 = requests[4]?.join("\n") ?? "";
  assert.ok(retryContext2.includes("v1-side-effect"));

  await router.retry();
  await root.waitForIdle(context);
  assert.equal(await readFile(notePath, "utf8"), "v2-side-effect");

  const thirdRequest = (requests[7] ?? []).join("\n");
  assert.equal(thirdRequest.split("<prior-side-effects>").length - 1, 1);
  assert.ok(thirdRequest.includes("v1-side-effect"));
  assert.ok(thirdRequest.includes("v2-side-effect"));
  assert.equal(thirdRequest.includes("Attempt one answer."), false);
  assert.equal(thirdRequest.includes("Attempt two answer."), false);

  const contextNow = (await root.context(context)).messages.map(messageText).join("\n");
  assert.ok(contextNow.includes("Attempt three answer."));
  assert.equal(contextNow.includes("Attempt two answer."), false);
  assert.equal(contextNow.includes("Attempt one answer."), false);
  const rawTexts = (await conversationEntries(root))
    .flatMap((entry) => entry.model ?? [])
    .map(messageText)
    .join("\n");
  assert.ok(rawTexts.includes("Attempt one answer."));
  assert.ok(rawTexts.includes("Attempt two answer."));
});

test("regenerating after read-only tools adds no side-effect note", async (t) => {
  const seen: string[] = [];
  const fixture = await openTestProject({
    responses: [
      reply([fauxToolCall("read", { path: "note.txt" })], { stopReason: "toolUse" }),
      reply("Read-only first answer."),
      (ctx) => {
        seen.push(
          ctx.messages
            .filter((m) => m.role !== "system")
            .map(messageText)
            .join("\n"),
        );
        return reply("Read-only regenerated answer.");
      },
    ],
  });
  t.after(() => fixture.close());
  await writeFile(join(fixture.dir, "note.txt"), "plain file body");
  const { router, root } = fixture.project;
  await router.send("Read note.txt.");
  await root.waitForIdle(context);
  await router.retry();
  await root.waitForIdle(context);
  assert.equal(seen.length, 1);
  assert.ok(seen[0]?.includes("Read note.txt."));
  assert.equal(seen[0]?.includes("<prior-side-effects>"), false);
  assert.equal(seen[0]?.includes("Read-only first answer."), false);
});
