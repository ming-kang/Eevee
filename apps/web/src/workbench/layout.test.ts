import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId } from "@eevee/protocol";
import { columns, panelRoute, preferences, singlePane } from "./layout.ts";

test("leaving a deep-linked chat releases its implicit panel and never retargets a history entry", () => {
  const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
  const route = { projectId, view: "board", entry: "123" } as const;
  assert.equal(panelRoute(route).entry, undefined);
  assert.equal(panelRoute(route, "chat").entry, "123");
  assert.equal(panelRoute({ ...route, view: "history" }, "chat").entry, undefined);
  assert.equal(panelRoute({ ...route, view: "history" }, "sidebar").entry, "123");
});

test("reference proportions, reset and persisted panel preferences survive zoom", () => {
  const desktop = columns(1440, {});
  assert.equal(desktop.sidebar.size, 245);
  assert.equal(desktop.chat.size, 449);
  const small = columns(1100, {});
  assert.equal(small.sidebar.size, 206);
  assert.equal(small.chat.size, 344);
  const prefs = preferences(JSON.stringify({ sidebar: 370, chat: 635 }));
  for (let width = singlePane + 1; width <= 2370; width += 7) {
    const { sidebar, chat } = columns(width, prefs);
    assert.ok(sidebar.size >= sidebar.min && sidebar.size <= sidebar.max);
    assert.ok(chat.size >= chat.min && chat.size <= chat.max);
    assert.ok(width - sidebar.size - chat.size >= 376);
  }
  assert.equal(columns(1700, prefs).sidebar.size, 370);
  assert.equal(columns(1700, prefs).chat.size, 635);
  assert.equal(columns(1700, { ...prefs, hideSidebar: true }).sidebar.size, 0);
  assert.equal(columns(1700, { ...prefs, hideChat: true }).chat.size, 0);
  assert.deepEqual(columns(1440, preferences("oops")), desktop);
  assert.deepEqual(columns(1440, preferences('{"sidebar":"100px","hideChat":"true"}')), desktop);
});
