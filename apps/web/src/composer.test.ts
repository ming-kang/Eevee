import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type ConversationViewPayload, TicketId } from "@eevee/protocol";
import { EeveeConnectionError } from "@eevee/protocol/client";
import {
  readSendShortcut,
  resolveEnterAction,
  sendGate,
  writeSendShortcut,
} from "./composer-gates.ts";
import { recallMessage, sentMessages } from "./composer-history.ts";
import {
  fileMention,
  insertMention,
  mentionGroups,
  referenceAt,
  startMention,
} from "./composer-mentions.ts";
import { assetRequest, filesInPaste, sortAttachments } from "./composer-paste.ts";
import { isEmptyQueueEdit, pendingUserInputs, queuedRowText, queueView } from "./composer-queue.ts";
import { compactInvocation, filterSlashCommands, slashQuery } from "./composer-slash.ts";
import { createCompositionGuard } from "./composition-guard.ts";
import {
  draftMessage,
  editQueuedDraft,
  emptyDraft,
  hasDraft,
  isLongPaste,
  leaveDraft,
  readDraft,
  readDraftOverflow,
  reviseDraft,
  routerDraftKey,
  withRequestId,
  writeDraft,
  writeDraftOverflow,
} from "./drafts.ts";
import { matchedCharacters } from "./matched-characters.ts";
import { projectA, projectB } from "./test-projects.ts";
import { clearProjectDrafts, getDraftStore } from "./use-draft.ts";
import { roots } from "./workspace-fixture.test-helper.ts";

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}
const photo = {
  kind: "asset",
  name: "sketch.png",
  mimeType: "image/png",
  assetId: crypto.randomUUID(),
  size: 3,
} as const;
const paste = { kind: "paste", name: "Pasted text", text: "Keep this\r\n  exactly.\n" } as const;

test("ticket suggestions work next to Chinese text but not inside email addresses", () => {
  assert.deepEqual(referenceAt("跟进@更新", 5), { start: 2, end: 5, query: "更新" });
  assert.equal(referenceAt("foo@bar", 7), undefined);
});

test("the mention button starts a search at the caret without losing text", () => {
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
  assert.equal(insertMention(started.text, trigger, "").text, "Check now");
  assert.deepEqual(insertMention(started.text, trigger, "docs/plan.md"), {
    text: "Check @docs/plan.md now",
    cursor: 20,
  });

  const text = "Check @ now";
  const reference = referenceAt(text, 7);
  assert.ok(reference);
  const ticket = TicketId.from(17);
  assert.deepEqual(insertMention(text, reference, ticket), {
    text: "Check @t-17 now",
    cursor: 12,
  });
  assert.deepEqual(insertMention("Check @\nnext", reference, ticket), {
    text: "Check @t-17\nnext",
    cursor: 11,
  });
});

test("drafts round-trip losslessly under context keys, tolerate corruption, and track overflow", () => {
  const s = storage();
  const router = routerDraftKey(projectA);
  const other = routerDraftKey(projectB);
  assert.equal(router, `eevee:draft:router:${projectA}`);
  const file = {
    kind: "local",
    name: "copy.zip",
    path: "/home/test/copy.zip",
    size: 500_000_001,
    modifiedAt: 1,
  } as const;
  const draft = { text: "  Unsent\n", attachments: [photo, paste, file] };
  writeDraft(s, router, draft);
  writeDraft(s, other, { text: "Other project", attachments: [] });
  assert.deepEqual(readDraft(s, router), draft);
  assert.equal(readDraft(s, other).text, "Other project");
  writeDraft(s, router, emptyDraft());
  assert.equal(s.getItem(router), null);
  assert.equal(readDraft(s, other).text, "Other project");
  s.setItem("a", JSON.stringify({ text: "Keep me", attachments: [null, photo] }));
  assert.deepEqual(readDraft(s, "a"), { text: "Keep me", attachments: [photo] });
  assert.equal(writeDraftOverflow(s, router), true);
  assert.equal(readDraftOverflow(s, router), true);
  assert.deepEqual(readDraft(s, router), emptyDraft());
});

test("retry sends exactly the same message and timing, then resumes the previous draft", async (t) => {
  t.after(() => clearProjectDrafts(projectA));
  const store = getDraftStore(routerDraftKey(projectA));
  const paused = { text: "Work in progress", attachments: [] };
  store.swap(() => ({ text: "  Unsent ", attachments: [photo, paste], paused }));
  const attempts: ReturnType<typeof draftMessage>[] = [];
  await store.send(async (draft) => {
    attempts.push(draftMessage(draft));
    throw new EeveeConnectionError();
  }, "followUp");
  const failed = store.snapshot();
  assert.equal(failed.error?.offline, true);
  assert.ok(failed.draft.requestId);
  assert.equal(failed.draft.mode, "followUp");
  assert.deepEqual(failed.draft.attachments, [photo, paste]);
  await store.send(async (draft) => {
    attempts.push(draftMessage(draft));
  });
  assert.deepEqual(attempts, [draftMessage(failed.draft), draftMessage(failed.draft)]);
  assert.deepEqual(store.snapshot().draft, paused);
  assert.equal(store.snapshot().error, undefined);
});

test("a failed submission no longer offers a retry after editing the draft", async (t) => {
  t.after(() => clearProjectDrafts(projectA));
  const store = getDraftStore(routerDraftKey(projectA));
  store.change((draft) => ({ ...draft, text: "First" }));
  await store.send(async () => {
    throw new EeveeConnectionError();
  });
  assert.equal(store.snapshot().error?.offline, true);
  store.change((draft) => ({ ...draft, text: "Second" }));
  assert.equal(store.snapshot().error, undefined);
  assert.equal(store.snapshot().draft.requestId, undefined);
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
    pastes: [{ name: paste.name, length: paste.text.length }],
    attachments: [photo],
  });
});

test("Ticket selections identify the exact Ticket even when the titles coincide", () => {
  const [tickets] = mentionGroups(
    "plan",
    [2, 8].map((n) => ({
      id: TicketId.from(n),
      title: "Plan",
      status: "open" as const,
    })),
    [],
  );
  assert.deepEqual(
    tickets.items.map(({ key }) => insertMention("看@plan", { start: 1, end: 6 }, key).text),
    ["看@t-2 ", "看@t-8 "],
  );
  assert.deepEqual(labels(tickets.items), ["t-2 · Plan", "t-8 · Plan"]);
});

const file = (name: string, dir: string, root = "") => ({
  workspace: "ws-app" as const,
  path: `${dir}/${name}`,
  label: `${root}${dir}/${name}`,
  name,
  dir,
  size: 10,
  mimeType: "text/plain",
});

test("mentions rank Tickets, keep the Engine's file matches, and offer closed Tickets last", () => {
  const groups = mentionGroups(
    "RoAd",
    [
      { id: TicketId.from(1), title: "Road", closedAt: 10 },
      { id: TicketId.from(2), title: "Roadmap review" },
      { id: TicketId.from(3), title: "Road trip", closedAt: 20 },
      { id: TicketId.from(4), title: "Road" },
    ],
    [file("draft.txt", "roadmap"), file("render-old-attempts.ts", "src")],
  );
  assert.deepEqual(
    groups.map(({ label }) => label),
    ["Open Tickets", "Workspace files", "Closed Tickets"],
  );
  assert.deepEqual(labels(groups[0].items), ["t-4 · Road", "t-2 · Roadmap review"]);
  assert.deepEqual(labels(groups[1].items), ["roadmap/draft.txt", "src/render-old-attempts.ts"]);
  assert.deepEqual(labels(groups[2].items), ["t-1 · Road", "t-3 · Road trip"]);
  assert.deepEqual(insertMention("See @REA", { start: 4, end: 8 }, TicketId.from(2)), {
    text: "See @t-2 ",
    cursor: 9,
  });
});

function labels(items: ReturnType<typeof mentionGroups>[number]["items"]) {
  return items.map((item) => (item.kind === "ticket" ? item.label : item.file.label));
}

test("a chosen file stays in the sentence as a path the Engine resolves", () => {
  assert.equal(fileMention(file("backoff.ts", "src")), "src/backoff.ts");
  assert.equal(fileMention(file("my notes.md", "docs")), '"docs/my notes.md"');
  assert.equal(fileMention(file("index.ts", "@types")), '"@types/index.ts"');
  assert.equal(fileMention({ label: "t-17", path: "t-17" }), '"t-17"');
  assert.equal(fileMention(file('a"b.md', "docs")), undefined);
  const shared = file("index.ts", "src", "api/");
  assert.equal(fileMention(shared, roots("C:\\work\\api", "C:\\work\\web")), "api/src/index.ts");
  assert.equal(fileMention(shared, roots("/work/api", "/old/api/")), undefined);
  assert.deepEqual(insertMention("把@back的逻辑搬走", { start: 1, end: 6 }, "src/backoff.ts"), {
    text: "把 @src/backoff.ts 的逻辑搬走",
    cursor: 18,
  });
});

test("full-width @ and / open their menus, but a Chinese comma does not", () => {
  assert.equal(referenceAt("看看＠计划", 5)?.query, "计划");
  assert.equal(slashQuery("、comp", 5), undefined);
  assert.equal(slashQuery("、", 1), undefined);
  assert.equal(slashQuery("／", 1), "");
  assert.equal(slashQuery("先看、再说", 5), undefined);
});

const picture = { name: "image.png", size: 10, type: "image/png" };

test("pasting keeps the text a spreadsheet copied and takes files copied from a folder", () => {
  assert.deepEqual(filesInPaste([picture], "Name\tTotal\nEevee\t3"), []);
  assert.deepEqual(filesInPaste([picture], ""), [picture]);
  const log = { name: "engine.log", size: 10, type: "text/plain" };
  assert.deepEqual(filesInPaste([log, picture], "/tmp/engine.log\n/tmp/image.png\n"), [
    log,
    picture,
  ]);
});

test("imports keep every original including duplicate names and reject oversized photos before upload", () => {
  const zip = { name: "demo.zip", size: 500_000_000, type: "" };
  const photo = { name: "beach.jpg", size: 500_000_001, type: "image/jpeg" };
  const pictures = Array.from({ length: 6 }, (_, size) => ({ ...picture, size: size + 1 }));
  assert.deepEqual(sortAttachments([zip, photo, ...pictures]), {
    accepted: [zip, ...pictures],
    oversized: [photo],
  });
  const { requestId, ...metadata } = assetRequest(zip);
  assert.deepEqual(metadata, {
    name: zip.name,
    size: zip.size,
    mimeType: "application/octet-stream",
  });
  assert.notEqual(requestId, assetRequest(zip).requestId);
  assert.equal(assetRequest(picture).mimeType, picture.type);
});

test("large local references keep their paths alongside same-named imports and typed text", () => {
  const local = {
    kind: "local",
    path: "/first/sketch.png",
    name: photo.name,
    size: 5_000_000_000,
    modifiedAt: 123,
  } as const;
  const draft = {
    text: "Compare these files",
    attachments: [local, photo, { ...local, path: "/second/sketch.png" }],
  };
  const s = storage();
  writeDraft(s, "draft", draft);
  const restored = readDraft(s, "draft");
  assert.equal(sendGate(restored, {}).kind, "message");
  assert.deepEqual(draftMessage(restored), draft);
});

test("arrow keys walk through sent messages and back to an empty message", () => {
  const user = (id: number, content: string) => ({
    id,
    kind: "pi.user",
    model: [{ role: "user", content, timestamp: 0 }],
  });
  const entries = [
    user(1, "First"),
    user(2, "Second"),
    user(3, "Second"),
    { ...user(4, "expanded"), kind: "eevee.input", data: { text: "  /hold test\n" } },
  ];
  const sent = sentMessages(entries as unknown as ConversationViewPayload["entries"]);
  assert.equal(sent.pop(), "  /hold test\n");
  assert.deepEqual(sent, ["First", "Second"]);
  const second = recallMessage(sent, "", undefined, "older");
  assert.equal(second?.text, "Second");
  const first = recallMessage(sent, "Second", second, "older");
  assert.equal(first?.text, "First");
  assert.equal(recallMessage(sent, "First", first, "older"), first);
  assert.equal(recallMessage(sent, "Second", second, "newer")?.text, "");
  assert.equal(recallMessage(sent, "Edited", second, "older"), undefined);
  assert.equal(recallMessage(sent, "", undefined, "newer"), undefined);
});

test("suggestions mark the characters that matched", () => {
  assert.deepEqual([...matchedCharacters("backoff.ts", "OFF")], [4, 5, 6]);
  assert.deepEqual([...matchedCharacters("render-old.ts", "rdo")], [0, 3, 7]);
  assert.equal(matchedCharacters("backoff.ts", "xyz").size, 0);
});

test("editing a queued message remembers its timing and gives the paused draft back", () => {
  const typing = { text: "Half typed", attachments: [] };
  const queued = { id: 5, text: "Queued", attachments: [photo] };
  const editing = editQueuedDraft(typing, queued, "followUp");
  assert.equal(editing.text, "Queued");
  assert.deepEqual(editing.withdrawn, { id: 5, mode: "followUp" });
  const s = storage();
  writeDraft(s, "key", editing);
  assert.deepEqual(readDraft(s, "key"), editing);
  assert.deepEqual(leaveDraft({ ...editing, text: "Changed" }), typing);
});

test("Back only releases an empty queued edit, not a regular draft or pending edits", () => {
  const paused = { text: "未完成", attachments: [paste] };
  const editing = editQueuedDraft(paused, { id: 42, text: "原文", attachments: [] });
  const cleared = { ...editing, text: "" };
  assert.equal(isEmptyQueueEdit(emptyDraft()), false);
  assert.equal(isEmptyQueueEdit(editing), false);
  assert.equal(isEmptyQueueEdit({ ...cleared, attachments: [photo] }), false);
  assert.equal(isEmptyQueueEdit({ ...cleared, annotations: [{ excerpt: "保留" }] }), false);
  assert.equal(isEmptyQueueEdit(cleared), true);
  assert.equal(leaveDraft(cleared), paused);
});

test("resubmitting the same queued edit sends once with its original timing and restores all paused content", async (t) => {
  t.after(() => clearProjectDrafts(projectA));
  const store = getDraftStore(routerDraftKey(projectA));
  const paused = { text: "未完成", attachments: [paste], annotations: [{ excerpt: "引用" }] };
  const queued = {
    id: 42,
    text: "照原样",
    attachments: [photo],
    annotations: [{ excerpt: "待办" }],
  };
  store.change(() => paused);
  for (const mode of ["steer", "followUp"] as const) {
    store.swap((current) => editQueuedDraft(current, queued, mode));
    const restored = store.snapshot().draft.paused;
    const attempts: ReturnType<typeof draftMessage>[] = [];
    const submit = () =>
      store.send(async (draft) => {
        attempts.push(draftMessage(draft));
      }, store.snapshot().draft.withdrawn?.mode);
    await Promise.all([submit(), submit()]);
    assert.equal(attempts.length, 1);
    assert.deepEqual(attempts[0], {
      text: queued.text,
      attachments: queued.attachments,
      annotations: queued.annotations,
      returnId: 42,
      requestId: attempts[0]?.requestId,
      ...(mode === "followUp" ? { mode } : {}),
    });
    assert.equal(store.snapshot().draft, restored);
    assert.deepEqual(restored, paused);
  }
});

test("readiness blocks even empty drafts, but image preview support does not gate sending", () => {
  const readiness = { summary: "Choose a default Router model.", section: "models" } as const;
  const draft = { text: "Check this", attachments: [photo] };
  assert.deepEqual(sendGate(emptyDraft(), { readiness }), { kind: "blocked", ...readiness });
  assert.equal(sendGate(emptyDraft(), {}).kind, "empty");
  assert.equal(sendGate(draft, {}).kind, "message");
  assert.deepEqual(sendGate(draft, { readiness }), { kind: "blocked", ...readiness });
  assert.equal(sendGate({ ...draft, attachments: Array(6).fill(photo) }, {}).kind, "message");
});

test("attachments, compaction and long text share the same send decision", () => {
  const draft = { text: "/compact results", attachments: [] };
  assert.deepEqual(sendGate(draft, {}), { kind: "compact", request: { instructions: "results" } });
  assert.equal(sendGate(draft, { attaching: true }).kind, "blocked");
  assert.equal(sendGate({ ...draft, attachments: [photo] }, {}).kind, "blocked");
  const long = { text: `  ${"x".repeat(30_000)}\n`, attachments: [paste, photo] };
  assert.equal(sendGate(long, {}).kind, "message");
  assert.deepEqual(draftMessage(long), {
    text: `${paste.text}\n\n${long.text}`,
    pastes: [{ name: paste.name, length: paste.text.length }],
    attachments: [photo],
  });
  assert.equal(
    sendGate({ ...long, attachments: [paste, photo, photo, photo, photo] }, {}).kind,
    "message",
  );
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

test("only plain Enter accepts an open suggestion; chords keep their sending behavior", () => {
  const keys = {
    suggestion: true,
    pref: "enter" as const,
    shift: false,
    mod: false,
    coarsePointer: false,
  };
  assert.equal(resolveEnterAction(keys), "pick");
  assert.equal(resolveEnterAction({ ...keys, pref: "mod_enter" }), "pick");
  assert.equal(resolveEnterAction({ ...keys, shift: true }), "newline");
  assert.equal(resolveEnterAction({ ...keys, mod: true, pref: "mod_enter" }), "send");
  assert.equal(resolveEnterAction({ ...keys, alt: true }), "send");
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

test("the composer has one primary button and only opens model settings to resolve readiness", () => {
  const source = readFileSync(new URL("./message-composer.tsx", import.meta.url), "utf8");
  const actions = source.slice(
    source.indexOf('className="composer-actions"'),
    source.indexOf("</fieldset>"),
  );
  assert.equal(actions.match(/<button\b/g)?.length, 1);
  assert.doesNotMatch(actions, /Workflow|Clock|Router model|openModels|queue-follow-up/);
  assert.match(source, /openModels\(section, blocked.provider\)/);
  assert.match(source, /current\.withdrawn\?\.mode \?\? "steer"/);
});

test("the primary button keeps a square hit area on narrow touch screens", () => {
  const css = readFileSync(new URL("./styles/composer.css", import.meta.url), "utf8");
  assert.match(css, /\.composer-send\s*\{[^}]*size-\[46px\]/);
  assert.match(css, /\.composer-primary-disc\s*\{[^}]*size-\[36px\][^}]*var\(--ev-accent\)/);
});

test("a stationary context ring shares the primary button without changing its action label", () => {
  const source = readFileSync(new URL("./message-composer.tsx", import.meta.url), "utf8");
  const meter = readFileSync(new URL("./context-usage.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./styles/composer.css", import.meta.url), "utf8");
  const button =
    source.slice(source.indexOf('className="composer-actions"')).split("</button>")[0] ?? "";
  assert.match(button, /<button[\s\S]*aria-label=\{primaryLabel\}[\s\S]*<ContextUsageRing/);
  assert.match(button, /data-context-percent=\{usage\?\.percent\}/);
  assert.match(button, /title=\{usage \?/);
  assert.match(meter, /<svg[^>]*aria-hidden="true"/);
  assert.match(meter, /strokeDasharray=\{`\$\{percent\} 100`\}/);
  assert.doesNotMatch(meter, /<button|onClick|tabIndex|animate-spin|className="context-meter"/);
  assert.doesNotMatch(css, /\.context-meter|\.context-ring[^{]*\{[^}]*animation/);
});

test("Mention completion is typed with @ at the caret and offers open tickets", () => {
  const source = readFileSync(new URL("./message-composer.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /<ActionMenu/);
  assert.doesNotMatch(source, /startFileMention/);
  const started = startMention("核对进度", 2);
  const at = referenceAt(started.text, started.cursor);
  assert.ok(at);
  const [tickets] = mentionGroups(at.query, [{ id: TicketId.from(1), title: "计划" }], []);
  const [ticket] = tickets.items;
  assert.ok(ticket);
  assert.deepEqual(insertMention(started.text, at, ticket.key), {
    text: "核对@t-1 进度",
    cursor: 7,
  });
});

test("The + button opens local file picking directly without a menu", () => {
  const source = readFileSync(new URL("./message-composer.tsx", import.meta.url), "utf8");
  assert.match(
    source,
    /<button[^>]*className="composer-add icon"[^>]*onClick=\{\(\) => setPicker\("menu"\)\}/,
  );
  assert.match(source, /aria-label=\{t\("Reference local files"\)\}/);
  assert.match(source, /picker && \(\s*<ReferenceBrowser/);
});

test("the queue previews the next delivery and keeps its timing and attachment count when opened", () => {
  const later = { id: 1, mode: "followUp", text: "Later" } as const;
  const first = {
    id: 2,
    mode: "steer",
    text: "First",
    attachmentCount: 2,
    entryKind: "eevee.input",
  } as const;
  const next = { id: 3, mode: "steer", text: "Next" } as const;
  const queue = [later, first, next];
  assert.deepEqual(queueView([], false), []);
  assert.deepEqual(queueView([later], false), [later]);
  assert.deepEqual(queueView(queue, false), [first]);
  assert.deepEqual(queueView(queue, true), [first, next, later]);
  assert.deepEqual(pendingUserInputs([...queue, { ...first, entryKind: "eevee.notice" }]), queue);
  assert.equal(queue[0], later);
});

test("a returned draft keeps its server identity through failure, editing and retry", async (t) => {
  t.after(() => clearProjectDrafts(projectA));
  const store = getDraftStore(routerDraftKey(projectA));
  const typing = { text: "我在写的", attachments: [paste] };
  const restored = { id: 42, text: "未发送", attachments: [photo] };
  store.change(() => typing);
  assert.equal(store.generation(), 0);
  store.swap((current) => editQueuedDraft(current, restored));
  assert.equal(store.generation(), 1);
  const attempts: ReturnType<typeof draftMessage>[] = [];
  await store.send(async (draft) => {
    attempts.push(draftMessage(draft));
    store.swap(() => emptyDraft());
    throw new EeveeConnectionError();
  });
  assert.equal(store.generation(), 1);
  const editing = store.snapshot().draft;
  assert.equal(editing.withdrawn?.id, 42);
  assert.equal(editQueuedDraft(editing, restored), editing);
  assert.ok(attempts[0]?.requestId);
  assert.equal(attempts[0].returnId, 42);
  assert.ok(store.snapshot().storageError);
  assert.equal(draftMessage(reviseDraft(editing, { ...editing, text: "改" })).requestId, undefined);
  await store.send(async (draft) => {
    attempts.push(draftMessage(draft));
  });
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(store.generation(), 2);
  assert.deepEqual(store.snapshot().draft, typing);
  store.discard();
  assert.equal(store.generation(), 3);
});

test("dismissing the last returned draft refreshes the tray without a window focus change", () => {
  const tray = readFileSync(new URL("./queue-tray.tsx", import.meta.url), "utf8");
  assert.match(tray, /await api\.dismissRouterReturn\(projectId, item\.id\);\s*refresh\(/);
});

test("steer queue rows use a calm next label without capsule-only left offset", () => {
  const tray = readFileSync(new URL("./queue-tray.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./styles/composer.css", import.meta.url), "utf8");
  assert.match(tray, /"Next:"/);
  assert.doesNotMatch(tray, /"Next step"/);
  assert.doesNotMatch(css, /\.queue-tray[^{]*\{[^}]*calc\(14px \+ var\(--ev-hit\)\)/);
});

test("queued rows never parse literal XML as files", () => {
  const text = '<file name="notes.md" type="text/markdown" size="9">\nsecret body\n</file>';
  const row = queuedRowText({ text }, "Attachment");
  assert.equal(row, text);
});
