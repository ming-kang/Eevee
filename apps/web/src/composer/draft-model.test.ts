import assert from "node:assert/strict";
import test from "node:test";
import {
  BackgroundTaskId,
  formatEeveeRef,
  ProjectId,
  type SendMessageRequest,
  SendMessageRequestSchema,
  TicketId,
  validateWithSchema,
  WorkerId,
} from "@eevee/protocol";
import { parseMarkdownLink, resolveLink } from "../render/links.ts";
import { formatHash, type RouteState } from "../route.ts";
import {
  compactRequest,
  fileChoices,
  insertCompletion,
  quoteLinks,
  triggerAt,
} from "./completion-model.ts";
import {
  addText,
  canSend,
  composePrompt,
  type Draft,
  editReturned,
  emptyDraft,
  isLongPaste,
  payload,
  prepare,
  readyFile,
  removeFile,
  splitPastes,
} from "./draft-model.ts";
import { type DraftShelf, decode } from "./draft-storage.ts";
import { openDraft } from "./draft-store.ts";
import { composing, enterAction, meter, shouldExpand } from "./input-model.ts";

function fixture(draft: Draft = emptyDraft()) {
  let shelf: DraftShelf = { draft };
  return {
    load: () => shelf,
    save: async ({ draft, outbox }: DraftShelf) => {
      shelf = decode(JSON.stringify({ draft, outbox }));
    },
  };
}

test("70 message / paste combinations keep offsets, prompt order, metadata and full Unicode text", () => {
  const bodies = [
    "",
    "x",
    "中文\r\n🦊",
    "\n\n",
    "x".repeat(29999),
    "y".repeat(30000),
    "短".repeat(30001),
  ];
  const cases = [
    [],
    [""],
    ["one"],
    ["一", "二"],
    ["", "after"],
    ["before", ""],
    ["\n\n", " 🐾 "],
    ["x\r\ny", "", "z"],
    ["a".repeat(30000)],
    ["a", "b", "c", "d"],
  ];
  let count = 0;
  for (const text of bodies)
    for (const blocks of cases) {
      const long = text.length >= 30000;
      const expected = [long ? "" : text, ...blocks, long ? text : ""].filter(Boolean).join("\n\n");
      assert.equal(composePrompt(text, blocks), expected);
      const pastes = blocks.map((text, i) => ({ localId: `p${i}`, name: `文本 ${i}`, text }));
      const input = payload(
        prepare({ ...emptyDraft(), text, pastes, annotations: [{ excerpt: "quote" }] }, "followUp"),
      );
      assert.equal(input.text, expected);
      assert.equal(validateWithSchema(SendMessageRequestSchema, input).ok, true);
      const meta = pastes.map(({ name, text }) => ({ name, length: text.length }));
      assert.deepEqual(input.pastes ?? [], meta);
      const restored = splitPastes(expected, meta);
      assert.equal(restored.text, text);
      assert.deepEqual(
        restored.pastes.map((item) => item.text),
        blocks,
      );
      count++;
    }
  assert.equal(count, 70);
});

test("paste boundaries include CRLF and malformed metadata never discards body text", () => {
  assert.ok(isLongPaste("x".repeat(2000)));
  assert.ok(!isLongPaste("x".repeat(1999)));
  assert.ok(!isLongPaste("a\r\n".repeat(38)));
  assert.ok(isLongPaste("a\r\n".repeat(39)));
  assert.deepEqual(splitPastes("hello", [{ name: "paste", length: 3 }]), {
    text: "hello",
    pastes: [],
  });
});

test("returned item keeps attachments and paused draft; editing cannot nest", async () => {
  const previous = prepare({ ...emptyDraft(), text: "old" }, "steer");
  const file = {
    kind: "local" as const,
    name: "file",
    path: "/tmp/file",
    size: 17,
    modifiedAt: 13,
  };
  const item = {
    id: 7,
    text: "prompt\n\nblock",
    pastes: [{ name: "paste", length: 5 }],
    attachments: [file],
    annotations: [{ excerpt: "origin" }],
  };
  const editing = editReturned(previous, item, "followUp");
  assert.equal(editReturned(editing, item, "steer"), editing);
  const store = openDraft(fixture(editing));
  await store.send(async (input) => {
    assert.deepEqual(input, {
      text: item.text,
      pastes: item.pastes,
      attachments: item.attachments,
      annotations: item.annotations,
      returnId: 7,
      mode: "followUp",
      requestId: input.requestId,
    });
    assert.ok(input.requestId);
  }, "steer");
  assert.deepEqual(store.snapshot().draft, previous);
});

test("same-name failures are independent, incomplete uploads block sending and reload marks interruption", () => {
  const file = readyFile({ kind: "local", path: "/x", name: "x", size: 20, modifiedAt: 13 }, "ok");
  const draft: Draft = {
    ...emptyDraft(),
    text: "send",
    attachments: [
      file,
      { localId: "fail", name: "x", size: 21, status: "failed", error: "oops" },
      { localId: "waiting", name: "x", size: 20, status: "uploading" },
    ],
  };
  const next = removeFile(draft, "fail");
  assert.deepEqual(
    next.attachments.map((f) => f.localId),
    ["ok", "waiting"],
  );
  assert.ok(!canSend(next));
  const recovered = decode(JSON.stringify({ draft: next }));
  assert.equal(recovered.draft.attachments.at(-1)?.status, "failed");
  assert.ok(canSend(removeFile(next, "waiting")));
});

test("an uncertain send survives reload with its whole identity and mode even if live state changes", async () => {
  const storage = fixture({ ...emptyDraft(), text: "first", annotations: [{ excerpt: "note" }] });
  const store = openDraft(storage);
  let submission: SendMessageRequest | undefined;
  await assert.rejects(
    store.send(async (input) => {
      submission = input;
      throw new Error("uncertain");
    }, "steer"),
  );
  assert.equal(store.snapshot().error, "uncertain");
  store.change((draft) => ({ ...draft, annotations: [...draft.annotations] }));
  assert.equal(store.snapshot().draft.submission?.requestId, submission?.requestId);
  const next = openDraft(storage);
  await next.send(async (input) => assert.deepEqual(input, submission), "followUp");
  assert.deepEqual(next.snapshot().draft, emptyDraft());
  store.change((d) => ({ ...d, annotations: [...d.annotations, { excerpt: "second" }] }));
  assert.equal(store.snapshot().draft.submission, undefined);
  store.flush();
});

test("late success and late rejection both preserve the next draft; retry never submits that new text", async () => {
  for (const failure of [false, true]) {
    const storage = fixture({ ...emptyDraft(), text: "first" });
    const store = openDraft(storage);
    const gate = Promise.withResolvers<void>();
    let first: SendMessageRequest | undefined;
    const sending = store.send(async (input) => {
      first = input;
      return gate.promise;
    }, "steer");
    store.change((d) => ({ ...d, text: "second" }));
    if (failure) {
      gate.reject(new Error("offline"));
      await assert.rejects(sending);
    } else {
      gate.resolve();
      await sending;
    }
    const reloaded = openDraft(storage);
    assert.equal(reloaded.snapshot().draft.text, "second");
    if (failure)
      await reloaded.send(async (input) => assert.deepEqual(input, first), "followUp", true);
    assert.equal(reloaded.snapshot().draft.text, "second");
    assert.equal(reloaded.snapshot().outbox, undefined);
  }
});

test("external input appends only visible plain text; protected commands and annotations are not injected", () => {
  const original = { ...emptyDraft(), text: "existing" };
  assert.equal(addText(original, "hello\u200b")?.text, "existing\n\nhello");
  for (const invalid of [
    "/compact",
    "a /skill:demo",
    "\u200b/compact",
    '<annotations>\n{"excerpt":"quote"}\n</annotations>',
    "x".repeat(4001),
  ])
    assert.equal(addText(original, invalid), undefined);
  assert.equal(original.text, "existing");
});

test("IME, Enter preference and separate expand / collapse thresholds", () => {
  assert.ok(composing({ isComposing: true, keyCode: 13 }, false));
  assert.ok(composing({ isComposing: false, keyCode: 229 }, false));
  assert.ok(composing({ isComposing: false, keyCode: 13 }, true));
  const enter = { shiftKey: false, metaKey: false, altKey: false, ctrlKey: false };
  assert.equal(enterAction(enter, false), "send");
  assert.equal(enterAction(enter, true), "newline");
  assert.equal(enterAction({ ...enter, shiftKey: true }, false), "newline");
  assert.equal(enterAction({ ...enter, metaKey: true }, true), "send");
  assert.equal(shouldExpand(false, 28, 24, false), false);
  assert.equal(shouldExpand(false, 29, 24, false), true);
  assert.equal(shouldExpand(true, 27, 24, false), true);
  assert.equal(shouldExpand(true, 24, 24, false), false);
  assert.equal(shouldExpand(false, 24, 24, true), true);
});

test("choosing app/docs as a nested root keeps its key through draft, removal and resend", () => {
  for (const name of ["only.md", "中文 + #1.md"]) {
    const file = {
      workspace: "ws-2" as const,
      path: name,
      name,
      label: `docs/${name}`,
      dir: "docs",
      mimeType: "text/markdown",
      size: 15,
    };
    const [choice] = fileChoices([file], [{ path: "/app" }, { path: "/app/docs" }]);
    assert.ok(choice?.attachment);
    const token = triggerAt("看＠doc", 5);
    assert.ok(token);
    const { text } = insertCompletion("看＠doc", token, choice);
    assert.equal(text, "看");
    const selected = readyFile(choice.attachment);
    const saved = { ...emptyDraft(), text, attachments: [selected] };
    const { draft } = decode(JSON.stringify({ draft: saved }));
    const request = payload(prepare(draft, "steer"));
    assert.deepEqual(request.attachments, [
      { kind: "workspace", workspace: "ws-2", path: name, name, mimeType: file.mimeType, size: 15 },
    ]);
    const removed = removeFile(draft, selected.localId);
    assert.deepEqual(payload(prepare(removed, "steer")).attachments, []);
    const restored = editReturned(
      removed,
      { id: 3, text, attachments: request.attachments },
      "steer",
    );
    assert.deepEqual(payload(prepare(restored, "steer")).attachments, request.attachments);
    assert.deepEqual(restored.returned?.previous, removed);
  }
});

test("mention replacement respects cursor, spaces, same-root fallback and fullwidth triggers", () => {
  const file = {
    workspace: "ws-1" as const,
    path: "src/with spaces.ts",
    label: "src/with spaces.ts",
    name: "with spaces.ts",
    dir: "src",
    mimeType: "text/plain",
    size: 123,
  };
  const text = "看＠src 然后";
  const token = triggerAt(text, 5);
  const option = fileChoices([file])[0];
  assert.ok(token && option);
  assert.deepEqual(insertCompletion(text, token, option), { text: "看 然后", cursor: 2 });
  assert.equal(option.attachment?.name, "with spaces.ts");
  assert.equal(
    fileChoices(
      [{ ...file, label: `code/${file.path}` }],
      [{ path: "/a/code" }, { path: "/b/code" }],
    )[0]?.attachment?.kind,
    "workspace",
  );
  assert.equal(triggerAt("user@host", 9), undefined);
  assert.equal(triggerAt("／skill", 6)?.kind, "slash");
  assert.deepEqual(compactRequest("/compact 重点"), { instructions: "重点" });
  assert.equal(compactRequest("/compacting"), undefined);
});

test("pasted canonical file URLs compact losslessly and keep explicit root scope", () => {
  const project = ProjectId.parse("p-1111111111");
  const origin = "http://localhost:5221";
  const url =
    origin +
    formatHash({
      projectId: project,
      view: "file",
      ws: "ws-2",
      path: "docs/中文 #1.md",
      line: "2-5",
    });
  assert.equal(
    quoteLinks(url, project, origin),
    "eevee:ws-2/docs/%E4%B8%AD%E6%96%87%20%231.md#L2-L5",
  );
  const lossyOrInvalid = [
    formatHash({ projectId: project, view: "file", ws: "ws-2", path: "a.md", mode: "preview" }),
    formatHash({ projectId: project, view: "file", ws: "ws-2", path: "a.md", revision: "HEAD" }),
    formatHash({ projectId: project, view: "file", ws: "work", path: "a.pdf", page: 2 }),
    formatHash({ projectId: project, view: "file" }),
  ].map((hash) => origin + hash);
  for (const link of [
    ...lossyOrInvalid,
    `${origin}?extra=1${formatHash({ projectId: project, view: "file", ws: "work", path: "a.md" })}`,
    `${url}&foo=bar`,
    `${url}&ws=ws-1`,
    `${origin}/other${formatHash({ projectId: project, view: "file", ws: "ws-2", path: "a.md" })}`,
    url.replace(origin, "http://untrusted.example"),
  ]) {
    assert.equal(quoteLinks(link, project, origin), link, link);
  }
});

test("pasted foreign file URLs compact with project scope and resolve back losslessly", () => {
  const local = ProjectId.parse("p-43e621adb6");
  const foreign = ProjectId.parse("p-1111111111");
  const origin = "http://localhost:5221";
  for (const workspace of ["ws-1", "ws-2", "work"] as const) {
    const target = {
      projectId: foreign,
      view: "file",
      ws: workspace,
      path: "docs/文 #1+%.md",
      line: "3",
    } as const;
    const url = origin + formatHash(target);
    const compact = quoteLinks(url, local, origin);
    assert.equal(
      compact,
      formatEeveeRef({
        kind: "file",
        projectId: foreign,
        workspace,
        path: target.path,
        start: 3,
      }),
    );
    assert.deepEqual(parseMarkdownLink(compact, local, origin), {
      kind: "internal",
      route: target,
    });
  }
  const localDiff = {
    projectId: local,
    view: "file",
    ws: "ws-2",
    path: "docs/note.md",
    mode: "diff",
  } as const;
  assert.equal(
    quoteLinks(origin + formatHash(localDiff), local, origin),
    "eevee:ws-2/docs/note.md?diff",
  );
});

test("ticket, worker and Router deep links quote with their actual scope and retain ticket identity", async () => {
  const project = ProjectId.parse("p-1111111111");
  const local = ProjectId.parse("p-43e621adb6");
  const origin = "http://localhost:5221";
  const link = (route: RouteState) => origin + formatHash(route);
  const task = link({
    projectId: project,
    view: "tasks",
    ticketId: TicketId.from(4),
    workerId: WorkerId.from(5),
    taskId: BackgroundTaskId.from(6),
  });
  assert.equal(quoteLinks(task, project, origin), task);
  assert.equal(
    quoteLinks(
      link({ projectId: project, view: "ticket", ticketId: TicketId.from(4) }),
      project,
      origin,
    ),
    "eevee:t-4",
  );
  assert.equal(
    quoteLinks(
      link({ projectId: project, view: "ticket", ticketId: TicketId.from(4) }),
      local,
      origin,
    ),
    `eevee:${project}/t-4`,
  );
  const quoted = quoteLinks(
    link({
      projectId: project,
      view: "ticket",
      ticketId: TicketId.from(4),
      workerId: WorkerId.from(5),
      entry: "17",
    }),
    local,
    origin,
  );
  assert.equal(quoted, `eevee:${project}/w-5/m-17`);
  const target = parseMarkdownLink(quoted, local, origin);
  assert.ok(target?.kind === "worker");
  const { signal } = new AbortController();
  const resolved = await resolveLink(
    {
      async getWorkerTicket(id, worker) {
        assert.equal(id, project);
        assert.equal(worker, "w-5");
        return { ticketId: TicketId.from(4) };
      },
      async resolveProjectFile() {
        throw new Error("unexpected file lookup");
      },
    },
    target,
    signal,
  );
  assert.deepEqual(resolved, {
    view: "ticket",
    projectId: project,
    ticketId: TicketId.from(4),
    workerId: WorkerId.from(5),
    entry: "17",
  });
  assert.equal(
    quoteLinks(link({ projectId: project, view: "board", entry: "4" }), local, origin),
    `eevee:${project}/m-4`,
  );
  assert.equal(
    quoteLinks(link({ projectId: project, view: "board", entry: "4" }), project, origin),
    "eevee:m-4",
  );
  const malformed = `${origin}#/p-1111111111/t-4/w-5/m-0`;
  assert.equal(quoteLinks(malformed, project, origin), malformed);
  assert.equal(meter(undefined), undefined);
  assert.deepEqual(
    meter(850, { provider: "x", id: "a", contextWindow: 1200 }, { reserveTokens: 200 }),
    { used: 850, limit: 1000, percent: 85 },
  );
});
