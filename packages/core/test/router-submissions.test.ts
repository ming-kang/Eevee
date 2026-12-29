import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type FauxResponseFactory, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { INPUT_ENTRY_KIND, routerInputData } from "@eevee/protocol";
import { RouterReceiptDoc, RouterReturnsDoc } from "../src/docs.ts";
import { conversationEntries, openTestProject } from "./project-fixture.ts";

const request = (requestId: string) => ({ requestId, fingerprint: `fingerprint-${requestId}` });
const file = {
  kind: "local" as const,
  path: "/tmp/note.txt",
  name: "note.txt",
  size: 12,
  modifiedAt: 100,
};
const original = {
  text: "/test\n\npasted",
  pastes: [{ name: "Pasted text", length: "pasted".length }],
  annotations: [{ excerpt: "text", feedback: "check" }],
  attachments: [file],
};
const options = { request: request("first"), original, mode: "followUp" } as const;

function blocker() {
  const started = Promise.withResolvers<void>();
  const response: FauxResponseFactory = async (_, options) => {
    assert.ok(options?.signal);
    started.resolve();
    await once(options.signal, "abort");
    return reply("aborted");
  };
  return { started: started.promise, response };
}

test("withdrawn originals survive lost replies and restart, with only one successful handoff", async (t) => {
  const busy = blocker();
  const fixture = await openTestProject({ responses: [busy.response, reply("done")] });
  t.after(() => fixture.close());
  const { router } = fixture.project;
  await router.send("busy");
  await busy.started;
  const { submissionId: id } = await router.send("expanded", options);
  assert.ok(id);
  const expected = { restored: [{ id, ...original }] };
  assert.deepEqual(await router.restoreInputs(id), expected);
  assert.deepEqual(await router.restoreInputs(id), expected);
  await router.restoreInputs();
  const reopened = await fixture.restart();
  assert.deepEqual(await reopened.router.listReturns(), expected);
  await assert.rejects(
    reopened.router.send(
      async () => ({
        content: "expanded",
        files: [
          {
            kind: "asset",
            assetId: "12345678-0000-4000-8000-000000000000",
            name: "missing",
            mimeType: "text/plain",
            size: 1,
          },
        ],
      }),
      { ...options, request: request("missing"), returnId: id },
    ),
    { code: "file_not_found" },
  );
  assert.deepEqual(await reopened.router.listReturns(), expected);
  assert.equal(await reopened.harness.snapshot(RouterReceiptDoc, "missing", context), undefined);
  const resend = (key: string) =>
    reopened.router.send(async () => ({ content: "expanded", files: [file] }), {
      ...options,
      request: request(key),
      returnId: id,
    });
  const outcomes = await Promise.allSettled([resend("second"), resend("third")]);
  assert.equal(outcomes.filter((r) => r.status === "fulfilled").length, 1);
  const loser = outcomes.find((outcome) => outcome.status === "rejected");
  assert.equal(loser?.reason.code, "revision_conflict");
  const winner = outcomes[0]?.status === "fulfilled" ? "second" : "third";
  assert.equal((await resend(winner)).deduplicated, true);
  await reopened.root.waitForIdle(context);
  assert.deepEqual(await reopened.router.listReturns(), { restored: [] });
  const entries = (await conversationEntries(reopened.root)).filter(
    (e) => e.kind === INPUT_ENTRY_KIND,
  );
  assert.equal(entries.length, 1);
  assert.deepEqual(routerInputData(entries[0]), {
    ...original,
    files: [file],
    requestId: winner,
  });
});

test("stopping after placement never returns the placed input; dismissed returns stay gone", async (t) => {
  const release = Promise.withResolvers<void>();
  const busy = blocker();
  const fixture = await openTestProject({
    responses: [
      async () => {
        await release.promise;
        return reply("ok");
      },
      busy.response,
    ],
  });
  t.after(() => fixture.close());
  const { router } = fixture.project;
  await router.send("busy");
  await router.send("expanded", options);
  release.resolve();
  await busy.started;
  assert.deepEqual(
    (await fixture.project.harness.snapshot(RouterReturnsDoc, context))?.pending,
    {},
  );
  const { submissionId: id } = await router.send("queued", {
    ...options,
    request: request("queued"),
  });
  assert.ok(id);
  assert.deepEqual(await router.restoreInputs(), { restored: [{ id, ...original }] });
  assert.deepEqual(await router.listReturns(), { restored: [{ id, ...original }] });
  await router.dismissReturn(id);
  await router.dismissReturn(id);
  assert.deepEqual(await (await fixture.restart()).router.listReturns(), { restored: [] });
});

test("concurrent requests recheck the receipt at admission, even after both prepared", async (t) => {
  const busy = blocker();
  const fixture = await openTestProject({ responses: [busy.response] });
  t.after(() => fixture.close());
  const { router, harness } = fixture.project;
  await router.send("busy");
  await busy.started;
  const prepared = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pending = router.send(async () => {
    prepared.resolve();
    await release.promise;
    return "different expansion";
  }, options);
  await prepared.promise;
  const first = await router.send("expanded", options);
  release.resolve();
  assert.deepEqual(await pending, { ...first, deduplicated: true });
  assert.equal((await router.restoreInputs()).restored.length, 1);
  await harness.commit((tx) => tx.retireDoc(RouterReceiptDoc, options.request.requestId), context);
  await assert.rejects(
    router.send(async () => assert.fail("unexpected preparation"), options),
    { code: "internal_error" },
  );
});

test("router receipts still check fingerprints before preparation after 201 other submissions", async (t) => {
  const busy = blocker();
  const fixture = await openTestProject({ responses: [busy.response], config: { genui: false } });
  t.after(() => fixture.close());
  const { router } = fixture.project;
  await router.send("busy");
  await busy.started;
  const first = await router.send("expanded", options);
  for (let i = 0; i < 201; i++)
    await router.send("queued", { ...options, request: request(String(i)) });
  await assert.rejects(
    router.send("other", { ...options, request: { ...options.request, fingerprint: "other" } }),
    { code: "idempotency_mismatch" },
  );
  const replay = await router.send(async () => assert.fail("unexpected preparation"), options);
  assert.deepEqual(replay, { ...first, deduplicated: true });
  assert.equal((await router.restoreInputs()).restored.length, 202);
});
