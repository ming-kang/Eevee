import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
  asConversationView,
  ConversationTranscript,
  type ConversationViewPayload,
  ProjectId,
} from "@eevee/protocol";
import { type ConversationStreamEvent, createEeveeClient } from "@eevee/protocol/client";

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

test("ConversationTranscript resume points right after the newest entry", () => {
  const transcript = new ConversationTranscript(async () => ({ items: [] }));
  const initialResume = transcript.resume;
  assert.equal(initialResume, undefined);
  transcript.merge(asConversationView({ conversation: { id: 1 }, entries: [], docs: {} }));
  assert.equal(transcript.resume?.from, undefined);
  transcript.merge(
    asConversationView({
      conversation: { id: 1 },
      entries: [entry(4), entry(9)],
      docs: {},
    }),
  );
  assert.equal(transcript.resume?.from, 10);
});

test("a dropped conversation stream reconnects with from and applies new ops on the fresh window", async (t) => {
  const sockets = serveScriptedWebSockets(t, () => {});
  const client = createEeveeClient({ baseUrl: "http://localhost:4320" });

  const transcript = new ConversationTranscript(async () => ({ items: [] }));
  let resumeFrom: number | undefined;
  let view: ConversationViewPayload | undefined;
  const apply = (event: ConversationStreamEvent) => {
    if (event.type === "snapshot" || event.type === "patch") {
      view = event.view;
      transcript.merge(asConversationView(view));
      resumeFrom = transcript.resume?.from ?? resumeFrom;
    }
    return event.type === "end" && (event.reason === "completed" || event.reason === "terminal");
  };
  const readOnce = async (signal: AbortSignal): Promise<"done" | "dropped"> => {
    try {
      for await (const event of client.streamAgent(
        projectId,
        { kind: "router" },
        { signal, from: resumeFrom },
      )) {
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

test("a reset conversation frame ends the read loop so reconnect resumes from the latest entry", async (t) => {
  const sockets = serveScriptedWebSockets(t, () => {});
  const client = createEeveeClient({ baseUrl: "http://localhost:4320" });
  const abort = new AbortController();
  t.after(async () => {
    abort.abort();
    await run;
  });

  const seen: number[][] = [];
  let resumeFrom: number | undefined;
  const run = (async () => {
    for (let round = 0; round < 2 && !abort.signal.aborted; round++) {
      for await (const event of client.streamAgent(
        projectId,
        { kind: "router" },
        {
          signal: abort.signal,
          from: resumeFrom,
        },
      )) {
        if (event.type === "snapshot") {
          seen.push(event.view.entries.map((item) => item.id));
          resumeFrom = Math.max(...event.view.entries.map((item) => item.id)) + 1;
          if (round === 1) break;
        } else if (event.type === "reset") {
          break;
        }
      }
    }
  })();

  await settle();
  sockets[0]?.send(
    frame("snapshot", {
      view: { conversation: { id: 1 }, entries: [entry(1), entry(2)], docs: {} },
    }),
  );
  await settle();
  sockets[0]?.send(frame("reset", { reason: "too_large" }));
  sockets[0]?.end(true);
  await settle();
  await settle();

  assert.equal(sockets.length, 2);
  assert.equal(new URL(sockets[1]?.url ?? "").searchParams.get("from"), "3");
  sockets[1]?.send(
    frame("snapshot", { view: { conversation: { id: 1 }, entries: [entry(3)], docs: {} } }),
  );
  await run;
  assert.deepEqual(seen, [[1, 2], [3]]);
});
