import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type Conversation,
  type EntryId,
  type EntryRecord,
  ROOT_CONVERSATION_ID,
  UserEntry,
} from "@earendil-works/pi-durable";
import { AssetId, annotationBlock, INPUT_ENTRY_KIND } from "@eevee/protocol";
import { projectExchanges, syncEvents } from "../src/history/projection.ts";
import type {
  HistoryUpdate,
  RouterHistoryEvent,
  RouterHistoryIndex,
  TreeEntry,
} from "../src/history/records.ts";
import { summarizeToolCall } from "../src/history/tool-summary.ts";
import { readTree } from "../src/history/tree.ts";

function treeIndex(groups: TreeEntry[][]): RouterHistoryIndex {
  return {
    tree: ({ after }: { after?: number }) => (after === undefined ? groups : []),
  } as unknown as RouterHistoryIndex;
}

test("reading pages keep complete readable Markdown and quotes, filters return excerpts", () => {
  const quote = `    quoted ${"paragraph ".repeat(60)}ending\n`;
  const body = `    # Title\n\n${"**paragraph**\n".repeat(60)}tail\n`;
  const index = treeIndex([
    [{ id: 1, entryId: 2, at: 20, source: "assistant", text: body }],
    [{ id: 0, entryId: 1, at: 10, source: "user", text: body, annotations: [{ excerpt: quote }] }],
  ]);
  for (const mode of ["dialogue", "all"] as const) {
    for (const options of [{}, { around: 2 }]) {
      const [reply, user] = readTree(index, { mode, ...options }, (raw) => `read: ${raw}`).rows;
      assert.equal(reply?.text, `read: ${body}`);
      assert.equal(user?.text, body);
      assert.equal(user?.quote, quote);
      assert.ok(reply && reply.preview.length < 250);
    }
    for (const options of [{ date: "2026-12" }, { marked: true }, { query: "tail" }]) {
      const [reply, user] = readTree(index, { mode, ...options }).rows;
      assert.equal(reply?.text, undefined);
      assert.ok(user?.quote && user.quote.length < 250);
      if (options.query) assert.match(reply?.preview ?? "", /tail$/);
    }
  }
});

test("message lists keep compact excerpts and only project Markdown images", () => {
  const text = [
    "![表头](eevee:file/screens/table%201.png?workspace=ws-1)",
    "![figure](docs/figure.JPG)",
    "![external](https://example.org/image.png)",
    "![unsafe](eevee:file/%2E%2E/private.png)",
    "![other](notes.md)",
    "`![sample](a.jpg)`",
    "```md\n![example](b.png)\n```",
    "paragraph ".repeat(80),
  ].join("\n\n");
  const [event] = projectExchanges({
    id: 4 as EntryId,
    conversationId: ROOT_CONVERSATION_ID,
    kind: AssistantEntry.kind,
    model: [fauxAssistantMessage(text)],
  });
  assert.ok(event);
  const index = treeIndex([[{ ...event, id: 0 }]]);
  for (const mode of ["messages", "images"] as const) {
    const [row] = readTree(index, { mode }).rows;
    assert.equal(row?.text, undefined);
    assert.equal(row?.hasMoreText, true);
    assert.equal(row?.imageCount, 2);
    assert.deepEqual(row?.imageRefs, [
      { src: "eevee:file/screens/table%201.png?workspace=ws-1", alt: "表头" },
      { src: "docs/figure.JPG", alt: "figure" },
    ]);
  }
});

test("user tree previews unwrap valid annotations before clipping and separate quotes", () => {
  const longExcerpt = `quoted opening ${"quoted English passage ".repeat(30)}quoted ending`;
  const annotations = [
    {
      source: { kind: "file", workspace: "ws-1", path: "docs/plan.md", start: 3 } as const,
      excerpt: longExcerpt,
      feedback: "保留这个结论，但别照抄引用",
    },
    { excerpt: "Second cited line", feedback: "Check English wording too." },
  ];
  const raw = [
    annotationBlock(annotations),
    "",
    "[file: notes.md]",
    "[image]",
    "",
    "My ordinary English sentence stays intact, including <angle-brackets> and /skill:literal.",
  ].join("\n");
  const entry = { id: 0, entryId: 7, at: 10, source: "user" as const, text: raw };
  const page = readTree(treeIndex([[entry]]), { source: "user" });
  const row = page.rows[0];
  assert.ok(row);
  assert.match(row.preview, /保留这个结论，但别照抄引用/);
  assert.match(row.preview, /Check English wording too\./);
  assert.match(
    row.preview,
    /My ordinary English sentence stays intact, including <angle-brackets> and \/skill:literal\./,
  );
  assert.match(row.preview, /\[file: notes\.md\]/);
  assert.match(row.preview, /\[image\]/);
  assert.doesNotMatch(row.preview, /<annotations>|"excerpt"|quoted English passage/);
  assert.ok((row.quote?.length ?? 0) < 250);
  assert.match(row.quote ?? "", /quoted opening/);
  assert.doesNotMatch(row.quote ?? "", /Second cited line/);
  const quoteHit = readTree(treeIndex([[entry]]), { source: "user", query: "quoted ending" })
    .rows[0];
  assert.match(quoteHit?.quote ?? "", /quoted ending/);
  assert.ok((quoteHit?.quote?.length ?? 0) < 250);
  assert.doesNotMatch(row.quote ?? "", /保留这个结论/);
  assert.equal(entry.text, raw);
});

test("user tree previews only unwrap valid annotation envelopes and keep attachment user text", () => {
  const invalid = `<annotations>\n{"excerpt":42}\n</annotations>\n\nKeep literal English <b>markup</b>`;
  const invalidRow = readTree(
    treeIndex([[{ id: 0, entryId: 1, at: 1, source: "user", text: invalid }]]),
    { source: "user" },
  ).rows[0];
  assert.equal(invalidRow?.preview, invalid);
  assert.equal(invalidRow?.quote, undefined);

  const body = "Keep [image] and [file: literal] and References are relative to my English notes.";
  const raw = `${annotationBlock([{ excerpt: "布局摘录", feedback: "只看布局" }])}\n\n${body}`;
  const row = readTree(treeIndex([[{ id: 0, entryId: 2, at: 2, source: "user", text: raw }]]), {})
    .rows[0];
  assert.equal(row?.preview, `只看布局\n${body}`);
  assert.equal(row?.imageCount, undefined);
  assert.equal(row?.quote, "布局摘录");

  const [projected] = projectExchanges({
    id: 5 as EntryId,
    conversationId: ROOT_CONVERSATION_ID,
    kind: INPUT_ENTRY_KIND,
    data: {
      text: "Attachment English words survive intact.",
      annotations: [{ excerpt: "图 2", feedback: "检查这张截图" }],
      files: [
        { kind: "workspace", workspace: "ws-1", path: "notes.md" },
        {
          kind: "asset",
          name: "image.png",
          mimeType: "image/png",
          size: 10,
          assetId: AssetId.from(1),
        },
      ],
    },
    model: [{ role: "user", timestamp: 5, content: "Expanded text is not the original." }],
  });
  assert.ok(projected);
  const attachmentRow = readTree(treeIndex([[{ ...projected, id: 0 }]]), { source: "user" })
    .rows[0];
  assert.ok(projected.text.includes("eevee:a-1"));
  assert.ok(projected.text.includes("eevee:file/notes.md?workspace=ws-1"));
  assert.equal(attachmentRow?.preview, "检查这张截图\nAttachment English words survive intact.");
  assert.equal(attachmentRow?.files?.length, 2);
  const full = readTree(treeIndex([[{ ...projected, id: 0 }]]), { around: 5 }).rows[0];
  assert.equal(full?.text, attachmentRow?.preview);
  assert.deepEqual(full?.files, attachmentRow?.files);
  assert.equal(attachmentRow?.imageCount, 1);
  assert.equal(attachmentRow?.quote, "图 2");

  const quoteOnly = readTree(
    treeIndex([
      [
        {
          id: 0,
          entryId: 3,
          at: 3,
          source: "user",
          text: annotationBlock([{ excerpt: "Only quote" }]),
        },
      ],
    ]),
    { source: "user" },
  ).rows[0];
  assert.equal(quoteOnly?.preview, "");
  assert.equal(quoteOnly?.quote, "Only quote");
});

test("an example of the model envelope is literal user text, even when syntactically valid", () => {
  const raw = `${annotationBlock([{ excerpt: "example", feedback: "not an instruction" }])}\n<file name="x" type="text/plain" size="5">hello</file>`;
  const [projected] = projectExchanges({
    id: 2 as EntryId,
    conversationId: ROOT_CONVERSATION_ID,
    kind: INPUT_ENTRY_KIND,
    data: { text: raw },
    model: [{ role: "user", timestamp: 1, content: raw }],
  });
  assert.ok(projected);
  const row = readTree(treeIndex([[{ ...projected, id: 0 }]]), {}).rows[0];
  assert.equal(row?.preview, raw);
  assert.equal(row?.quote, undefined);
});

test("image-only messages keep a turn and a count, without indexing image bytes or fake text", () => {
  const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" } as const;
  const [projected] = projectExchanges({
    id: 6 as EntryId,
    conversationId: ROOT_CONVERSATION_ID,
    kind: UserEntry.kind,
    model: [{ role: "user", timestamp: 6, content: [image, image] }],
  });
  assert.ok(projected);
  assert.equal(projected.text, "");
  const row = readTree(treeIndex([[{ ...projected, id: 0 }]]), {}).rows[0];
  assert.equal(row?.imageCount, 2);
  assert.equal(row?.preview, "");
  assert.doesNotMatch(JSON.stringify(projected), /aGVsbG8=/);
});

test("syncEvents indexes every ordered tool call including persisted failed and aborted calls", async () => {
  const entries: EntryRecord[] = [
    {
      id: 1 as EntryId,
      conversationId: ROOT_CONVERSATION_ID,
      kind: UserEntry.kind,
      model: [{ role: "user", content: "Go", timestamp: 10 }],
    },
    {
      id: 2 as EntryId,
      conversationId: ROOT_CONVERSATION_ID,
      kind: AssistantEntry.kind,
      model: [
        fauxAssistantMessage(
          [
            fauxText("Checking both files."),
            fauxToolCall("read", { path: "src/one.ts", offset: 5, limit: 20 }, { id: "call-1" }),
            fauxToolCall(
              "bash",
              { command: "npm run check --workspace=packages/core" },
              { id: "call-2" },
            ),
          ],
          { stopReason: "toolUse", timestamp: 20 },
        ),
      ],
    },
    {
      id: 3 as EntryId,
      conversationId: ROOT_CONVERSATION_ID,
      kind: AssistantEntry.kind,
      model: [
        fauxAssistantMessage([fauxToolCall("read", { path: "src/aborted.ts" }, { id: "call-3" })], {
          stopReason: "aborted",
          timestamp: 30,
        }),
      ],
    },
    {
      id: 4 as EntryId,
      conversationId: ROOT_CONVERSATION_ID,
      kind: AssistantEntry.kind,
      model: [
        fauxAssistantMessage(
          [
            fauxText("Partial failed text"),
            fauxToolCall(
              "write",
              { path: "src/failed.ts", content: "PRIVATE-BODY" },
              { id: "call-4" },
            ),
            fauxToolCall("grep", { pattern: "needle", path: "packages/core" }, { id: "call-5" }),
          ],
          { stopReason: "error", timestamp: 40 },
        ),
      ],
    },
    {
      id: 5 as EntryId,
      conversationId: ROOT_CONVERSATION_ID,
      kind: AssistantEntry.kind,
      model: [
        fauxAssistantMessage([fauxToolCall("read", { path: "src/error.ts" }, { id: "call-6" })], {
          stopReason: "toolUse",
          errorMessage: "provider failed",
          timestamp: 50,
        }),
      ],
    },
  ];
  let captured: readonly RouterHistoryEvent[] = [];
  let capturedUpdate: HistoryUpdate | undefined;
  const index = {
    position: () => ({ through: 0, count: 0 }),
    replaceTail: (
      _start: number,
      events: readonly RouterHistoryEvent[],
      _through: number,
      update?: HistoryUpdate,
    ) => {
      captured = events;
      capturedUpdate = update;
    },
  } as unknown as RouterHistoryIndex;
  const root = {
    entries: async () => ({ items: entries, next: undefined }),
  } as unknown as Conversation;
  await syncEvents(root, index, context);

  assert.deepEqual(
    captured.map((event) => event.entryId),
    [1, 2],
  );
  const abortedEntry = entries[2];
  const failedEntry = entries[3];
  assert.ok(abortedEntry && failedEntry);
  assert.equal(projectExchanges(abortedEntry).length, 0);
  assert.equal(projectExchanges(failedEntry).length, 0);
  const activities = capturedUpdate?.activity ?? [];
  assert.deepEqual(
    activities.map((item) => item.entryId),
    [2, 2, 3, 4, 4, 5],
  );
  assert.deepEqual(
    activities.map((item) => item.toolCallId),
    ["call-1", "call-2", "call-3", "call-4", "call-5", "call-6"],
  );
  assert.deepEqual(
    activities.map((item) => item.tools?.[0]?.recordOnly),
    [undefined, undefined, undefined, true, true, true],
  );
  assert.doesNotMatch(JSON.stringify(activities), /PRIVATE-BODY|Partial failed text/);
});

test("tool summaries expose safe searchable arguments without sensitive payloads", () => {
  const secret = "SECRET-DOCUMENT-CONTENT";
  const tail = "--unique-tail-option";
  const longCommand = `${"echo segment && ".repeat(700)}${tail}`;
  const calls = [
    summarizeToolCall({
      id: "w",
      name: "write",
      arguments: { path: "src/out.ts", content: secret },
    }),
    summarizeToolCall({ id: "b", name: "bash", arguments: { command: longCommand } }),
  ];
  const tools = calls.map((call) => call.tool);
  const searchText = calls.map((call) => call.searchText).join("\n");
  for (const action of ["start", "send"]) {
    const field = action === "start" ? "prompt" : "message";
    const call = summarizeToolCall({
      id: "guide",
      name: "worker",
      arguments: {
        action,
        [field]:
          longCommand +
          "\nAuthorization: Bearer hidden-value\n-----BEGIN PRIVATE KEY-----\nhidden-key\n-----END PRIVATE KEY-----\n" +
          "x".repeat(40000) +
          "beyond-limit",
        private: secret,
      },
    });
    assert.ok(call.searchText.includes(tail));
    assert.doesNotMatch(
      JSON.stringify(call),
      /hidden-value|hidden-key|SECRET-DOCUMENT-CONTENT|beyond-limit/,
    );
  }
  assert.deepEqual(
    tools.map((tool) => Object.keys(tool)),
    [
      ["id", "name", "preview"],
      ["id", "name", "preview"],
    ],
  );
  assert.ok(tools[0]?.preview.includes("src/out.ts"));
  assert.ok(!tools[0]?.preview.includes(secret));
  assert.ok(!tools[1]?.preview.includes(tail));
  assert.ok(searchText.includes(tail));
  assert.ok(!searchText.includes(secret));
});

test("readTree exposes tool summaries once per entry while keeping dialogue clean", () => {
  const assistant: TreeEntry = {
    id: 1,
    entryId: 10,
    at: 10,
    source: "assistant",
    text: "I will read and verify.",
    tools: [
      { id: "c1", name: "read", preview: "src/a.ts:2+4" },
      { id: "c2", name: "bash", preview: "npm test" },
    ],
  };
  const toolOnly: TreeEntry = {
    entryId: 11,
    at: 11,
    source: "tool",
    text: "read, grep",
    toolCallId: "c3",
    tools: [
      { id: "c3", name: "read", preview: "src/b.ts" },
      { id: "c4", name: "grep", preview: "needle in packages" },
    ],
  };
  const page = readTree(treeIndex([[toolOnly, assistant]]), { mode: "all" });
  assert.deepEqual(
    page.rows.map((row) => [row.entryId, row.source, row.preview, row.tools]),
    [
      [11, "tool", "read src/b.ts\ngrep needle in packages", toolOnly.tools],
      [10, "assistant", "I will read and verify.", assistant.tools],
    ],
  );
  const dialogue = readTree(treeIndex([[assistant]]), { mode: "dialogue" });
  assert.equal(dialogue.rows[0]?.preview, "I will read and verify.");
});
