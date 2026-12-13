import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  createRegistry,
  type EntryId,
  type EntryRecord,
  Harness,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/agent";
import {
  InMemoryLeafStore,
  type MemoryAccess,
  MemoryForest,
  type MemoryLeafStore,
  memoryCompactionSummary,
  NO_SUMMARIES,
  parseMemoryView,
  spanLabels,
  storeLeafReader,
} from "@eevee/memory";
import type { TicketStatus } from "@eevee/protocol";
import { TicketsDoc } from "../src/docs.ts";
import { appendInboxItem } from "../src/inbox-ops.ts";
import { openProject, type ProjectHandle } from "../src/index.ts";
import { MemoryIngest } from "../src/memory-ingest.ts";
import { routerOpening } from "../src/memory-opening.ts";
import { createTicketInTx } from "../src/ticket-ops.ts";
import { EntryLog, pagerOf, paperScenario, T1, T2, T3, T4, T5 } from "./memory-scenario.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";

const ROOMY = 100_000;

const headOf = (entries: readonly EntryRecord[]): EntryRecord | undefined =>
  entries.findLast((entry) => entry.kind === "pi.compaction" || entry.kind === "pi.reset") ??
  entries[0];

function memoryOver(entries: readonly EntryRecord[], opening?: () => Promise<string>) {
  const store = new InMemoryLeafStore();
  const ingest = new MemoryIngest(store, pagerOf(entries, 5));
  const access: MemoryAccess = {
    sync: async (context) => {
      await ingest.sync(context);
    },
    store,
    forest: new MemoryForest(storeLeafReader(store), NO_SUMMARIES),
    pendingBefore: (firstKept) => ingest.pendingBefore(firstKept),
    ...(opening === undefined ? {} : { opening }),
  };
  const api = {
    entries: async (query: { readonly maxEntryId?: EntryId }) => ({
      items: entries.filter((entry) => entry.id <= (query.maxEntryId ?? entries.length)).reverse(),
    }),
  };
  return {
    store,
    sync: () => access.sync(BACKGROUND_CONTEXT),
    compact: (firstKept: number, usable = ROOMY) =>
      memoryCompactionSummary(
        access,
        { firstKept, head: headOf(entries), usable },
        api,
        BACKGROUND_CONTEXT,
      ),
  };
}

const leafTexts = (store: MemoryLeafStore): string[] =>
  store.getLeaves(0, store.status().leafCount).map((leaf) => `${leaf.source}: ${leaf.text}`);

async function rebuilt(entries: readonly EntryRecord[]): Promise<string[]> {
  const memory = memoryOver(entries);
  await memory.sync();
  return leafTexts(memory.store);
}

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : (message.content as readonly { type: string; text?: string }[])
        .map((block) => block.text ?? "")
        .join("");

const labels = (summary: string | undefined): string[] =>
  spanLabels(parseMemoryView(summary ?? "") ?? []);

test("a compaction with no leaf before the kept tail leaves the summary to the next hook", async () => {
  const log = new EntryLog();
  log.taskNotification();
  log.toolTurn(undefined, ["read"]);
  const kept = log.assistant(["后台检查结束。"]);
  const memory = memoryOver(log.entries);
  assert.equal(await memory.compact(kept.id), undefined);
  assert.equal(memory.store.status().leafCount, 0);

  log.user("帮我看看结果。");
  const next = log.assistant(["结果正常。"]);
  assert.deepEqual(labels(await memory.compact(next.id)), ["0+1", "1+1"]);
});

test("a compaction inside a turn renders the split leaf and persists it only once committed", async () => {
  const turn = () => {
    const log = new EntryLog();
    log.user("帮我整理笔记。");
    log.toolTurn("我先看看笔记。", ["read"]);
    const kept = log.toolTurn("开始写总结。", ["write"]);
    log.assistant(["总结写好了。"]);
    return { log, kept };
  };

  const committed = turn();
  const online = memoryOver(committed.log.entries);
  const summary = await online.compact(committed.kept.id);
  assert.deepEqual(labels(summary), ["0+1", "1+1"]);
  assert.match(summary ?? "", /\n1\+1 \S+ \S+ assistant \| 我先看看笔记。\n<\/memory>/);
  assert.equal(online.store.status().leafCount, 1);
  committed.log.compaction(committed.kept.id, summary);
  committed.log.user("继续。");
  await online.sync();
  const split = [
    "user: 帮我整理笔记。",
    "assistant: 我先看看笔记。",
    "assistant: 开始写总结。\n\n总结写好了。",
    "user: 继续。",
  ];
  assert.deepEqual(leafTexts(online.store), split);
  assert.deepEqual(await rebuilt(committed.log.entries), split);

  const failed = turn();
  const retried = memoryOver(failed.log.entries);
  assert.deepEqual(labels(await retried.compact(failed.kept.id)), ["0+1", "1+1"]);
  assert.equal(retried.store.status().leafCount, 1);
  failed.log.user("继续。");
  await retried.sync();
  const whole = [
    "user: 帮我整理笔记。",
    "assistant: 我先看看笔记。\n\n开始写总结。\n\n总结写好了。",
    "user: 继续。",
  ];
  assert.deepEqual(leafTexts(retried.store), whole);
  assert.deepEqual(await rebuilt(failed.log.entries), whole);
});

test("a compaction after a reset continues the view of the last memory compaction", async () => {
  const log = new EntryLog();
  for (let round = 0; round < 6; round++) {
    log.user(`第 ${round} 个问题`);
    log.assistant([`第 ${round} 个回答`]);
  }
  const kept = log.user("第 6 个问题");
  const memory = memoryOver(log.entries);
  const first = await memory.compact(kept.id, 600);
  const folded = labels(first);
  assert.notEqual(folded[0], "0+1");
  log.compaction(kept.id, first);
  log.assistant(["第 6 个回答"]);
  log.compaction(log.entries.length, "## Goal\nA cached summary without memory.");
  log.reset();
  log.user("第 7 个问题");
  const next = log.assistant(["第 7 个回答"]);
  const second = await memory.compact(next.id);
  assert.deepEqual(labels(second), [...folded, "12+1", "13+1", "14+1"]);
  const firstLines = (first ?? "").split("\n</memory>")[0] ?? "";
  assert.ok((second ?? "").startsWith(firstLines));
});

test("compactions across the paper scenario list the open Tickets in the opening", async () => {
  const { log } = paperScenario();
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  try {
    const titles: Record<string, string> = {
      [T1]: "搭建仿真环境",
      [T2]: "跑平均时延实验",
      [T3]: "补齐 MaxWeight 基线",
      [T4]: "画时延对比图",
      [T5]: "整理参考文献",
    };
    await harness.commit(async (tx) => {
      for (const [id, title] of Object.entries(titles)) {
        const created = await createTicketInTx(tx, { title });
        const doc = await tx.doc(TicketsDoc);
        const ticket = doc.tickets.find((item) => item.id === created.id);
        if (ticket !== undefined) ticket.id = id;
      }
    }, BACKGROUND_CONTEXT);
    const setStatuses = (statuses: Readonly<Record<string, TicketStatus>>) =>
      harness.commit(async (tx) => {
        const doc = await tx.doc(TicketsDoc);
        for (const ticket of doc.tickets) ticket.status = statuses[ticket.id] ?? "draft";
      }, BACKGROUND_CONTEXT);

    const visible: EntryRecord[] = [];
    const online = memoryOver(visible, () => routerOpening(harness, BACKGROUND_CONTEXT));
    const indexOf = (text: string): number =>
      log.entries.findIndex((entry) =>
        (entry.model ?? []).some((message) => textOf(message).includes(text)),
      );
    const t3Report = indexOf("已实现 MaxWeight");
    const breakpoints = [
      {
        upTo: t3Report,
        firstKept: indexOf(`我先开 ${T3} 补齐`) + 1,
        statuses: { [T1]: "review", [T2]: "blocked", [T3]: "running", [T5]: "blocked" },
        labels: ["0+1", "1+1", "2+1", "3+1", "4+1", "5+1", "6+1"],
        opening: [
          "Open Tickets:",
          `- ${T1} (review) 搭建仿真环境`,
          `- ${T2} (blocked) 跑平均时延实验`,
          `- ${T3} (running) 补齐 MaxWeight 基线`,
          `- ${T5} (blocked) 整理参考文献`,
          "Pending Inbox: none",
        ],
      },
      {
        upTo: t3Report + 1,
        firstKept: t3Report + 1,
        statuses: { [T1]: "review", [T2]: "blocked", [T3]: "review", [T5]: "blocked" },
        labels: ["0+1", "1+1", "2+1", "3+1", "4+1", "5+1", "6+1", "7+1"],
        opening: [
          "Open Tickets:",
          `- ${T1} (review) 搭建仿真环境`,
          `- ${T2} (blocked) 跑平均时延实验`,
          `- ${T3} (review) 补齐 MaxWeight 基线`,
          `- ${T5} (blocked) 整理参考文献`,
          "Pending Inbox: none",
        ],
      },
      {
        upTo: t3Report + 4,
        firstKept: t3Report + 2,
        statuses: { [T1]: "done", [T2]: "running", [T3]: "done", [T5]: "blocked" },
        labels: ["0+1", "1+1", "2+1", "3+1", "4+1", "5+1", "6+1", "7+1", "8+1"],
        opening: [
          "Open Tickets:",
          `- ${T2} (running) 跑平均时延实验`,
          `- ${T5} (blocked) 整理参考文献`,
          "Pending Inbox:",
          `- inb-1 question about ${T5}: 参考文献用 IEEE 还是 ACM 格式？`,
        ],
      },
    ] as const;

    for (const [index, point] of breakpoints.entries()) {
      visible.push(...log.entries.slice(visible.length, point.upTo));
      await setStatuses(point.statuses);
      if (index === 2) {
        await harness.commit(
          (tx) =>
            appendInboxItem(
              tx,
              { kind: "question", items: [{ question: "参考文献用 IEEE 还是 ACM 格式？" }] },
              T5,
              Date.now(),
            ),
          BACKGROUND_CONTEXT,
        );
      }
      const summary = await online.compact(point.firstKept);
      assert.deepEqual(labels(summary), point.labels, `breakpoint ${index}`);
      const opening = /<opening>\n([\s\S]*)\n<\/opening>/.exec(summary ?? "")?.[1];
      assert.deepEqual(opening?.split("\n"), point.opening, `breakpoint ${index}`);
      const restarted = memoryOver([...visible], () => routerOpening(harness, BACKGROUND_CONTEXT));
      assert.equal(await restarted.compact(point.firstKept), summary, `breakpoint ${index}`);
    }
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

async function compactionTexts(project: Pick<ProjectHandle, "router">): Promise<string[]> {
  const page = await project.router.entries({ order: "ascending" }, 500);
  return page.items
    .filter((entry) => CompactionEntry.is(entry))
    .map((entry) => (entry.model ?? []).map(textOf).join(""));
}

test("the Router hands compaction to the memory view once leaves precede the kept tail", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-memory-compaction-"));
  const faux = fauxProvider({
    provider: "router-faux",
    models: [{ id: "router", contextWindow: 200_000 }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const bulky = (label: string) =>
    fauxToolCall("noop", { blob: `${label}:${"x".repeat(100_000)}` });
  faux.setResponses([
    fauxAssistantMessage([bulky("probe")], { stopReason: "toolUse" }),
    fauxAssistantMessage("后台检查结束。"),
    fauxAssistantMessage("## Goal\nCached summary of the background check."),
    fauxAssistantMessage([fauxText("我先看看笔记。"), fauxToolCall("read", { path: "notes.md" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxText("开始写总结。"), bulky("draft")], { stopReason: "toolUse" }),
    fauxAssistantMessage("总结写好了。"),
    fauxAssistantMessage([fauxText("新问题收到。"), bulky("next")], { stopReason: "toolUse" }),
    fauxAssistantMessage("处理完了。"),
  ]);
  await writeFile(join(dir, "notes.md"), "量子退火的笔记。");
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();
  const config = createProjectConfigCell({
    title: "Compaction",
    workspaces: [dir],
    modelSlots: {
      router: { provider: faux.provider.id, modelId: "router" },
      worker: { provider: faux.provider.id, modelId: "router" },
    },
  });
  const online = new InMemoryLeafStore();
  try {
    const project = await openProject(storage, {
      projectId: "compaction",
      config,
      models: () => models,
      memoryLeafStore: () => online,
    });
    let leaves: string[];
    try {
      await project.root.submit(
        {
          type: "input",
          content: "后台任务已结束。",
          entry: { kind: TASK_NOTIFICATION_ENTRY_KIND },
        },
        BACKGROUND_CONTEXT,
      );
      await project.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.deepEqual(await project.router.compact(), { ok: true, compacted: true });
      const [cached] = await compactionTexts(project);
      assert.match(cached ?? "", /Cached summary of the background check\./);
      assert.doesNotMatch(cached ?? "", /<memory>/);

      await project.router.send("帮我整理笔记。");
      await project.root.waitForIdle(BACKGROUND_CONTEXT);
      await project.harness.commit(async (tx) => {
        const parked = await createTicketInTx(tx, { title: "整理参考文献" });
        await createTicketInTx(tx, { title: "尚未派发" });
        const doc = await tx.doc(TicketsDoc);
        const ticket = doc.tickets.find((item) => item.id === parked.id);
        if (ticket !== undefined) ticket.status = "blocked";
      }, BACKGROUND_CONTEXT);
      assert.deepEqual(await project.router.compact(), { ok: true, compacted: true });
      const viewed = (await compactionTexts(project))[1] ?? "";
      assert.deepEqual(labels(viewed), ["0+1", "1+1", "2+1"]);
      assert.match(viewed, /\n0\+1 \S+ \S+ assistant \| 后台检查结束。\n/);
      assert.match(viewed, /\n1\+1 \S+ \S+ user \| 帮我整理笔记。\n/);
      assert.match(viewed, /\n2\+1 \S+ \S+ assistant \| 我先看看笔记。\n<\/memory>/);
      assert.match(viewed, /<opening>\nOpen Tickets:\n- tk-\w+ \(blocked\) 整理参考文献\n/);
      assert.doesNotMatch(viewed, /尚未派发/);
      const firstView = (await project.memory.overview()).lastView;
      assert.equal(firstView?.lines.length, 3);
      assert.match(firstView?.lines[2] ?? "", /^2\+1 .* \| 我先看看笔记。$/);
      assert.match(firstView?.opening ?? "", /^Open Tickets:\n- tk-\w+ \(blocked\) 整理参考文献\n/);

      await project.root.reset(undefined, BACKGROUND_CONTEXT);
      await project.root.waitForIdle(BACKGROUND_CONTEXT);
      await project.router.send("再看一个新问题。");
      await project.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.deepEqual(await project.router.compact(), { ok: true, compacted: true });
      const bridged = (await compactionTexts(project))[2] ?? "";
      assert.deepEqual(labels(bridged), ["0+1", "1+1", "2+1", "3+1", "4+1"]);
      assert.ok(bridged.startsWith(viewed.split("\n</memory>")[0] ?? "<missing>"));
      assert.match(bridged, /\n3\+1 \S+ \S+ assistant \| 开始写总结。 总结写好了。\n/);
      assert.match(bridged, /\n4\+1 \S+ \S+ user \| 再看一个新问题。\n<\/memory>/);
      const overview = await project.memory.overview();
      assert.equal(overview.lastView?.lines.length, 5);
      assert.ok((overview.lastView?.entryId ?? 0) > (firstView?.entryId ?? 0));
      assert.deepEqual(
        overview.nodes.map((node) => node.span),
        ["0+4", "4+1"],
      );

      await project.memory.zoom({ span: "0" });
      leaves = leafTexts(online);
    } finally {
      await project.close();
    }

    const fresh = new InMemoryLeafStore();
    const reopened = await openProject(storage, {
      projectId: "compaction",
      config,
      models: () => models,
      memoryLeafStore: () => fresh,
    });
    try {
      await reopened.memory.zoom({ span: "0" });
      assert.deepEqual(leafTexts(fresh), leaves);
      assert.equal(faux.getPendingResponseCount(), 0);
    } finally {
      await reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
