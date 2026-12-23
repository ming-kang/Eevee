import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { CompactionEntry, UserEntry } from "@earendil-works/pi-durable";
import { conversationEntries, messageText, openTestProject } from "./project-fixture.ts";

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
