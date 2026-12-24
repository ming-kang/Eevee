import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectActivitySummary } from "@eevee/protocol";
import {
  createReplyReads,
  firstMissedKey,
  hasUnreadReply,
  type ReplyWatch,
  watchReplies,
} from "./reply-reads.ts";
import { projectA, projectB } from "./test-projects.ts";
import type { TranscriptItem } from "./transcript.ts";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

const replied = (at?: number): ProjectActivitySummary => ({
  projectId: projectA,
  routerActivity: "idle",
  runningTicketCount: 0,
  pendingQuestionCount: 0,
  blockedTicketCount: 0,
  ...(at !== undefined && { lastRouterReplyAt: at }),
});

test("a project starts out read and remembers what was read across windows", () => {
  const storage = memoryStorage();
  const reads = createReplyReads(storage);
  const unread = (at: number) => hasUnreadReply(replied(at), reads.snapshot());
  assert.equal(unread(100), false);
  reads.adopt({ [projectA]: replied(100) });
  assert.equal(unread(100), false);
  assert.equal(unread(101), true);

  const elsewhere = createReplyReads(storage);
  elsewhere.mark(projectA, 101);
  reads.reload();
  assert.equal(unread(101), false);
  reads.mark(projectA, 50);
  assert.equal(reads.snapshot()[projectA], 101);
  reads.adopt({ [projectA]: replied(500) });
  assert.equal(unread(500), true);
  reads.forget(projectA);
  reads.adopt({ [projectB]: { ...replied(), projectId: projectB } });
  assert.deepEqual(createReplyReads(storage).snapshot(), { [projectB]: 0 });
});

test("only replies that arrived out of sight are marked as missed", () => {
  let watch: ReplyWatch | undefined;
  const see = (latest: number, read: number, watching: boolean) => {
    watch = watchReplies(watch, { latest, read, watching });
    return watch.missedSince;
  };
  assert.equal(see(10, 10, true), undefined);
  assert.equal(see(20, 10, true), undefined);
  assert.equal(see(20, 20, false), undefined);
  assert.equal(see(30, 20, false), 20);
  assert.equal(see(40, 20, false), 20);
  assert.equal(see(40, 20, true), 20);
  assert.equal(see(50, 40, true), 20);
  assert.equal(see(50, 50, false), 20);
  assert.equal(see(50, 50, true), undefined);
  assert.equal(watchReplies(undefined, { latest: 9, read: 5, watching: true }).missedSince, 5);
});

test("the divider sits above the work that led to the first missed reply", () => {
  const reply = (key: string, at: number): TranscriptItem => ({
    kind: "assistant",
    key,
    text: key,
    at,
  });
  const work: TranscriptItem = {
    kind: "worked",
    key: "w",
    steps: [],
    live: false,
    autoOpen: false,
  };
  const items: TranscriptItem[] = [
    reply("a", 10),
    { kind: "user", key: "u", text: "next", at: 11 },
    work,
    reply("b", 20),
    reply("c", 30),
  ];
  assert.equal(firstMissedKey(items, 10), "w");
  assert.equal(firstMissedKey(items, 20), "c");
  assert.equal(firstMissedKey(items, 30), undefined);
  assert.equal(firstMissedKey(items, undefined), undefined);
});
