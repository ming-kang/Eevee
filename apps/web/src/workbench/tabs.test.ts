import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId, TicketId, WorkerId } from "@eevee/protocol";
import { TabHistory, tabId, visibleTabs } from "./tabs.ts";

const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
const otherId = ProjectId.parse("p-79a6cd51-8042-46ab-a7fb-78f1a84397ec");
const ticket = { projectId, view: "ticket", ticketId: TicketId.from(42) } as const;
const worker = { ...ticket, workerId: WorkerId.from(9), tab: "workers", entry: "75" } as const;
const file = { projectId, view: "file", ws: "ws-9", path: "路径 #1/a.ts", line: "2-12" } as const;

test("without a browser window tab history stays in memory, even when the runtime offers storage", () => {
  const key = ProjectId.parse("p-8e212349-21c3-491a-ba1f-65a47cd459ad");
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let accesses = 0;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      accesses++;
      throw new Error("Unexpected non-browser storage access");
    },
  });
  try {
    new TabHistory(key).visit({ projectId: key, view: "history" });
    assert.equal(new TabHistory(key).latest().view, "history");
    assert.equal(accesses, 0);
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("board stays pinned; worker, diff and editor visits update the right object, not a second tab", () => {
  const tabs = new TabHistory(projectId);
  tabs.visit({ projectId, view: "board", q: "主流程", panel: "sidebar" });
  tabs.visit(ticket, "阅读位置");
  tabs.visit(worker);
  tabs.visit(file);
  tabs.visit({ ...file, mode: "diff", revision: "HEAD" });
  tabs.visit({ ...file, ws: "ws-8" });
  tabs.close("board");
  assert.deepEqual(
    tabs.snapshot().open.map((item) => item.id),
    ["board", ticket.ticketId, tabId(file), tabId({ ...file, ws: "ws-8" })],
  );
  assert.equal(tabs.snapshot().open[1]?.title, "阅读位置");
  assert.deepEqual(tabs.snapshot().open[1]?.route, worker);
  assert.equal(tabs.snapshot().open[2]?.route.revision, "HEAD");
  assert.deepEqual(tabs.snapshot().open[0]?.route, { projectId, view: "board", q: "主流程" });
  tabs.visit(worker);
  tabs.close(tabId(worker));
  assert.equal(tabs.latest().ws, "ws-8");
  tabs.close(tabId(file));
  assert.equal(tabs.latest().ws, "ws-8");
  const saved = new TabHistory(projectId);
  assert.equal(saved.snapshot().closed[0]?.route.revision, "HEAD");
  saved.visit(worker);
  assert.equal(saved.snapshot().closed.length, 1);
  assert.equal(saved.snapshot().open.at(-1)?.title, "阅读位置");
  assert.deepEqual(saved.latest(), worker);
});

test("resolution, hidden panels, deep-linked chat and transient questions do not pollute restored targets", () => {
  const tabs = new TabHistory(otherId);
  tabs.visit({ ...file, projectId: otherId, ws: undefined });
  tabs.visit({ ...file, projectId: otherId });
  assert.equal(tabs.snapshot().open.length, 2);
  tabs.visit({ ...worker, projectId: otherId, panel: "chat" });
  assert.equal(tabs.latest().entry, undefined);
  tabs.visit({ ...worker, projectId: otherId });
  assert.equal(tabs.latest().entry, "75");
  tabs.visit({ view: "board", projectId: otherId, q: "过滤", entry: "10" });
  tabs.visit(file);
  assert.deepEqual(tabs.latest(), { view: "board", projectId: otherId, q: "过滤" });
  for (let i = 0; i < 30; i++) tabs.visit({ ...file, projectId: otherId, path: `folder/${i}.ts` });
  const latest = tabId(tabs.latest());
  const { visible, overflow } = visibleTabs(tabs.snapshot(), latest, 185);
  assert.deepEqual(
    visible.map((tab) => tab.id),
    [latest],
  );
  assert.equal(overflow, true);
  for (const tab of tabs.snapshot().open) tabs.close(tab.id);
  assert.equal(tabs.snapshot().closed.length, 20);
  assert.equal(tabs.latest().view, "board");
});
