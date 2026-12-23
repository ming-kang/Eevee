import assert from "node:assert/strict";
import { test } from "node:test";
import { type ConversationViewPayload, isAnnotation } from "@eevee/protocol";
import {
  followUpItem,
  groupThreads,
  mergeExchanges,
  passageLines,
  replyTarget,
} from "./file-threads.ts";
import { type Annotation, annotationBlock } from "./quote.ts";

const file = { workspace: "/notes", path: "docs/net.md" };
const source = { kind: "file", ...file, start: 3, end: 3 } as const;
const root: Annotation = { source, excerpt: "DHCP", feedback: "What is this?" };
const followUp: Annotation = { ...root, feedback: "An example?", replyTo: "eevee:m-10" };

type Entry = ConversationViewPayload["entries"][number];
const entry = (id: number, kind: string, text = ""): Entry => ({
  id,
  conversationId: 1,
  kind,
  model: [{ role: kind === "pi.user" ? "user" : "assistant", content: [{ type: "text", text }] }],
});
const view = (entries: Entry[], docs: Record<string, object> = {}): ConversationViewPayload =>
  ({ conversation: { id: 1 }, entries, docs }) as unknown as ConversationViewPayload;
const threadsOf = (...args: Parameters<typeof mergeExchanges>) =>
  groupThreads(mergeExchanges(...args), file);

test("recorded and live exchanges form one thread without repeating a turn", () => {
  const recorded = [
    {
      entryId: 10,
      at: 1,
      text: annotationBlock([root]),
      replies: [{ entryId: 11, at: 2, text: "A" }],
    },
    { entryId: 20, at: 3, text: annotationBlock([followUp]), replies: [] },
  ];
  const live = view([
    entry(20, "pi.user", annotationBlock([followUp])),
    entry(21, "pi.assistant", "B"),
    entry(22, "eevee.notice"),
    entry(23, "pi.assistant", "About a Worker"),
    entry(30, "pi.user", "Unrelated"),
    entry(31, "pi.assistant", "C"),
  ]);
  const [thread, ...rest] = threadsOf(recorded, live);
  assert.deepEqual(rest, []);
  assert.deepEqual(
    thread?.turns.map(({ question, entryId }) => [question, entryId]),
    [
      ["What is this?", 10],
      ["An example?", 20],
    ],
  );
  assert.equal(thread && replyTarget(thread), 20);
  assert.equal(thread && followUpItem(thread).replyTo, "eevee:m-20");
});

test("queued questions link threads without an entry target until they arrive in the view", () => {
  const text = annotationBlock([root]);
  const queuedView = view([], {
    "pi.inbox": { items: [{ id: 1, mode: "followUp", content: text }] },
  });
  const queued = threadsOf([], queuedView);
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.turns[0]?.state, "queued");
  assert.equal(queued[0] && replyTarget(queued[0]), undefined);
  const queuedFollowUp = queued[0] && followUpItem(queued[0]);
  assert.ok(queuedFollowUp && isAnnotation(queuedFollowUp));
  assert.equal(queuedFollowUp.replyTo, undefined);

  const answering = threadsOf(
    [],
    view([entry(10, "pi.user", text)], {
      "pi.live": { run: {}, generation: { message: { content: "It assigns" } } },
    }),
  );
  assert.equal(answering.length, 1);
  assert.equal(answering[0]?.turns[0]?.state, "answering");
  assert.equal(answering[0] && replyTarget(answering[0]), 10);
});

test("only a reply to the latest user turn shows progress on its passage", () => {
  const text = annotationBlock([root]);
  const busy = { "pi.live": { run: {} } };
  const original = entry(10, "pi.user", text);
  for (const next of [entry(11, "eevee.notice"), entry(11, "pi.user", "Another turn")]) {
    const [thread] = threadsOf([], view([original, next], busy));
    assert.equal(thread?.turns[0]?.state, "settled");
  }
});

test("following up on one of several passages in a single message keeps their markers distinct", () => {
  const dns = { ...root, excerpt: "DNS" };
  const [first, second] = threadsOf(
    [],
    view([
      entry(10, "pi.user", annotationBlock([root, dns])),
      entry(12, "pi.user", annotationBlock([{ ...followUp, excerpt: "DNS" }])),
      entry(
        14,
        "pi.user",
        annotationBlock([{ ...followUp, excerpt: "DNS", replyTo: "eevee:m-12" }]),
      ),
    ]),
  );
  assert.equal(first && replyTarget(first), 10);
  assert.equal(second && replyTarget(second), 14);
  assert.equal(second?.turns.length, 3);
});

test("follow-up items keep the passage and link to the latest sent turn", () => {
  const recorded = [{ entryId: 10, at: 1, text: annotationBlock([root]), replies: [] }];
  const live = view([
    entry(10, "pi.user", annotationBlock([root])),
    entry(11, "pi.assistant", "A"),
    entry(12, "pi.user", annotationBlock([followUp])),
    entry(13, "pi.assistant", "B"),
  ]);
  const [thread] = threadsOf(recorded, live);
  assert.ok(thread);
  const item = { ...followUpItem(thread), feedback: "Another example?" };
  assert.equal(isAnnotation(item), true);
  assert.deepEqual(item, {
    source,
    excerpt: "DHCP",
    replyTo: "eevee:m-12",
    feedback: "Another example?",
  });
  const regrouped = groupThreads(
    mergeExchanges([], view([...live.entries, entry(14, "pi.user", annotationBlock([item]))])),
    file,
  );
  assert.equal(regrouped.length, 1);
  assert.equal(regrouped[0]?.turns.length, 3);
  assert.equal(regrouped[0] && replyTarget(regrouped[0]), 14);
});

test("recorded threads still open and link without a live connection view", () => {
  const recorded = [
    { entryId: 10, at: 1, text: annotationBlock([root]), replies: [] },
    {
      entryId: 20,
      at: 3,
      text: annotationBlock([{ source: { kind: "file", path: file.path } }]),
      replies: [],
    },
  ];
  const [passageThread, wholeThread] = threadsOf(recorded, undefined);
  assert.equal(passageThread && replyTarget(passageThread), 10);
  assert.deepEqual(passageThread && followUpItem(passageThread), {
    source,
    excerpt: "DHCP",
    replyTo: "eevee:m-10",
  });
  assert.deepEqual(wholeThread && followUpItem(wholeThread), {
    source: { kind: "file", path: file.path },
    replyTo: "eevee:m-20",
  });
});

test("asking the same thing twice opens two threads, and other files stay out", () => {
  const twice = [10, 12].map((id) => entry(id, "pi.user", annotationBlock([root])));
  const elsewhere: Annotation = { ...root, source: { ...source, path: "other.md" } };
  const threads = threadsOf(
    [],
    view([...twice, entry(14, "pi.user", annotationBlock([elsewhere]))]),
  );
  assert.equal(threads.length, 2);
  assert.equal(new Set(threads.map(({ key }) => key)).size, 2);
});

test("a passage in code follows its text when the lines move", () => {
  const moved = "import x;\n\nconst a = 1;\nconst b = 2;\n";
  const quoted = { source: { ...source, start: 1, end: 1 }, excerpt: "const b = 2;" };
  assert.deepEqual(passageLines(moved, quoted), { start: 4, end: 4 });
  assert.equal(passageLines("const c = 3;\n", quoted), undefined);
});

test("an edited question takes the place of the one it replaced", () => {
  const edited: Annotation = { ...root, feedback: "What is DHCP?" };
  const recorded = [{ entryId: 10, at: 1, text: annotationBlock([root]), replies: [] }];
  const live = view([
    entry(10, "pi.user", annotationBlock([root])),
    entry(11, "pi.assistant", "Old"),
    entry(12, "pi.user", annotationBlock([edited])),
    {
      id: 13,
      conversationId: 1,
      kind: "eevee.router-retry",
      edits: [
        { target: 10, action: "omit" },
        { target: 11, action: "omit" },
      ],
    },
    entry(14, "pi.assistant", "New"),
  ]);
  assert.deepEqual(
    threadsOf(recorded, live).flatMap(({ turns }) =>
      turns.map(({ question, entryId }) => [question, entryId]),
    ),
    [["What is DHCP?", 12]],
  );
  assert.deepEqual(
    threadsOf(recorded, view([])).map(({ root: own }) => own.feedback),
    ["What is this?"],
  );
});
