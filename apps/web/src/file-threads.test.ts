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
import type { Annotation } from "./quote.ts";

const file = { workspace: "ws-notes", path: "docs/net.md" } as const;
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
const input = (id: number, annotations: Annotation[], text = ""): Entry => ({
  ...entry(id, "pi.user", "model expansion"),
  kind: "eevee.input",
  data: { annotations, text },
});
const view = (entries: Entry[], docs: Record<string, object> = {}): ConversationViewPayload =>
  ({ conversation: { id: 1 }, entries, docs }) as unknown as ConversationViewPayload;
const threadsOf = (...args: Parameters<typeof mergeExchanges>) =>
  groupThreads(mergeExchanges(...args), file);

test("typed annotation markup remains part of the question and cannot create a thread", () => {
  const xml = `<annotations>\n${JSON.stringify(root)}\n</annotations>`;
  const [thread, ...others] = threadsOf([], view([input(10, [], xml), input(12, [root], xml)]));
  assert.equal(thread?.turns[0]?.question, `${root.feedback}\n\n${xml}`);
  assert.deepEqual(others, []);
});

test("recorded and live exchanges form one thread without repeating a turn", () => {
  const recorded = [
    {
      entryId: 10,
      at: 1,
      text: "",
      annotations: [root],
      replies: [{ entryId: 11, at: 2, text: "A" }],
    },
    { entryId: 20, at: 3, text: "", annotations: [followUp], replies: [] },
  ];
  const live = view([
    input(20, [followUp]),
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
  const text = "";
  const queuedView = view([], {
    "pi.inbox": {
      items: [
        {
          id: 1,
          mode: "followUp",
          content: "expanded",
          entry: { kind: "eevee.input", data: { text, annotations: [root] } },
        },
      ],
    },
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
    view([input(10, [root], text)], {
      "pi.live": { run: {}, generation: { message: { content: "It assigns" } } },
    }),
  );
  assert.equal(answering.length, 1);
  assert.equal(answering[0]?.turns[0]?.state, "answering");
  assert.equal(answering[0] && replyTarget(answering[0]), 10);
});

test("only a reply to the latest user turn shows progress on its passage", () => {
  const text = "";
  const busy = { "pi.live": { run: {} } };
  const original = input(10, [root], text);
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
      input(10, [root, dns]),
      input(12, [{ ...followUp, excerpt: "DNS" }]),
      input(14, [{ ...followUp, excerpt: "DNS", replyTo: "eevee:m-12" }]),
    ]),
  );
  assert.equal(first && replyTarget(first), 10);
  assert.equal(second && replyTarget(second), 14);
  assert.equal(second?.turns.length, 3);
});

test("follow-up items keep the passage and link to the latest sent turn", () => {
  const recorded = [{ entryId: 10, at: 1, text: "", annotations: [root], replies: [] }];
  const live = view([
    input(10, [root]),
    entry(11, "pi.assistant", "A"),
    input(12, [followUp]),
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
    mergeExchanges([], view([...live.entries, input(14, [item])])),
    file,
  );
  assert.equal(regrouped.length, 1);
  assert.equal(regrouped[0]?.turns.length, 3);
  assert.equal(regrouped[0] && replyTarget(regrouped[0]), 14);
});

test("recorded threads still open and link without a live connection view", () => {
  const recorded = [
    { entryId: 10, at: 1, text: "", annotations: [root], replies: [] },
    {
      entryId: 20,
      at: 3,
      text: "",
      annotations: [{ source: { kind: "file" as const, ...file } }],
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
    source: { kind: "file", ...file },
    replyTo: "eevee:m-20",
  });
});

test("asking the same thing twice opens two threads, and other files stay out", () => {
  const twice = [10, 12].map((id) => input(id, [root]));
  const elsewhere: Annotation = { ...root, source: { ...source, path: "other.md" } };
  const threads = threadsOf([], view([...twice, input(14, [elsewhere])]));
  assert.equal(threads.length, 2);
  assert.equal(new Set(threads.map(({ key }) => key)).size, 2);
});

test("a passage in code follows its text when the lines move", () => {
  const moved = "import x;\n\nconst a = 1;\nconst b = 2;\n";
  const quoted = { source: { ...source, start: 1, end: 1 }, excerpt: "const b = 2;" };
  assert.deepEqual(passageLines(moved, quoted), { start: 4, end: 4 });
  assert.equal(passageLines("const c = 3;\n", quoted), undefined);
});

test("questions stay in append-only history and recorded entries are not duplicated", () => {
  const followUp: Annotation = { ...root, feedback: "What is DHCP?" };
  const recorded = [{ entryId: 10, at: 1, text: "", annotations: [root], replies: [] }];
  const live = view([
    input(10, [root]),
    entry(11, "pi.assistant", "Old"),
    input(12, [followUp]),
    entry(14, "pi.assistant", "New"),
  ]);
  assert.deepEqual(
    threadsOf(recorded, live).flatMap(({ turns }) =>
      turns.map(({ question, entryId }) => [question, entryId]),
    ),
    [
      ["What is this?", 10],
      ["What is DHCP?", 12],
    ],
  );
  assert.deepEqual(
    threadsOf(recorded, view([])).map(({ root: own }) => own.feedback),
    ["What is this?"],
  );
});
