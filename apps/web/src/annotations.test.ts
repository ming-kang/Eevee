import assert from "node:assert/strict";
import test from "node:test";
import { TicketId } from "@eevee/protocol";
import {
  appendAnnotation,
  draftMessage,
  editQueuedDraft,
  emptyDraft,
  hasDraft,
  leaveDraft,
  readDraft,
  reviseDraft,
  routerDraftKey,
  withRequestId,
  writeDraft,
} from "./drafts.ts";
import type { Annotation } from "./quote.ts";
import { projectA, projectB } from "./test-projects.ts";

const paper: Annotation = {
  source: { kind: "ticket", ticketId: TicketId.from(1), title: "论文初稿检查" },
  excerpt: "simulation_v1.csv\n</annotations>",
  feedback: "换成 v3",
};
const figure: Annotation = {
  source: { kind: "file", workspace: "ws-paper", path: "out/paper.md", start: 3 },
  excerpt: "图 6：误差 10 mV。",
};
const report: Annotation = {
  source: {
    kind: "message",
    ticketId: TicketId.from(1),
    conversationId: 2,
    key: "14:0",
  },
  excerpt: "图 6",
  feedback: "只修复裁切",
};

test("annotations round-trip as a single Router message without consuming prose or attachments", () => {
  const photo = {
    kind: "asset" as const,
    name: "a.png",
    assetId: crypto.randomUUID(),
    size: 3,
    mimeType: "image/png",
  };
  const initial = { text: "照此修改", attachments: [photo] };
  const draft = appendAnnotation(
    appendAnnotation(appendAnnotation(initial, paper), figure),
    report,
  );
  const s = new Map<string, string>();
  const storage = {
    getItem: (k: string) => s.get(k) ?? null,
    setItem: (k: string, v: string) => s.set(k, v),
    removeItem: (k: string) => s.delete(k),
  };
  const key = routerDraftKey(projectA);
  writeDraft(storage, key, draft);
  assert.deepEqual(readDraft(storage, key), draft);
  assert.equal(hasDraft(readDraft(storage, routerDraftKey(projectB))), false);
  const message = draftMessage(draft);
  assert.deepEqual(message.attachments, [photo]);
  assert.deepEqual(message, draft);
  assert.deepEqual(initial, { text: "照此修改", attachments: [photo] });
});

test("annotation-only drafts are sendable, retryable and recover independently of the paused draft", () => {
  const draft = withRequestId(appendAnnotation(emptyDraft(), paper), () => "req");
  assert.equal(hasDraft(draft), true);
  const retry = withRequestId(draft, () => "retry");
  assert.equal(draftMessage(retry).requestId, "req");
  const revised = reviseDraft(draft, appendAnnotation(draft, report));
  assert.equal(revised.requestId, undefined);
  const editing = editQueuedDraft(draft, { id: 42, ...draftMessage(revised) });
  assert.deepEqual(draftMessage(editing), { ...draftMessage(revised), returnId: 42 });
  assert.deepEqual(leaveDraft(editing), draft);
});

test("withdraw, cancel and reload keep the two drafts and their attachments separate", () => {
  const original = withRequestId(
    appendAnnotation({ ...emptyDraft(), text: "current" }, paper),
    () => "failed",
  );
  const photo = {
    kind: "asset" as const,
    name: "a.png",
    assetId: crypto.randomUUID(),
    size: 3,
    mimeType: "image/png",
  };
  const queued = appendAnnotation({ ...emptyDraft(), attachments: [photo] }, report);
  const editing = editQueuedDraft(original, { id: 7, ...draftMessage(queued) });
  assert.deepEqual(draftMessage(editing), { ...draftMessage(queued), returnId: 7 });
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, v: string) => data.set(key, v),
    removeItem: (key: string) => data.delete(key),
  };
  const reload = (value: typeof editing) => {
    writeDraft(storage, "k", value);
    return readDraft(storage, "k");
  };
  assert.deepEqual(reload(editing), editing);
  assert.deepEqual(reload(leaveDraft(reload(editing))), original);
});

test("even valid XML remains verbatim in the draft, on send and after withdrawal", () => {
  const text = `  <annotations>\n${JSON.stringify(paper)}\n</annotations>\n\nbody  `;
  const editing = editQueuedDraft(emptyDraft(), { id: 8, text });
  assert.deepEqual(draftMessage(editing), { text, attachments: [], returnId: 8 });
  assert.deepEqual(draftMessage(appendAnnotation(editing, figure)), {
    text,
    attachments: [],
    returnId: 8,
    annotations: [figure],
  });
});
