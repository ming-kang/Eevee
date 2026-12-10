import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectActivitySummary } from "@eevee/protocol";
import {
  attentionBadge,
  attentionEvents,
  attentionTitle,
  notificationsEnabled,
  setNotificationsEnabled,
} from "./attention.ts";

const summary = (
  projectId: string,
  pendingInboxCount = 0,
  runningWorkerCount = 0,
  failedCount = 0,
): ProjectActivitySummary => ({
  projectId,
  routerActivity: "idle",
  runningWorkerCount,
  pendingInboxCount,
  failedCount,
});

test("badge totals pending inbox items across projects", () => {
  assert.equal(attentionBadge({}), 0);
  assert.equal(
    attentionBadge({ a: summary("a", 2), b: summary("b", 0, 3), c: summary("c", 1) }),
    3,
  );
  assert.equal(attentionTitle(0), "Eevee");
  assert.equal(attentionTitle(2), "(2) Eevee");
});

test("events fire only on increases and finishes, never for a first snapshot", () => {
  const before = { a: summary("a", 0, 2, 0), b: summary("b", 1, 0, 0) };
  assert.deepEqual(attentionEvents({}, before), []);
  const after = { a: summary("a", 2, 1, 0), b: summary("b", 1, 0, 1), c: summary("c", 3) };
  assert.deepEqual(attentionEvents(before, after), [
    { kind: "inbox", projectId: "a", count: 2 },
    { kind: "worker-finished", projectId: "a" },
    { kind: "worker-failed", projectId: "b" },
  ]);
  assert.deepEqual(attentionEvents(after, after), []);
});

test("notification preference defaults off and persists", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  assert.equal(notificationsEnabled(storage), false);
  setNotificationsEnabled(true, storage);
  assert.equal(notificationsEnabled(storage), true);
  setNotificationsEnabled(false, storage);
  assert.equal(notificationsEnabled(storage), false);
});
