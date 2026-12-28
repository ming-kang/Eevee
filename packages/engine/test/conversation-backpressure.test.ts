import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import { Watch } from "@earendil-works/chord/watch";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationView, ConversationWatch } from "@earendil-works/pi-durable";
import { routerInputData } from "@eevee/protocol";
import type { Engine } from "../src/engine.ts";
import { createStreamRoutes } from "../src/http-streams.ts";
import type { LiveStream } from "../src/live-stream.ts";
import { TEST_PROJECT_ID, waitFor, withTestEngine } from "./helpers.ts";

test("slow conversation drain serializes watch callbacks and Pi folds pending ops without disconnecting", async () => {
  const initialView = {
    conversation: { id: 1 },
    entries: [],
    docs: { meta: { tick: 0 } },
  } as unknown as ConversationView;

  class SubjectWatch extends Watch<ConversationView> {}
  const subject = new SubjectWatch(
    initialView,
    () => {},
    (error) => assert.fail(`watch source error: ${String(error)}`),
  );
  const watch = subject as unknown as ConversationWatch;

  const windows: unknown[] = [];
  const fakeEngine = {
    projects: { conversationBlobs: () => ({ project: (value: unknown) => value }) },
    acquireProject: async () => ({
      handle: {
        agents: {
          watch: async (ref: unknown, window: unknown) => {
            assert.deepEqual(ref, { kind: "router" });
            windows.push(window);
            return watch;
          },
        },
      },
      release: () => {},
    }),
  };

  const disposers: (() => Promise<void> | void)[] = [];
  const sent: { event: string; data: unknown }[] = [];
  const firstDrainEntered = Promise.withResolvers<void>();
  const firstDrainRelease = Promise.withResolvers<void>();
  let ended = false;
  let finished = false;
  let patchStarts = 0;
  let activeDrains = 0;
  let maxActiveDrains = 0;
  let disconnects = 0;

  const stream = {
    get ended() {
      return ended;
    },
    defer: (dispose: () => Promise<void> | void) => {
      disposers.push(dispose);
    },
    send: (event: string, data: unknown) => {
      sent.push({ event, data });
      return true;
    },
    sendAndDrain: async (event: string, data: unknown) => {
      sent.push({ event, data });
      if (event === "snapshot") {
        subject.advance(
          {
            kind: "value",
            value: initialView,
            ops: [["s", ["docs", "meta", "tick"], 1]],
            retired: false,
          },
          BACKGROUND_CONTEXT,
        );
        return;
      }
      const current = ++patchStarts;
      activeDrains += 1;
      maxActiveDrains = Math.max(maxActiveDrains, activeDrains);
      try {
        if (current === 1) {
          firstDrainEntered.resolve();
          await firstDrainRelease.promise;
        } else {
          await nextImmediate();
        }
      } finally {
        activeDrains -= 1;
      }
    },
    finish: async (last?: unknown) => {
      if (finished) return;
      finished = true;
      ended = true;
      if (last !== undefined) sent.push({ event: "end", data: last });
      const pending = disposers.splice(0);
      await Promise.all(pending.map((dispose) => dispose()));
    },
    disconnect: () => {
      disconnects += 1;
      ended = true;
    },
  };

  const route = createStreamRoutes(fakeEngine as unknown as Engine).find(
    (candidate) => candidate.pattern.join("/") === "projects/:projectId/router/stream",
  );
  assert.ok(route);

  try {
    await route.open({
      stream: stream as unknown as LiveStream,
      url: new URL("http://127.0.0.1/api/projects/p/router/stream"),
      params: { projectId: TEST_PROJECT_ID },
    });
    assert.deepEqual(windows, [undefined]);
    assert.equal(sent[0]?.event, "snapshot");

    await firstDrainEntered.promise;

    for (let tick = 2; tick <= 6; tick++) {
      subject.advance(
        {
          kind: "value",
          value: { ...initialView, docs: { meta: { tick } } } as unknown as ConversationView,
          ops: [["s", ["docs", "meta", "tick"], tick]],
          retired: false,
        },
        BACKGROUND_CONTEXT,
      );
    }
    await nextImmediate();
    await nextImmediate();
    assert.equal(patchStarts, 1, "next watch callback waits for network drain");
    assert.equal(maxActiveDrains, 1);

    firstDrainRelease.resolve();
    await waitFor(() => patchStarts >= 2 && activeDrains === 0, "folded patch delivered");
    await nextImmediate();

    assert.equal(patchStarts, 2, "commits made while draining folded into one callback");
    assert.equal(maxActiveDrains, 1);
    assert.equal(disconnects, 0);
    assert.equal(ended, false);

    let rebuilt = initialView as Record<string, unknown>;
    for (const frame of sent) {
      if (frame.event !== "patch") continue;
      rebuilt = applyImmutable(rebuilt, (frame.data as { ops: readonly Op[] }).ops) as Record<
        string,
        unknown
      >;
    }
    assert.deepEqual(rebuilt.docs, { meta: { tick: 6 } });
  } finally {
    firstDrainRelease.resolve();
    await stream.finish();
    await watch.closed;
  }
});

test("a large Router input arrives live exactly as it appears in HTTP history", async () => {
  await withTestEngine(
    async ({ client, dir }) => {
      const { project } = await client.createProject({ title: "Large input", workspaces: [dir] });
      const ref = { kind: "router" } as const;
      const text = "hello🙂\n".repeat(450_000);
      const events = client.streamAgent(project.id, ref, { signal: AbortSignal.timeout(30_000) });
      try {
        assert.equal((await events.next()).value?.type, "snapshot");
        await client.sendRouterMessage(project.id, { text });
        for await (const event of events) {
          assert.equal(event.type, "patch");
          const input = event.view.entries.find((entry) => routerInputData(entry));
          if (!input) continue;
          assert.ok(routerInputData(input)?.text === text);
          const page = await client.listAgentEntries(project.id, ref, {
            minEntryId: input.id,
            maxEntryId: input.id,
            limit: 1,
          });
          assert.deepEqual(page.entries, [input]);
          return;
        }
        assert.fail("stream ended before delivering input");
      } finally {
        await events.return(undefined);
      }
    },
    { responseFactory: () => fauxAssistantMessage("ok") },
  );
});

test("router stream from query parameter reaches watch and opens at the requested entry", async () => {
  await withTestEngine(
    async ({ client, dir }) => {
      const { project } = await client.createProject({ title: "From", workspaces: [dir] });
      for (let turn = 0; turn < 3; turn++) {
        await client.sendRouterMessage(project.id, { text: `turn ${turn}` });
        await waitFor(
          async () => (await client.getProjectState(project.id)).router.activity === "idle",
          `router idle after turn ${turn}`,
        );
      }
      const listed = await client.listAgentEntries(
        project.id,
        { kind: "router" },
        {
          order: "ascending",
          limit: 100,
        },
      );
      assert.ok(
        listed.entries.length >= 4,
        `expected committed entries, got ${listed.entries.length}`,
      );
      const pivot = listed.entries[1];
      assert.ok(pivot);
      const expectedIds = listed.entries.filter((entry) => entry.id >= pivot.id).map((e) => e.id);

      let snapshotIds: number[] | undefined;
      for await (const event of client.streamAgent(
        project.id,
        { kind: "router" },
        {
          from: pivot.id,
          signal: AbortSignal.timeout(10_000),
        },
      )) {
        assert.equal(event.type, "snapshot");
        if (event.type === "snapshot") snapshotIds = event.view.entries.map((entry) => entry.id);
        break;
      }
      assert.deepEqual(snapshotIds, expectedIds);
      assert.ok(!snapshotIds?.includes(listed.entries[0]?.id ?? -1));
    },
    { responseFactory: () => fauxAssistantMessage("ok") },
  );
});
