import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { type ConversationViewPayload, ProjectId } from "@eevee/protocol";
import { type ConversationStreamEvent, createEeveeClient } from "@eevee/protocol/client";
import { conversationResumeFrom } from "./conversation-resume.ts";

type ScriptedSocket = {
  readonly url: string;
  send(frame: unknown): void;
  end(wasClean?: boolean): void;
};

function serveScriptedWebSockets(t: TestContext, onOpen: (socket: ScriptedSocket) => void) {
  const sockets: ScriptedSocket[] = [];
  class ScriptedFakeWebSocket {
    onmessage?: (event: { data: string }) => void;
    onclose?: (event: { wasClean: boolean }) => void;
    readonly url: string;
    #done = false;

    constructor(url: string) {
      this.url = url;
      const handle: ScriptedSocket = {
        url,
        send: (frame) => {
          if (!this.#done) this.onmessage?.({ data: JSON.stringify(frame) });
        },
        end: (wasClean = true) => {
          if (this.#done) return;
          this.#done = true;
          queueMicrotask(() => this.onclose?.({ wasClean }));
        },
      };
      sockets.push(handle);
      queueMicrotask(() => onOpen(handle));
    }

    close() {
      this.#done = true;
    }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = ScriptedFakeWebSocket as unknown as typeof WebSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  return sockets;
}

const projectId = ProjectId.parse("p-f47ac10b-58cc-4372-a567-0000000000aa");
const frame = (event: string, data: unknown) => ({ event, data });
const entry = (id: number) => ({ id, conversationId: 1, kind: "pi.user" });
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("conversationResumeFrom returns the position right after the newest entry", () => {
  assert.equal(conversationResumeFrom(undefined), undefined);
  assert.equal(
    conversationResumeFrom({ conversation: { id: 1 }, entries: [], docs: {} }),
    undefined,
  );
  assert.equal(
    conversationResumeFrom({ conversation: { id: 1 }, entries: [entry(4), entry(9)], docs: {} }),
    10,
  );
});

test("a dropped conversation stream reconnects with from and applies new ops on the fresh window", async (t) => {
  const sockets = serveScriptedWebSockets(t, () => {});
  const client = createEeveeClient({ baseUrl: "http://localhost:4320" });

  let resumeFrom: number | undefined;
  let view: ConversationViewPayload | undefined;
  const apply = (event: ConversationStreamEvent) => {
    if (event.type === "snapshot" || event.type === "patch") {
      view = event.view;
      resumeFrom = conversationResumeFrom(view) ?? resumeFrom;
    }
    return event.type === "end" && (event.reason === "completed" || event.reason === "terminal");
  };
  const readOnce = async (signal: AbortSignal): Promise<"done" | "dropped"> => {
    try {
      for await (const event of client.streamRouter(projectId, { signal, from: resumeFrom })) {
        if (apply(event)) return "done";
      }
    } catch {
      return "dropped";
    }
    return "dropped";
  };

  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await run;
  });
  const run = (async () => {
    let outcome = await readOnce(controller.signal);
    while (outcome !== "done" && !controller.signal.aborted) {
      outcome = await readOnce(controller.signal);
    }
  })();

  await settle();
  assert.equal(sockets.length, 1);
  assert.equal(new URL(sockets[0]?.url ?? "").searchParams.get("from"), null);

  sockets[0]?.send(
    frame("snapshot", {
      view: { conversation: { id: 1 }, entries: [entry(1), entry(2)], docs: { "pi.live": {} } },
    }),
  );
  await settle();
  sockets[0]?.send(frame("patch", { ops: [["p", ["entries"], 2, 0, [entry(3)]]], retired: false }));
  await settle();
  assert.deepEqual(
    view?.entries.map((item) => item.id),
    [1, 2, 3],
  );
  assert.equal(resumeFrom, 4);

  sockets[0]?.end(false);
  await settle();
  await settle();

  assert.equal(sockets.length, 2);
  assert.equal(new URL(sockets[1]?.url ?? "").searchParams.get("from"), "4");

  sockets[1]?.send(
    frame("snapshot", {
      view: {
        conversation: { id: 1 },
        entries: [entry(4), entry(5)],
        before: 3,
        docs: { "pi.live": {} },
      },
    }),
  );
  await settle();
  sockets[1]?.send(
    frame("patch", {
      ops: [
        ["p", ["entries"], 2, 0, [entry(6)]],
        ["s", ["docs", "pi.live", "attempt"], 1],
      ],
      retired: false,
    }),
  );
  await settle();
  assert.deepEqual(
    view?.entries.map((item) => item.id),
    [4, 5, 6],
  );
  assert.equal(resumeFrom, 7);
  sockets[1]?.send(frame("end", { reason: "completed" }));
  await run;
  assert.equal(controller.signal.aborted, false);
  assert.equal(sockets.length, 2);
});
