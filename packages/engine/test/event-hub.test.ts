import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectEventListener } from "@eevee/core";
import { EventHub, HUB_BUFFER_EVENTS } from "../src/event-hub.ts";

const PROJECT = "p1";

test("live Router activity does not evict Ticket events from replay", () => {
  const hub = new EventHub(() => true);
  let events: ProjectEventListener | undefined;
  let seq = 0;
  hub.attach(PROJECT, {
    snapshot: async () => ({
      projectId: PROJECT,
      seq: 0,
      router: { activity: "idle" },
      today: [],
      tickets: [],
      questions: [],
    }),
    subscribeEvents: (listener) => {
      events = listener;
      return () => {
        events = undefined;
      };
    },
    get eventSeq() {
      return seq;
    },
  });
  assert.deepEqual(hub.replay(PROJECT, 0), []);
  assert.ok(events);
  seq = 1;
  const seen = {
    seq,
    v: 1,
    at: 1,
    ticketId: "tk-12345678",
    type: "ticket.seen",
    data: {},
  } as const;
  events.event?.(seen);
  for (let i = 0; i <= HUB_BUFFER_EVENTS; i++) {
    events.live?.({ activity: i % 2 === 0 ? "running" : "idle" });
  }
  assert.deepEqual(hub.replay(PROJECT, 0), [seen]);
  hub.close();
});
