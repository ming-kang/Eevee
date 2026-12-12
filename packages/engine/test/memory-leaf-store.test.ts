import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import {
  type Conversation,
  createRegistry,
  type EntryId,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import {
  composeView,
  Dreamer,
  ENTRY_PAGE,
  type EntryPager,
  endOf,
  ingestEntries,
  type LeafStorageFactory,
  MemoryStore,
  parseLabel,
  type Span,
} from "@eevee/memory";
import { SqliteLeafStore } from "../src/memory-leaf-store.ts";

const CTX = BACKGROUND_CONTEXT;

const factoryFor =
  (path: string): LeafStorageFactory =>
  () =>
    new SqliteLeafStore(path);

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "eevee-memory-sqlite-"));
  const dbPath = join(dir, "memory.sqlite");
  const storage = new MemoryStorage();
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const harness = await Harness.open(
    storage,
    { models, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  const conv = await harness.createConversation(
    { ownership: { kind: "ownerless" } },
    BACKGROUND_CONTEXT,
  );
  return {
    dir,
    dbPath,
    harness,
    conv,
    async cleanup(store?: MemoryStore) {
      await store?.close();
      await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

function pagerFor(
  conversation: Conversation,
  seen?: (number | undefined)[],
  pageSize = ENTRY_PAGE,
): EntryPager {
  return async (minEntryId, cursor, ctx) => {
    seen?.push(minEntryId);
    return conversation.entries(
      { ...(minEntryId === undefined ? {} : { minEntryId }), order: "ascending" },
      pageSize,
      cursor,
      ctx,
    );
  };
}

async function writeEntry(
  conversation: Conversation,
  kind: string,
  message:
    | AssistantMessage
    | ToolResultMessage
    | { role: "user"; content: string; timestamp: number },
): Promise<EntryId> {
  const created = await conversation.commit(
    (tx) => tx.appendEntry(conversation.id, { kind, model: [message] }),
    CTX,
  );
  return created.id;
}

const writeUser = (conversation: Conversation, text: string) =>
  writeEntry(conversation, "pi.user", {
    role: "user",
    content: text,
    timestamp: Date.now(),
  });

function assistantWithCalls(timestamp: number): AssistantMessage {
  return {
    role: "assistant",
    content: [
      { type: "toolCall", id: "tc-a", name: "read", arguments: { path: "a.ts" } },
      { type: "toolCall", id: "tc-b", name: "read", arguments: { path: "b.ts" } },
    ],
    api: "faux",
    provider: "faux",
    model: "faux-1",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp,
  };
}

function toolResult(callId: string, text: string, timestamp: number): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: callId,
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp,
  };
}

test("sqlite leaves persist refs and stable progress so reopening does not rescan history", async () => {
  const { dbPath, harness, conv, cleanup } = await setup();
  let store: MemoryStore | undefined;
  try {
    await writeUser(conv, "first Cache_Path note");
    await writeUser(conv, "second 缓存命中 entry");
    const last = await writeUser(conv, "third plain entry");

    store = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    const dreamer = new Dreamer({
      store,
      pager: pagerFor(conv),
      summarizer: () => undefined,
      context: CTX,
    });
    await dreamer.sync();
    await dreamer.idle();
    await dreamer.close();

    assert.equal(store.leafCount(), 3);
    assert.equal(store.stableThrough(), last);
    const leaf0 = store.leaf(0);
    assert.ok(leaf0?.text.includes("Cache_Path"));
    await store.close();
    store = undefined;

    const reopened = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    store = reopened;
    assert.equal(reopened.leafCount(), 3);
    assert.equal(reopened.scannedThrough(), last);
    assert.deepEqual(reopened.leaf(0), leaf0);
    assert.ok(reopened.leaf(1)?.text.includes("缓存命中"));

    const seen: (number | undefined)[] = [];
    await ingestEntries(reopened, pagerFor(conv, seen), CTX);
    assert.deepEqual(seen, [(last + 1) as EntryId]);

    assert.deepEqual(
      reopened.search({ query: "cache_path", limit: 5 }).map((hit) => hit.index),
      [0],
    );
    assert.deepEqual(
      reopened.search({ query: "缓存", limit: 5 }).map((hit) => hit.index),
      [1],
    );

    await reopened.close();
    await reopened.close();
    assert.equal(reopened.leaf(0), undefined);
    assert.deepEqual(reopened.search({ query: "cache_path", limit: 5 }), []);
    store = undefined;
  } finally {
    await cleanup(store);
  }
});

test("missing sqlite db rebuilds leaves from Pi refs without a Dreamer or model", async () => {
  const { dbPath, harness, conv, cleanup } = await setup();
  let store: MemoryStore | undefined;
  try {
    await writeUser(conv, "rebuildable alpha");
    await writeUser(conv, "rebuildable beta");
    store = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    await ingestEntries(store, pagerFor(conv), CTX);
    assert.equal(store.leafCount(), 2);
    await store.close();
    store = undefined;

    for (const suffix of ["", "-wal", "-shm"]) {
      await rm(`${dbPath}${suffix}`, { force: true, maxRetries: 10, retryDelay: 100 });
    }

    const reopened = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    store = reopened;
    assert.equal(reopened.leafCount(), 2);
    assert.equal(reopened.leaf(0)?.text, "rebuildable alpha");
    assert.equal(reopened.leaf(1)?.text, "rebuildable beta");
    assert.deepEqual(
      reopened.search({ query: "beta", limit: 5 }).map((hit) => hit.index),
      [1],
    );
  } finally {
    await cleanup(store);
  }
});

test("stable progress stops before an open tool round and resumes it after reopen", async () => {
  const { dbPath, harness, conv, cleanup } = await setup();
  let store: MemoryStore | undefined;
  try {
    const first = await writeUser(conv, "start");
    const callEntry = await writeEntry(conv, "pi.assistant", assistantWithCalls(1000));
    const resultA = await writeEntry(
      conv,
      "pi.tool-result",
      toolResult("tc-a", "alpha body", 1001),
    );

    store = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    await ingestEntries(store, pagerFor(conv), CTX);
    assert.equal(store.leafCount(), 1);
    const stable = store.stableThrough();
    assert.ok(stable !== undefined && stable >= first && stable < callEntry);
    await store.close();
    store = undefined;

    const resultB = await writeEntry(conv, "pi.tool-result", toolResult("tc-b", "beta body", 1002));

    const reopened = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    store = reopened;
    assert.equal(reopened.scannedThrough(), stable);
    assert.equal(reopened.leafCount(), 1);
    await ingestEntries(reopened, pagerFor(conv), CTX);
    assert.equal(reopened.leafCount(), 2);
    const round = reopened.leaf(1);
    assert.deepEqual(round?.results, [resultA, resultB]);
    assert.ok(round?.text.includes("alpha body"));
    assert.ok(round?.text.includes("beta body"));
    assert.ok(
      round?.fields?.some(
        (field) =>
          field.field === "output" && field.entry === resultB && field.text === "beta body",
      ),
    );
  } finally {
    await cleanup(store);
  }
});

test("live cross-page results with a user entry in the middle seal one round leaf", async () => {
  const { dbPath, harness, conv, cleanup } = await setup();
  let store: MemoryStore | undefined;
  try {
    await writeUser(conv, "start");
    await writeEntry(conv, "pi.assistant", assistantWithCalls(1000));
    await writeUser(conv, "middle note");
    const resultB = await writeEntry(conv, "pi.tool-result", toolResult("tc-b", "beta body", 1001));
    const resultA = await writeEntry(
      conv,
      "pi.tool-result",
      toolResult("tc-a", "alpha body", 1002),
    );

    store = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    await ingestEntries(store, pagerFor(conv, undefined, 1), CTX);

    assert.equal(store.leafCount(), 3);
    const round = store.leaf(1);
    assert.equal(round?.kind, "assistant");
    assert.deepEqual(round?.results, [resultB, resultA]);
    assert.ok(round?.text.includes("alpha body"));
    assert.ok(round?.text.includes("beta body"));
    assert.equal(store.leaf(2)?.text, "middle note");
    assert.equal(store.stableThrough(), resultA);
  } finally {
    await cleanup(store);
  }
});

test("reopened sqlite store keeps the firstKept prefix for composeView", async () => {
  const { dbPath, harness, conv, cleanup } = await setup();
  let store: MemoryStore | undefined;
  try {
    await writeUser(conv, "alpha first");
    await writeEntry(conv, "pi.assistant", assistantWithCalls(1000));
    await writeEntry(conv, "pi.tool-result", toolResult("tc-a", "alpha body", 1001));
    const resultB = await writeEntry(conv, "pi.tool-result", toolResult("tc-b", "beta body", 1002));
    const firstKept = await writeUser(conv, "omega last");

    store = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    const dreamer = new Dreamer({
      store,
      pager: pagerFor(conv),
      summarizer: () => undefined,
      context: CTX,
    });
    await dreamer.sync();
    await dreamer.idle();
    await dreamer.close();
    assert.equal(store.leafCount(), 3);
    assert.equal(store.stableThrough(), firstKept);
    assert.equal(store.leavesBefore(firstKept), 2);
    await store.close();
    store = undefined;

    const reopened = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    store = reopened;
    assert.equal(reopened.leafCount(), 3);
    assert.equal(reopened.leavesBefore(firstKept), 2);
    assert.equal(reopened.leavesBefore((resultB + 1) as EntryId), 2);
    const view = composeView(reopened, firstKept, undefined, { min: 100, max: 200 });
    assert.ok(view.spans.length > 0);
    assert.ok(view.spans.every((span) => endOf(span) <= 2));
    assert.ok(view.lines.join("\n").includes("alpha first"));
    assert.ok(!view.lines.join("\n").includes("omega last"));
  } finally {
    await cleanup(store);
  }
});

test("sqlite rows beyond the persisted refs are truncated on open", async () => {
  const { dbPath, harness, conv, cleanup } = await setup();
  let store: MemoryStore | undefined;
  try {
    await writeUser(conv, "only real leaf");
    store = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    await ingestEntries(store, pagerFor(conv), CTX);
    assert.equal(store.leafCount(), 1);
    await store.close();
    store = undefined;

    const raw = new SqliteLeafStore(dbPath);
    raw.insertLeaves([{ index: 1, entry: 999, kind: "user", text: "bogus", at: 1 }]);
    raw.close();

    const reopened = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    store = reopened;
    assert.equal(reopened.leafCount(), 1);
    assert.equal(reopened.leaf(1), undefined);
    assert.equal(reopened.leaf(0)?.text, "only real leaf");
  } finally {
    await cleanup(store);
  }
});

test("SqliteLeafStore matches literal lowercased terms with instr semantics", async () => {
  const { dir, cleanup } = await setup();
  try {
    const path = join(dir, "unit.sqlite");
    const leaves = new SqliteLeafStore(path);
    leaves.insertLeaves([
      { index: 0, entry: 1, kind: "user", text: "Cache_Path 100% done", at: 1 },
      { index: 1, entry: 2, kind: "user", text: "缓存命中 cachepath", at: 2 },
      { index: 2, entry: 3, kind: "user", text: "nothing here", at: 3 },
    ]);
    assert.equal(leaves.count(), 3);
    assert.deepEqual(
      [...leaves.matchingLeaves(["cache_path", "100%"], 10)].map((leaf) => leaf.index),
      [0],
    );
    assert.deepEqual(
      [...leaves.matchingLeaves(["缓存"], 10)].map((leaf) => leaf.index),
      [1],
    );
    assert.deepEqual(
      [...leaves.matchingLeaves(["cache"], 1)].map((leaf) => leaf.index),
      [0],
    );
    const streamed = leaves.matchingLeaves(["cache"], 10);
    assert.equal(typeof streamed[Symbol.iterator], "function");
    assert.equal(leaves.leaf(1)?.text, "缓存命中 cachepath");
    leaves.truncate(1);
    assert.equal(leaves.count(), 1);
    leaves.close();
    leaves.close();
    assert.equal(leaves.leaf(0), undefined);
  } finally {
    await cleanup(undefined);
  }
});

test("a round restarted mid-turn, with user input between its results and call ids reused by the next round, replays to the same leaves", async () => {
  const { dbPath, harness, conv, cleanup } = await setup();
  let store: MemoryStore | undefined;
  const reopen = async () => {
    await store?.close();
    store = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    await ingestEntries(store, pagerFor(conv, undefined, 2), CTX);
    return store;
  };
  try {
    await writeUser(conv, "start");
    await writeEntry(conv, "pi.assistant", assistantWithCalls(1000));
    const alpha = await writeEntry(conv, "pi.tool-result", toolResult("tc-a", "alpha body", 1001));
    assert.equal((await reopen()).leafCount(), 1);
    await writeUser(conv, "middle note");
    assert.equal((await reopen()).leafCount(), 1, "the open round holds back the note after it");
    const beta = await writeEntry(conv, "pi.tool-result", toolResult("tc-b", "beta body", 1002));
    await reopen();
    await writeEntry(conv, "pi.assistant", assistantWithCalls(2000));
    const delta = await writeEntry(conv, "pi.tool-result", toolResult("tc-b", "delta body", 2001));
    await reopen();
    const gamma = await writeEntry(conv, "pi.tool-result", toolResult("tc-a", "gamma body", 2002));
    await writeUser(conv, "next");
    const replayed = await reopen();

    const leaves = Array.from({ length: replayed.leafCount() }, (_, index) => replayed.leaf(index));
    assert.deepEqual(
      leaves.map((leaf) => [leaf?.kind, leaf?.results]),
      [
        ["user", undefined],
        ["assistant", [alpha, beta]],
        ["user", undefined],
        ["assistant", [delta, gamma]],
        ["user", undefined],
      ],
    );
    assert.equal(leaves[2]?.text, "middle note");
    const [first, second] = [leaves[1]?.text ?? "", leaves[3]?.text ?? ""];
    assert.ok(first.includes("alpha body") && first.includes("beta body"));
    assert.ok(!first.includes("gamma body") && !first.includes("delta body"));
    assert.ok(second.includes("gamma body") && second.includes("delta body"));
    assert.ok(!second.includes("alpha body") && !second.includes("beta body"));

    await replayed.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      await rm(`${dbPath}${suffix}`, { force: true, maxRetries: 10, retryDelay: 100 });
    }
    store = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    assert.deepEqual(
      Array.from({ length: store.leafCount() }, (_, index) => store?.leaf(index)),
      leaves,
      "rebuilding from Pi refs gives the same leaves",
    );
  } finally {
    await cleanup(store);
  }
});

test("deleting memory.sqlite keeps the summary forest, and rebuilding its leaves asks no model", async () => {
  const { dbPath, harness, conv, cleanup } = await setup();
  let store: MemoryStore | undefined;
  let summaries = 0;
  const summarizer = () => async (task: { input: readonly string[] }) => {
    summaries++;
    return { text: `summary of ${task.input.length} (${task.input[0]?.slice(0, 12)})` };
  };
  try {
    for (const word of ["alpha", "beta", "gamma", "delta"]) {
      await writeUser(conv, `${word} ${"long design discussion ".repeat(80)}`);
    }
    store = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    const first = new Dreamer({ store, pager: pagerFor(conv), summarizer, context: CTX });
    await first.sync();
    await first.idle();
    await first.close();
    const built = summaries;
    assert.ok(built > 0);
    const labels = ["0+1", "1+1", "2+1", "3+1", "0+4"];
    const nodes = labels.map((label) => store?.node(parseLabel(label) as Span));
    assert.ok(
      nodes.every((node) => node !== undefined),
      JSON.stringify(nodes),
    );
    await store.close();
    store = undefined;

    for (const suffix of ["", "-wal", "-shm"]) {
      await rm(`${dbPath}${suffix}`, { force: true, maxRetries: 10, retryDelay: 100 });
    }

    store = await MemoryStore.open(harness, conv.id, CTX, factoryFor(dbPath));
    assert.equal(store.leafCount(), 4);
    assert.deepEqual(
      labels.map((label) => store?.node(parseLabel(label) as Span)),
      nodes,
    );
    const second = new Dreamer({ store, pager: pagerFor(conv), summarizer, context: CTX });
    await second.sync();
    await second.idle();
    await second.close();
    assert.equal(summaries, built, "no model request after the rebuild");
    assert.deepEqual(
      store.search({ query: "gamma", limit: 5 }).map((hit) => hit.index),
      [2],
    );
  } finally {
    await cleanup(store);
  }
});
