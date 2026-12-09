import assert from "node:assert/strict";
import { test } from "node:test";
import { mentionGroups } from "./composer-mentions.ts";
import {
  type Draft,
  emptyDraft,
  hasDraft,
  isLongPaste,
  readDraft,
  readDraftOverflow,
  reviseDraft,
  routerDraftKey,
  routerDraftMessage,
  submitDraft,
  withRequestId,
  workerDraftKey,
  writeDraft,
  writeDraftOverflow,
} from "./drafts.ts";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}

const photo = { kind: "inline", name: "sketch.png", mimeType: "image/png", data: "AQID" } as const;
const paste = { kind: "paste", name: "Pasted text", text: "Keep this\r\n  exactly.\n" } as const;

test("drafts round-trip losslessly under context-specific keys", () => {
  const storage = memoryStorage();
  const router = routerDraftKey("a");
  const worker = workerDraftKey("a", "w");
  assert.equal(router, "eevee:draft:router:a");
  assert.equal(worker, "eevee:draft:worker:a:w");
  const draft = { text: "  Unsent\n", attachments: [photo, paste] };
  writeDraft(storage, router, draft);
  writeDraft(storage, worker, { text: "Worker follow-up", attachments: [] });
  assert.deepEqual(readDraft(storage, router), draft);
  assert.equal(readDraft(storage, worker).text, "Worker follow-up");
  for (const key of [routerDraftKey("b"), workerDraftKey("b", "w"), workerDraftKey("a", "v")])
    assert.deepEqual(readDraft(storage, key), emptyDraft());
  writeDraft(storage, router, emptyDraft());
  assert.equal(storage.getItem(router), null);
  assert.equal(readDraft(storage, worker).text, "Worker follow-up");
});

test("missing or malformed storage does not prevent composing", () => {
  const storage = memoryStorage();
  storage.setItem("a", "{");
  assert.deepEqual(readDraft(storage, "a"), emptyDraft());
  storage.setItem(
    "a",
    JSON.stringify({ text: "Keep me", attachments: [null, photo, { kind: "inline" }] }),
  );
  assert.deepEqual(readDraft(storage, "a"), { text: "Keep me", attachments: [photo] });
});

test("overflow keeps the draft key and fallback text without affecting other contexts", () => {
  const storage = memoryStorage();
  const key = routerDraftKey("a");
  writeDraftOverflow(storage, key, "Pending");
  assert.equal(readDraftOverflow(storage, key), true);
  assert.equal(readDraftOverflow(storage, routerDraftKey("b")), false);
  assert.deepEqual(readDraft(storage, key), { text: "Pending", attachments: [] });
  writeDraft(storage, key, emptyDraft());
  assert.equal(readDraftOverflow(storage, key), false);
});

test("a rejected send leaves the persisted draft intact, including all attachments", async () => {
  const storage = memoryStorage();
  const key = routerDraftKey("a");
  const draft: Draft = { text: "  Unsaved ", attachments: [photo, paste] };
  const clear = () => writeDraft(storage, key, emptyDraft());
  writeDraft(storage, key, draft);
  await assert.rejects(
    submitDraft(
      draft,
      async () => {
        throw new Error("Offline");
      },
      clear,
    ),
    /Offline/,
  );
  assert.deepEqual(readDraft(storage, key), draft);
  await submitDraft(draft, async (value) => assert.deepEqual(value, draft), clear);
  assert.equal(storage.getItem(key), null);
});

test("long paste uses inclusive length and line thresholds on all newline styles", () => {
  assert.equal(isLongPaste("x".repeat(1_999)), false);
  assert.equal(isLongPaste("x".repeat(2_000)), true);
  for (const newline of ["\n", "\r\n", "\r"]) {
    assert.equal(isLongPaste(Array(39).fill("x").join(newline)), false);
    assert.equal(isLongPaste(Array(40).fill("x").join(newline)), true);
  }
});

test("attachments count as a sendable draft, and pasted text reaches the Router inline", () => {
  assert.equal(hasDraft({ text: " \n ", attachments: [] }), false);
  assert.equal(hasDraft({ text: "", attachments: [photo] }), true);
  assert.deepEqual(routerDraftMessage({ text: "Prompt", attachments: [paste, photo] }), {
    text: `Prompt\n\n${paste.text}`,
    attachments: [photo],
  });
  assert.equal(routerDraftMessage({ text: "", attachments: [paste] }).text, paste.text);
});

test("mention groups rank exact then prefix then substring, omitting closed tickets and unrelated files", () => {
  const file = (name: string, dir: string) => ({
    workspace: 0,
    path: `${dir}/${name}`,
    label: `${dir}/${name}`,
    name,
    dir,
    size: 10,
    mimeType: "text/plain",
  });
  const groups = mentionGroups(
    "RoAd",
    [
      { id: "early", title: "Project roadmap" },
      { id: "unrelated", title: "Operations" },
      { id: "prefix", title: "Roadmap" },
      { id: "exact", title: "Road" },
    ],
    [
      { id: "tk-00000000", title: "Road", status: "done" },
      { id: "tk-00000001", title: "Roadmap review", status: "open" },
    ],
    [file("draft.txt", "roadmap"), file("road", "docs"), file("other.txt", "docs")],
  );

  assert.deepEqual(
    groups.map(({ label }) => label),
    ["Notes", "Open Tickets", "Workspace Files"],
  );
  assert.deepEqual(
    groups[0].items.map(({ token }) => token),
    ['@"Road"', '@"Roadmap"', '@"Project roadmap"'],
  );
  assert.deepEqual(
    groups[1].items.map(({ token }) => token),
    ['@"Roadmap review"'],
  );
  assert.deepEqual(
    groups[2].items.map(({ label }) => label),
    ["docs/road", "roadmap/draft.txt"],
  );
  const initial = mentionGroups("", [{ id: "id", title: "Note" }], [], []);
  assert.equal(initial[0].items.length, 1);
  assert.equal(initial[1].items.length, 0);
});

test("a send attempt keeps one requestId across retries until the draft content changes", () => {
  const storage = memoryStorage();
  const key = routerDraftKey("a");
  let ids = 0;
  const draft = withRequestId({ text: "hello", attachments: [] }, () => `req-${++ids}`);
  assert.equal(
    withRequestId(draft, () => `req-${++ids}`),
    draft,
  );
  writeDraft(storage, key, draft);
  const restored = readDraft(storage, key);
  assert.equal(restored.requestId, "req-1");
  assert.deepEqual(routerDraftMessage(restored), {
    text: "hello",
    attachments: [],
    requestId: "req-1",
  });
  assert.equal(reviseDraft(restored, { ...restored }).requestId, "req-1");
  assert.equal(reviseDraft(restored, { ...restored, text: "hello!" }).requestId, undefined);
});
