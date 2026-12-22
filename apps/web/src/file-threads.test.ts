import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConversationViewPayload } from "@eevee/protocol";
import {
  groupThreads,
  hasArrived,
  mergeExchanges,
  type PendingAsk,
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
  const [thread, ...rest] = threadsOf(recorded, live, []);
  assert.deepEqual(rest, []);
  assert.deepEqual(
    thread?.turns.map(({ question, replies }) => [question, ...replies.map(({ text }) => text)]),
    [
      ["What is this?", "A"],
      ["An example?", "B"],
    ],
  );
  assert.equal(thread && replyTarget(thread), 20);
});

test("a question keeps its thread from sending through the queue to the streamed reply", () => {
  const text = annotationBlock([root]);
  const ask: PendingAsk = { requestId: "r", text, after: 5 };
  const stages = [
    { view: view([entry(5, "pi.user", text)]) },
    { view: view([], { "pi.inbox": { items: [{ id: 1, mode: "followUp", content: text }] } }) },
    {
      view: view([entry(10, "pi.user", text)], {
        "pi.live": { run: {}, generation: { message: { content: "It assigns" } } },
      }),
    },
  ];
  assert.equal(hasArrived(ask, stages[0]?.view), false);
  assert.equal(hasArrived(ask, stages[2]?.view), true);
  const sending = threadsOf([], view([]), [ask]);
  const answering = threadsOf([], stages[2]?.view, [ask]);
  assert.equal(sending[0]?.turns[0]?.state, "sending");
  assert.equal(answering.length, 1);
  assert.equal(answering[0]?.key, sending[0]?.key);
  assert.equal(threadsOf([], stages[1]?.view, [ask])[0]?.turns[0]?.state, "queued");
  assert.equal(answering[0]?.turns[0]?.state, "answering");
  assert.deepEqual(answering[0]?.turns[0]?.replies, [
    { key: "live", text: "It assigns", streaming: true },
  ]);
  assert.equal(threadsOf([], view([]), [{ ...ask, failed: true }])[0]?.turns[0]?.state, "failed");
});

test("asking the same thing twice opens two threads, and other files stay out", () => {
  const twice = [10, 12].map((id) => entry(id, "pi.user", annotationBlock([root])));
  const elsewhere: Annotation = { ...root, source: { ...source, path: "other.md" } };
  const threads = threadsOf(
    [],
    view([...twice, entry(14, "pi.user", annotationBlock([elsewhere]))]),
    [],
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
    threadsOf(recorded, live, []).flatMap(({ turns }) =>
      turns.map(({ question, replies }) => [question, ...replies.map(({ text }) => text)]),
    ),
    [["What is DHCP?", "New"]],
  );
});
