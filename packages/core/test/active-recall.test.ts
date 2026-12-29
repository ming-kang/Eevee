import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { browseHistory, listExchanges } from "../src/history/browse.ts";
import type { RouterHistoryIndex } from "../src/history/records.ts";
import { workerHistoryTool } from "../src/history/worker.ts";
import type { ProjectHandle } from "../src/index.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { openTestProject, startTicket } from "./project-fixture.ts";

const emptyIndex: RouterHistoryIndex = {
  position: () => ({ through: 0, count: 0 }),
  replaceTail: () => {},
  byEntry: () => [],
  following: () => [],
  calendar: () => [],
  search: () => [],
  treeDays: () => [],
  tree: () => [],
  turns: () => undefined,
  close: () => {},
};

async function renderPrompt(project: ProjectHandle, conversation: Conversation) {
  const agent = await conversation.agent(BACKGROUND_CONTEXT);
  const input = {
    conversationId: conversation.id,
    agent,
    env: undefined,
    shown: {},
    read: project.harness,
  };
  const sections = new Map<string, string | undefined>();
  for (const entry of agent.sections) {
    sections.set(entry.key, await entry.render(input, BACKGROUND_CONTEXT));
  }
  return { sections, tools: new Map(agent.tools.map((tool) => [tool.name, tool])) };
}

test("Router recommends history only when visible and enabled; Worker gets no Mark or root-history hints", async (t) => {
  const plain = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => plain.close());
  const plainRouter = await renderPrompt(plain.project, plain.project.root);
  assert.equal(plainRouter.tools.has("history"), false);
  assert.doesNotMatch(plainRouter.sections.get("router-role") ?? "", /use history\b/);

  const disabled = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 }, toolPolicy: { router: { history: false } } },
    project: { openRouterIndex: () => emptyIndex },
  });
  t.after(() => disabled.close());
  const disabledRouter = await renderPrompt(disabled.project, disabled.project.root);
  assert.equal(disabledRouter.tools.has("history"), false);
  assert.doesNotMatch(disabledRouter.sections.get("router-role") ?? "", /use history\b/);

  const enabled = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 }, toolPolicy: { router: { read: false } } },
    project: { openRouterIndex: () => emptyIndex },
  });
  t.after(() => enabled.close());
  const routerPrompt = await renderPrompt(enabled.project, enabled.project.root);
  assert.equal(routerPrompt.tools.has("history"), true);
  const routerRole = routerPrompt.sections.get("router-role") ?? "";
  assert.match(routerRole, /When earlier context matters.*use history\b/);

  const started = await startTicket(enabled.project, { title: "Worker", prompt: "Own task." });
  const workerConversation = await enabled.project.harness.conversation(
    workerConversationId(started.workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(workerConversation);
  const workerPrompt = await renderPrompt(enabled.project, workerConversation);
  const workerHistory = workerPrompt.tools.get("history");
  assert.ok(workerHistory);
  const workerText = [
    workerPrompt.sections.get("worker-role") ?? "",
    workerHistory.description,
    JSON.stringify(workerHistory.parameters),
  ].join("\n");
  assert.match(workerText, /your own earlier transcript/i);
  assert.doesNotMatch(workerText, /\bmarks?\b|\bmarked\b|eevee:m-|root history/i);
});

test("empty search results suggest next steps and never mention Mark on Worker misses", async () => {
  const single = listExchanges(emptyIndex, { limit: 10, query: "zephyr-unseen" });
  assert.match(single.text, /No matching history/);
  assert.match(single.text, /other words/i);
  assert.match(single.text, /browse by date/i);

  const multi = listExchanges(emptyIndex, { limit: 10, query: "alpha beta" });
  assert.match(multi.text, /No exchange contains all of these words\./);

  const marked = listExchanges(emptyIndex, { limit: 10, query: "zephyr", marked: true });
  assert.match(marked.text, /omit marked/i);

  const period = browseHistory(emptyIndex, "2020-05", { limit: 10 });
  assert.notEqual(period.text, "No matching history.");
  assert.match(period.text, /wider date range|keyword/i);

  const tx = { latestEntryId: async () => 20, scanEntries: async () => ({ items: [] }) };
  const api = { conversationId: 7, commit: async (fn: (tx: unknown) => unknown) => fn(tx) };
  const result = await workerHistoryTool.execute(
    { action: "search", query: "zephyr-unseen" },
    api as never,
    BACKGROUND_CONTEXT,
  );
  const block = result.output?.[0];
  const text = block?.type === "text" ? block.text : "";
  assert.match(text, /No matches\..*other words/i);
  assert.doesNotMatch(text, /\bmarks?\b|eevee:m-/i);
});
