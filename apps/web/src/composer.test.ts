import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketId } from "@eevee/protocol";
import {
  readSendShortcut,
  resolveEnterAction,
  type SendMoment,
  sendGate,
  writeSendShortcut,
} from "./composer-gates.ts";
import { insertMention, mentionGroups, referenceAt, startMention } from "./composer-mentions.ts";
import { queuedRowText } from "./composer-queue.ts";
import { compactInvocation, filterSlashCommands, slashQuery } from "./composer-slash.ts";
import { createCompositionGuard } from "./composition-guard.ts";
import {
  type Draft,
  draftMessage,
  emptyDraft,
  hasDraft,
  isLongPaste,
  readDraft,
  reviseDraft,
  routerDraftKey,
  submitDraft,
  withRequestId,
  writeDraft,
} from "./drafts.ts";
import { projectA, projectB } from "./test-projects.ts";

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}
const photo = { kind: "inline", name: "sketch.png", mimeType: "image/png", data: "AQID" } as const;
const paste = { kind: "paste", name: "Pasted text", text: "Keep this\r\n  exactly.\n" } as const;

test("ticket suggestions work next to Chinese text but not inside email addresses", () => {
  assert.deepEqual(referenceAt("跟进@更新", 5), { start: 2, end: 5, query: "更新" });
  assert.equal(referenceAt("foo@bar", 7), undefined);
});

test("the reference button starts a searchable mention at the caret without losing text", () => {
  for (const [text, caret, expected, cursor, query = ""] of [
    ["", 0, "@", 1],
    ["核对图表", 2, "核对@图表", 3],
    ["See this", 3, "See @this", 5],
    ["See this", 4, "See @this", 5],
    ["a@b", 3, "a@b @", 5],
    ["See @doc tomorrow", 8, "See @doc tomorrow", 8, "doc"],
  ] as const) {
    const next = startMention(text, caret);
    assert.deepEqual(next, { text: expected, cursor });
    assert.equal(referenceAt(next.text, next.cursor)?.query, query);
  }
});

test("file and ticket references reuse existing spaces at word boundaries", () => {
  const started = startMention("Check now", 5);
  const trigger = referenceAt(started.text, started.cursor);
  assert.ok(trigger);
  const file = { kind: "file", token: "" } as const;
  assert.equal(insertMention(started.text, trigger, file).text, "Check now");

  const text = "Check @ now";
  const reference = referenceAt(text, 7);
  assert.ok(reference);
  const ticket = { kind: "ticket", token: '@"Results"' } as const;
  assert.deepEqual(insertMention(text, reference, ticket), {
    text: 'Check @"Results" now',
    cursor: 17,
  });
  assert.deepEqual(insertMention("Check @\nnext", reference, ticket), {
    text: 'Check @"Results"\nnext',
    cursor: 16,
  });
});

test("drafts round-trip losslessly under context keys, tolerate corruption, and track overflow", () => {
  const s = storage();
  const router = routerDraftKey(projectA);
  const other = routerDraftKey(projectB);
  assert.equal(router, `eevee:draft:router:${projectA}`);
  const draft = { text: "  Unsent\n", attachments: [photo, paste] };
  writeDraft(s, router, draft);
  writeDraft(s, other, { text: "Other project", attachments: [] });
  assert.deepEqual(readDraft(s, router), draft);
  assert.equal(readDraft(s, other).text, "Other project");
  writeDraft(s, router, emptyDraft());
  assert.equal(s.getItem(router), null);
  assert.equal(readDraft(s, other).text, "Other project");
  s.setItem("a", JSON.stringify({ text: "Keep me", attachments: [null, photo] }));
  assert.deepEqual(readDraft(s, "a"), { text: "Keep me", attachments: [photo] });
});

test("a rejected send keeps the draft, a successful send clears it, and requestId survives retries", async () => {
  const s = storage();
  const key = routerDraftKey(projectA);
  const draft: Draft = { text: "  Unsaved ", attachments: [photo, paste] };
  writeDraft(s, key, draft);
  await assert.rejects(
    submitDraft(
      draft,
      async () => {
        throw new Error("Offline");
      },
      () => writeDraft(s, key, emptyDraft()),
    ),
    /Offline/,
  );
  assert.deepEqual(readDraft(s, key), draft);
  await submitDraft(
    draft,
    async (v) => assert.deepEqual(v, draft),
    () => writeDraft(s, key, emptyDraft()),
  );
  assert.equal(s.getItem(key), null);
  let ids = 0;
  const withId = withRequestId({ text: "hello", attachments: [] }, () => `req-${++ids}`);
  writeDraft(s, key, withId);
  const restored = readDraft(s, key);
  assert.deepEqual(draftMessage(restored), {
    text: "hello",
    attachments: [],
    requestId: "req-1",
  });
  assert.equal(reviseDraft(restored, restored).requestId, "req-1");
  assert.equal(reviseDraft(restored, { ...restored, text: "hello!" }).requestId, undefined);
});

test("long paste thresholds, sendable drafts, and paste-to-router message", () => {
  assert.equal(isLongPaste("x".repeat(1_999)), false);
  assert.equal(isLongPaste("x".repeat(2_000)), true);
  for (const nl of ["\n", "\r\n", "\r"]) {
    assert.equal(isLongPaste(Array(39).fill("x").join(nl)), false);
    assert.equal(isLongPaste(Array(40).fill("x").join(nl)), true);
  }
  assert.equal(hasDraft({ text: " \n ", attachments: [] }), false);
  assert.equal(hasDraft({ text: "", attachments: [photo] }), true);
  assert.deepEqual(draftMessage({ text: "Prompt", attachments: [paste, photo] }), {
    text: `Prompt\n\n${paste.text}`,
    attachments: [photo],
  });
});

test("mention groups rank exact/prefix/substring, skip closed tickets, and insert cleanly", () => {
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
      { id: TicketId.from(1), title: "Road", status: "done" },
      { id: TicketId.from(2), title: "Roadmap review", status: "review" },
      { id: TicketId.from(3), title: "Road trip", status: "stopped" },
      { id: TicketId.from(4), title: "Road", status: "draft" },
    ],
    [file("draft.txt", "roadmap"), file("road", "docs"), file("other.txt", "docs")],
  );
  assert.deepEqual(
    groups.map(({ label }) => label),
    ["Open Tickets", "Workspace Files"],
  );
  assert.deepEqual(
    groups[0].items.map(({ token }) => token),
    ['@"Road"', '@"Roadmap review"'],
  );
  assert.deepEqual(insertMention("@REA", { start: 0, end: 4 }, { kind: "file", token: "" }), {
    text: "",
    cursor: 0,
  });
  assert.deepEqual(
    insertMention("See @REA", { start: 4, end: 8 }, { kind: "ticket", token: '@"Read me"' }),
    {
      text: 'See @"Read me" ',
      cursor: 15,
    },
  );
});

const moment = (patch: Partial<SendMoment> = {}): SendMoment => ({
  hasDraft: true,
  hasImageAttachment: false,
  submitting: false,
  attaching: false,
  compactWithAttachments: false,
  textTooLong: false,
  attachmentsFull: false,
  modelSupportsImages: true,
  ...patch,
});

test("send gates: empty/submitting/too-long are silent, first active rule tips, others block", () => {
  const blocked = sendGate(
    moment({
      hasDraft: false,
      blockReason: "Choose a default Router model.",
      compactWithAttachments: true,
    }),
  );
  assert.equal(blocked.gate?.code, "blocked");
  assert.equal(blocked.gate?.tip, "Choose a default Router model.");
  assert.equal(blocked.sendDisabled, true);
  for (const patch of [{ submitting: true }, { textTooLong: true }]) {
    const r = sendGate(moment(patch));
    assert.equal(r.gate, undefined);
    assert.equal(r.sendDisabled, false);
  }
  const codes: [Partial<SendMoment>, string][] = [
    [{ hasImageAttachment: true, modelSupportsImages: false }, "model_does_not_support_images"],
    [{ compactWithAttachments: true }, "compact_with_attachments"],
    [{ attaching: true }, "attaching"],
    [{ textTooLong: true, attachmentsFull: true }, "too_long_full"],
  ];
  for (const [patch, code] of codes) assert.equal(sendGate(moment(patch)).gate?.code, code);
});

test("enter action follows preference and touch forcing; shortcut preference persists", () => {
  const act = (pref: "enter" | "mod_enter", shift: boolean, mod: boolean, coarse = false) =>
    resolveEnterAction({ shift, mod, pref, coarsePointer: coarse });
  assert.equal(act("enter", false, false), "send");
  assert.equal(act("enter", true, false), "newline");
  assert.equal(act("enter", false, true), "send");
  assert.equal(act("mod_enter", false, false), "newline");
  assert.equal(act("mod_enter", false, true), "send");
  assert.equal(act("mod_enter", true, true), "send");
  assert.equal(act("enter", false, false, true), "newline");
  assert.equal(act("enter", false, true, true), "send");
  const s = storage();
  assert.equal(readSendShortcut(s), "enter");
  writeSendShortcut("mod_enter", s);
  assert.equal(readSendShortcut(s), "mod_enter");
  writeSendShortcut("enter", s);
  assert.equal(readSendShortcut(s), "enter");
});

test("slash commands only open for a command token and rank exact, name, then description", () => {
  const commands = [
    { token: "/compact", description: "Summarize current review" },
    { token: "/skill:review", description: "Inspect a change" },
    { token: "/review-notes", description: "Generate notes" },
    { token: "/review", description: "Start a review" },
  ];
  assert.equal(slashQuery("/", 1), "");
  assert.equal(slashQuery("Use /rev", 8), undefined);
  assert.equal(slashQuery("/review args", 12), undefined);
  assert.deepEqual(
    filterSlashCommands(commands, "REVIEW").map(({ token }) => token),
    ["/review", "/review-notes", "/skill:review", "/compact"],
  );
  assert.deepEqual(filterSlashCommands(commands, "skill:"), [commands[1]]);
  assert.deepEqual(compactInvocation(" /compact preserve goals "), {
    instructions: "preserve goals",
  });
  assert.equal(compactInvocation("/compact-more"), undefined);
});

test("WebKit composition guard swallows only the Enter right after compositionend", () => {
  let time = 1000;
  const guard = (webkit = true) => createCompositionGuard({ webkit, now: () => time });
  const g = guard();
  assert.equal(g.swallowKeyDown("Enter"), false);
  g.markCompositionEnd();
  time = 1100;
  assert.equal(g.swallowKeyDown("Enter"), true);
  assert.equal(g.swallowKeyDown("Enter"), false);
  const plain = guard(false);
  plain.markCompositionEnd();
  assert.equal(plain.swallowKeyDown("Enter"), false);
});

test("an image-only queued send preserves timing and identity on retry until the user edits it", () => {
  const s = storage();
  const key = routerDraftKey(projectA);
  const first = withRequestId({ text: "", attachments: [photo] }, () => "req-follow", "followUp");
  writeDraft(s, key, first);
  const saved = readDraft(s, key);
  assert.deepEqual(draftMessage(withRequestId(saved, () => "other")), {
    text: "",
    attachments: [photo],
    mode: "followUp",
    requestId: "req-follow",
  });
  const changed = reviseDraft(saved, { ...saved, text: "New direction" });
  assert.deepEqual(draftMessage(changed), { text: "New direction", attachments: [photo] });
});

test("Alt+Enter queues only during a live turn, respecting line breaks and touch preference otherwise", () => {
  const keys = {
    pref: "enter" as const,
    shift: false,
    mod: false,
    coarsePointer: false,
    alt: true,
  };
  assert.equal(resolveEnterAction({ ...keys, canFollowUp: true }), "followUp");
  assert.equal(resolveEnterAction({ ...keys, canFollowUp: false }), "send");
  assert.equal(resolveEnterAction({ ...keys, shift: true, canFollowUp: true }), "newline");
  assert.equal(
    resolveEnterAction({ ...keys, coarsePointer: true, alt: false, canFollowUp: true }),
    "newline",
  );
});

test("queued rows show a file's name, not its embedded contents", () => {
  const text = '<file name="notes.md" type="text/markdown" size="9">\nsecret body\n</file>';
  const row = queuedRowText({ text }, "Attachment");
  assert.match(row, /notes\.md/);
  assert.doesNotMatch(row, /secret body/);
});
