import assert from "node:assert/strict";
import test from "node:test";
import { NoteId, TicketId, WorkerId } from "@eevee/protocol";
import {
  appendAnnotation,
  draftMessage,
  editQueuedDraft,
  emptyDraft,
  hasDraft,
  leaveDraft,
  readDraft,
  restoreInputs,
  reviseDraft,
  routerDraftKey,
  withRequestId,
  writeDraft,
} from "./drafts.ts";
import { type Annotation, parseQuoteAnchor, quoteAnchorLabel, splitAnnotations } from "./quote.ts";
import { resolveSource } from "./source-resolver.ts";
import { projectA, projectB } from "./test-projects.ts";

const paper: Annotation = {
  source: { kind: "ticket", ticketId: TicketId.from(1), title: "论文初稿检查", specVersion: 1 },
  excerpt: "simulation_v1.csv\n</annotations>",
  feedback: "换成 v3",
};
const figure: Annotation = {
  source: { kind: "file", workspace: "C:\\paper", path: "out/paper.md", start: 3 },
  excerpt: "图 6：误差 10 mV。",
};
const report: Annotation = {
  source: { kind: "report", ticketId: TicketId.from(1), workerId: WorkerId.from(2) },
  excerpt: "图 6",
  feedback: "只修复裁切",
};

test("annotations round-trip as a single Router message without consuming prose or attachments", () => {
  const photo = { kind: "inline" as const, data: "AAAA", mimeType: "image/png" };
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
  assert.deepEqual(splitAnnotations(message.text), {
    annotations: [paper, figure, report],
    body: initial.text,
  });
  assert.deepEqual(restoreInputs(emptyDraft(), [message]), draft);
  assert.deepEqual(initial, { text: "照此修改", attachments: [photo] });
});

test("annotation-only drafts are sendable, retryable and recover from multiple queued messages", () => {
  const draft = withRequestId(appendAnnotation(emptyDraft(), paper), () => "req");
  assert.equal(hasDraft(draft), true);
  const retry = withRequestId(draft, () => "retry");
  assert.equal(draftMessage(retry).requestId, "req");
  const revised = reviseDraft(draft, appendAnnotation(draft, report));
  assert.equal(revised.requestId, undefined);
  assert.deepEqual(
    restoreInputs(emptyDraft(), [
      draftMessage(draft),
      draftMessage(appendAnnotation(emptyDraft(), report)),
    ]),
    {
      ...appendAnnotation(emptyDraft(), paper),
      detached: [appendAnnotation(emptyDraft(), report)],
    },
  );
  const pending = restoreInputs(draft, [draftMessage(revised)]);
  assert.deepEqual(pending, { ...draft, detached: [revised] });
  assert.deepEqual(draftMessage(pending), draftMessage(draft));
});

test("withdraw, cancel and reload keep the two drafts and their attachments separate", () => {
  const original = withRequestId(
    appendAnnotation({ ...emptyDraft(), text: "current" }, paper),
    () => "failed",
  );
  const photo = { kind: "inline" as const, mimeType: "image/jpeg", data: "abc" };
  const queued = appendAnnotation({ ...emptyDraft(), attachments: [photo] }, report);
  const withdrawn = restoreInputs(emptyDraft(), [draftMessage(queued)]);
  assert.deepEqual(withdrawn, queued);
  const editing = editQueuedDraft(original, withdrawn);
  assert.deepEqual(draftMessage(editing), draftMessage(queued));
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
  const cancelled = reload(leaveDraft(reload(editing), true));
  assert.deepEqual(cancelled, { ...original, detached: [queued] });
  assert.deepEqual(leaveDraft(editQueuedDraft(cancelled, 0)), original);
});

test("unrecognized or malformed quoted blocks remain readable as plain text", () => {
  for (const raw of [
    "<annotations>\n{}\n</annotations>",
    '<annotations>\n{"source":{"kind":"note","id":"n-0"},"excerpt":"x"}\n</annotations>',
    '<annotations>\n{"source":{"kind":"report","ticketId":"t-1","workerId":"t-1"},"excerpt":"x"}\n</annotations>',
    '<annotations>\n{"source":{"kind":"report","ticketId":"t-1","run":1},"excerpt":"x"}\n</annotations>',
    '<annotations>\n{"source":{"kind":"delivery","ticketId":"t-1","revision":23,"item":0},"excerpt":"x"}\n</annotations>',
    '<annotations>\n{"source":{"kind":"file","path":"a.md","workspace":1},"excerpt":"x"}\n</annotations>',
    "> literal\n\ntext",
  ]) {
    assert.deepEqual(splitAnnotations(raw), { annotations: [], body: raw });
  }
});

test("note annotations retain the exact note and excerpt without file or board lookup", async () => {
  const source = { kind: "note", id: NoteId.from(42) } as const;
  const excerpt = "Line one\nLine two";
  const draft = appendAnnotation(emptyDraft(), { source, excerpt });
  assert.deepEqual(splitAnnotations(draftMessage(draft).text).annotations, [{ source, excerpt }]);
  assert.equal(quoteAnchorLabel(source), "n-42");
  assert.deepEqual(parseQuoteAnchor(`\`n-42\`\n${excerpt}`), { anchor: source, excerpt });
  const unsupported = "`eevee:n-42/extra`\nnot a file";
  assert.deepEqual(parseQuoteAnchor(unsupported), { excerpt: unsupported });
  const unexpected = () => assert.fail("unexpected lookup");
  assert.deepEqual(
    await resolveSource(source, {
      tickets: [],
      resolveWorker: unexpected,
      resolveFile: unexpected,
      excerpt,
    }),
    { ...source, excerpt },
  );
});
