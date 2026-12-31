import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId, TicketId, WorkerId } from "@eevee/protocol";
import { type Tab, TabHistory, tabDetail, tabId, tabLabels, visibleTabs } from "./tabs.ts";

const projectId = ProjectId.parse("p-43e621adb6");
const otherId = ProjectId.parse("p-79a6cd5180");
const ticket = { projectId, view: "ticket", ticketId: TicketId.from(42) } as const;
const worker = { ...ticket, workerId: WorkerId.from(9), tab: "workers", entry: "75" } as const;
const file = { projectId, view: "file", ws: "ws-9", path: "路径 #1/a.ts", line: "2-12" } as const;

test("without a browser window tab history stays in memory, even when the runtime offers storage", () => {
  const key = ProjectId.parse("p-8e21234921");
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

test("measured tab widths fit without crushing visible tabs and always keep the current tab", () => {
  const open: Tab[] = [
    { id: "board", route: { projectId, view: "board" } },
    {
      id: "t-1",
      title: "长中文标题页签",
      route: { projectId, view: "ticket", ticketId: TicketId.from(1) },
    },
    {
      id: "t-2",
      title: "第二个长标题",
      route: { projectId, view: "ticket", ticketId: TicketId.from(2) },
    },
    { id: "t-3", title: "短", route: { projectId, view: "ticket", ticketId: TicketId.from(3) } },
    {
      id: "t-4",
      title: "另一个",
      route: { projectId, view: "ticket", ticketId: TicketId.from(4) },
    },
  ];
  const widths = new Map([
    ["t-1", 236],
    ["t-2", 220],
    ["t-3", 96],
    ["t-4", 120],
  ]);
  const recent = ["t-4", "t-3", "t-2", "t-1"];
  const narrow = visibleTabs({ open, recent, closed: [] }, "t-1", 300, widths, 36);
  assert.equal(narrow.overflow, true);
  assert.ok(narrow.visible.some((tab) => tab.id === "t-1"));
  assert.ok(narrow.visible.every((tab) => tab.id !== "t-2"));
  const sum = narrow.visible.reduce((total, tab) => total + (widths.get(tab.id) ?? 0), 0);
  assert.ok(sum + 36 <= 300, `chosen tabs ${sum} exceed budget`);
  assert.deepEqual(
    narrow.visible.map((tab) => tab.id),
    open.filter((tab) => narrow.visible.includes(tab)).map((tab) => tab.id),
  );

  const roomy = visibleTabs({ open, recent, closed: [] }, "t-3", 900, widths, 36);
  assert.equal(roomy.overflow, false);
  assert.equal(roomy.visible.length, 4);
});

test("duplicate file basenames get shortest clear suffixes and labels never expose workspace keys", () => {
  const labels = {
    board: "黑板",
    file: "文件",
    ticket: "工单",
    history: "对话历史",
    tasks: "任务",
    settings: "设置",
  } as const;
  const roots = [
    { key: "ws-alpha", path: "C:\\work\\eevee" },
    { key: "ws-beta", path: "C:\\work\\eevee-plugins" },
  ];
  const mk = (ws: `ws-${string}`, path: string) => ({
    id: `file:${ws}/${path}`,
    route: { projectId, view: "file" as const, ws, path },
  });
  const open = [
    mk("ws-alpha", "README.md"),
    mk("ws-alpha", "docs/README.md"),
    mk("ws-alpha", "packages/ui/README.md"),
    mk("ws-alpha", "src/main.ts"),
  ];
  const t = labels as unknown as Parameters<typeof tabLabels>[1];
  const map = tabLabels(open, t, roots);
  const [first, docs, , ts] = open;
  assert.ok(first && docs && ts);
  const values = open.map((tab) => map.get(tab.id));
  assert.equal(new Set(values).size, values.length);
  assert.equal(map.get(ts.id), "main.ts");
  assert.ok(map.get(first.id)?.includes("eevee"));
  assert.ok(!values.some((v) => v?.includes("ws-alpha")));
  assert.equal(tabDetail(docs, t, roots), "eevee · docs/README.md");
  const root = roots[0];
  assert.ok(root);
  assert.equal(tabDetail(docs, t, [root]), "docs/README.md");
  const workRoots = [...roots, { key: "work", path: "C:\\data\\work" }];
  const workDoc = {
    id: "file:work/README.md",
    route: { projectId, view: "file" as const, ws: "work" as const, path: "README.md" },
  };
  assert.equal(
    tabDetail(workDoc, { ...t, projectFiles: "项目文件" }, workRoots),
    "项目文件 · README.md",
  );
});

test("same-named roots and deep shared paths disambiguate by shortest unique path suffix without caps", () => {
  const labels = {
    board: "黑板",
    file: "文件",
    ticket: "工单",
    history: "对话历史",
    tasks: "任务",
    settings: "设置",
  } as unknown as Parameters<typeof tabLabels>[1];
  const roots = [
    { key: "ws-key-one", path: "C:/repos/client" },
    { key: "ws-key-two", path: "D:\\scratch\\client" },
    { key: "ws-key-three", path: "C:\\client" },
    { key: "ws-key-four", path: "D:/client" },
  ];
  const mk = (ws: string, path: string) => ({
    id: `file:${ws}/${path}`,
    route: { projectId, view: "file" as const, ws: ws as `ws-${string}`, path },
  });
  const open = [
    mk("ws-key-one", "src/main.ts"),
    mk("ws-key-two", "src/main.ts"),
    mk("ws-key-one", "docs/main.ts"),
    mk("ws-key-three", "src/main.ts"),
    mk("ws-key-four", "src/main.ts"),
  ];
  const map = tabLabels(open, labels, roots);
  const labelsOut = open.map((tab) => map.get(tab.id) ?? "");
  assert.equal(new Set(labelsOut).size, open.length, `labels collide: ${labelsOut.join(" | ")}`);
  assert.equal(labelsOut[2], "main.ts · docs");
  assert.ok(labelsOut.every((value) => !value.includes("ws-key")));
  const details = open.map((tab) => tabDetail(tab, labels, roots));
  assert.equal(new Set(details).size, open.length, `details collide: ${details.join(" | ")}`);
  assert.ok(details.every((value) => !value.includes("ws-key")));
  const [repoA, repoB] = open;
  assert.ok(repoA && repoB);
  assert.equal(tabDetail(repoA, labels, roots), "repos/client · src/main.ts");
  assert.equal(tabDetail(repoB, labels, roots), "scratch/client · src/main.ts");

  const deepRoots = [
    { key: "ws-deep-a", path: "C:/one/a/b/c/d/e/f/g/h/i/client" },
    { key: "ws-deep-b", path: "D:/two/a/b/c/d/e/f/g/h/i/client" },
  ];
  const deep = [mk("ws-deep-a", "src/main.ts"), mk("ws-deep-b", "src/main.ts")];
  const deepLabels = deepLabelsFor(deep, labels, deepRoots);
  assert.equal(new Set(deepLabels).size, 2, `deep suffix still capped: ${deepLabels.join(" | ")}`);
});

function deepLabelsFor(
  open: Tab[],
  t: Parameters<typeof tabLabels>[1],
  roots: readonly { key: string; path: string }[],
) {
  const map = tabLabels(open, t, roots);
  return open.map((tab) => map.get(tab.id) ?? "");
}
