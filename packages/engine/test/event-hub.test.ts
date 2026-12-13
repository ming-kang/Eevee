import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { EeveeEvent, ProjectState } from "@eevee/protocol";
import { EventHub, HUB_BUFFER_EVENTS, type ProjectFrame } from "../src/event-hub.ts";

const PROJECT = "p1";

function seen(seq: number): EeveeEvent {
  return { seq, v: 1, at: seq, ticketId: "t1", type: "ticket.seen", data: {} } as EeveeEvent;
}

function fakeSource() {
  let events: { event(event: EeveeEvent): void } | undefined;
  let changed: (() => void) | undefined;
  let seq = 0;
  const status = { ready: true, leafCount: 0, active: true, inFlight: 0, pending: 0, failed: 0 };
  const state = {
    projectId: PROJECT,
    seq: 0,
    router: { activity: "idle" },
    today: [],
    tickets: [],
    inbox: [],
  } as unknown as ProjectState;
  return {
    source: {
      snapshot: async () => state,
      subscribeEvents: (listener: { event(event: EeveeEvent): void }) => {
        events = listener;
        return () => {
          events = undefined;
        };
      },
      memory: {
        status: () => ({ ...status }),
        subscribe: (listener: () => void) => {
          changed = listener;
          return () => {
            changed = undefined;
          };
        },
      },
      get eventSeq() {
        return seq;
      },
    },
    emitEvent() {
      seq += 1;
      events?.event(seen(seq));
    },
    change(next: Partial<typeof status>) {
      Object.assign(status, next);
      changed?.();
    },
    get memoryListening() {
      return changed !== undefined;
    },
  };
}

function collect(hub: EventHub): ProjectFrame[] {
  const frames: ProjectFrame[] = [];
  hub.subscribeProject(PROJECT, (frame) => frames.push(frame));
  return frames;
}

const memoryFrames = (frames: ProjectFrame[]) =>
  frames.flatMap((frame) => (frame.type === "memory.updated" ? [frame.memory] : []));

test("memory changes are coalesced to one frame per interval with the newest counts", async () => {
  const hub = new EventHub(() => true, { memoryIntervalMs: 60 });
  const fake = fakeSource();
  hub.attach(PROJECT, fake.source as never);
  const frames = collect(hub);

  for (let i = 1; i <= 20; i++) fake.change({ leafCount: i, pending: i % 3, failed: 1 });
  assert.deepEqual(memoryFrames(frames), [{ leafCount: 1, pendingCount: 1, failedCount: 1 }]);

  await sleep(120);
  assert.deepEqual(memoryFrames(frames), [
    { leafCount: 1, pendingCount: 1, failedCount: 1 },
    { leafCount: 20, pendingCount: 2, failedCount: 1 },
  ]);
  hub.close();
});

test("memory frames never enter the replay buffer or push Ticket events out", () => {
  const hub = new EventHub(() => true, { memoryIntervalMs: 0 });
  const fake = fakeSource();
  hub.attach(PROJECT, fake.source as never);
  const frames = collect(hub);

  for (let i = 0; i < 3; i++) fake.emitEvent();
  for (let i = 1; i <= HUB_BUFFER_EVENTS + 500; i++) fake.change({ leafCount: i });
  fake.emitEvent();

  assert.equal(memoryFrames(frames).length, HUB_BUFFER_EVENTS + 500);
  const replayed = hub.replay(PROJECT, 0);
  assert.deepEqual(
    replayed?.map((event) => event.seq),
    [1, 2, 3, 4],
  );
  hub.close();
});

test("a detached project drops its pending memory frame and stops listening", async () => {
  const hub = new EventHub(() => true, { memoryIntervalMs: 40 });
  const fake = fakeSource();
  hub.attach(PROJECT, fake.source as never);
  const frames = collect(hub);
  fake.change({ leafCount: 8 });
  fake.change({ leafCount: 9 });
  hub.detach(PROJECT);
  assert.equal(fake.memoryListening, false);
  await sleep(80);
  assert.deepEqual(
    memoryFrames(frames).map((item) => item.leafCount),
    [8],
  );
  hub.close();
});

test("sources without memory still attach", () => {
  const hub = new EventHub(() => true);
  const { memory: _omit, ...plain } = fakeSource().source;
  hub.attach(PROJECT, plain as never);
  assert.deepEqual(hub.replay(PROJECT, 0), []);
  hub.close();
});
