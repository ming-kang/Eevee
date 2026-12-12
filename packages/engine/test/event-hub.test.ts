import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { EeveeEvent, MemoryPulse, ProjectState } from "@eevee/protocol";
import { EventHub, HUB_BUFFER_EVENTS, type ProjectFrame } from "../src/event-hub.ts";

const PROJECT = "p1";

function pulse(leafCount: number): MemoryPulse {
  return {
    leafCount,
    nodeCount: leafCount,
    pendingLeaves: 0,
    pendingMerges: 0,
    inFlight: 0,
    retrying: 0,
    failing: false,
  };
}

function seen(seq: number): EeveeEvent {
  return { seq, v: 1, at: seq, ticketId: "t1", type: "ticket.seen", data: {} } as EeveeEvent;
}

function fakeSource(initial?: MemoryPulse) {
  let events: { event(event: EeveeEvent): void } | undefined;
  let memory: ((pulse: MemoryPulse) => void) | undefined;
  let seq = 0;
  const state: ProjectState = {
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
      subscribeMemory: (listener: (pulse: MemoryPulse) => void) => {
        memory = listener;
        return () => {
          memory = undefined;
        };
      },
      memoryPulse: () => initial,
      get eventSeq() {
        return seq;
      },
    },
    emitEvent() {
      seq += 1;
      events?.event(seen(seq));
    },
    emitMemory(value: MemoryPulse) {
      memory?.(value);
    },
    get memoryListening() {
      return memory !== undefined;
    },
  };
}

function collect(hub: EventHub): ProjectFrame[] {
  const frames: ProjectFrame[] = [];
  hub.subscribeProject(PROJECT, (frame) => frames.push(frame));
  return frames;
}

const memoryFrames = (frames: ProjectFrame[]) =>
  frames.flatMap((frame) => (frame.type === "memory" ? [frame.memory] : []));

test("memory pulses are coalesced to one per interval, keeping the newest", async () => {
  const hub = new EventHub(() => true, { memoryIntervalMs: 60 });
  const fake = fakeSource();
  hub.attach(PROJECT, fake.source as never);
  const frames = collect(hub);

  for (let i = 1; i <= 20; i++) fake.emitMemory(pulse(i));
  assert.deepEqual(
    memoryFrames(frames).map((item) => item.leafCount),
    [1],
    "the first pulse goes out at once",
  );

  await sleep(120);
  assert.deepEqual(
    memoryFrames(frames).map((item) => item.leafCount),
    [1, 20],
    "the rest collapse into one trailing frame with the newest pulse",
  );
  assert.equal(hub.memory(PROJECT)?.leafCount, 20);
  hub.close();
});

test("memory frames never enter the replay buffer or push Ticket events out", () => {
  const hub = new EventHub(() => true, { memoryIntervalMs: 0 });
  const fake = fakeSource();
  hub.attach(PROJECT, fake.source as never);
  const frames = collect(hub);

  for (let i = 0; i < 3; i++) fake.emitEvent();
  for (let i = 1; i <= HUB_BUFFER_EVENTS + 500; i++) fake.emitMemory(pulse(i));
  fake.emitEvent();

  assert.equal(memoryFrames(frames).length, HUB_BUFFER_EVENTS + 500);
  const replayed = hub.replay(PROJECT, 0);
  assert.deepEqual(
    replayed?.map((event) => event.seq),
    [1, 2, 3, 4],
    "every Ticket event is still replayable",
  );
  assert.ok(replayed?.every((event) => event.type === "ticket.seen"));
  hub.close();
});

test("a newly attached channel knows the current pulse and stops on detach", async () => {
  const hub = new EventHub(() => true, { memoryIntervalMs: 40 });
  const fake = fakeSource(pulse(7));
  hub.attach(PROJECT, fake.source as never);
  assert.equal(hub.memory(PROJECT)?.leafCount, 7);

  const frames = collect(hub);
  fake.emitMemory(pulse(8));
  fake.emitMemory(pulse(9));
  hub.detach(PROJECT);
  assert.equal(fake.memoryListening, false);
  await sleep(80);
  assert.deepEqual(
    memoryFrames(frames).map((item) => item.leafCount),
    [8],
    "the pending trailing frame is dropped once the project detaches",
  );
  assert.equal(hub.memory(PROJECT), undefined);
  hub.close();
});

test("sources without memory still attach", () => {
  const hub = new EventHub(() => true);
  const fake = fakeSource();
  const { subscribeMemory: _omit, memoryPulse: _alsoOmit, ...plain } = fake.source;
  hub.attach(PROJECT, plain as never);
  assert.equal(hub.memory(PROJECT), undefined);
  hub.close();
});
