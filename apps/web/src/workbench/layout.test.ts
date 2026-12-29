import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId, QuestionId, TicketId, WorkerId } from "@eevee/protocol";
import {
  alertNavigation,
  alertRoute,
  columns,
  panelRoute,
  preferences,
  singlePane,
} from "./layout.ts";

test("leaving a deep-linked chat releases its implicit panel and never retargets a history entry", () => {
  const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
  const route = { projectId, view: "board", entry: "123" } as const;
  assert.equal(panelRoute(route).entry, undefined);
  assert.equal(panelRoute(route, "chat").entry, "123");
  assert.equal(panelRoute({ ...route, view: "history" }, "chat").entry, undefined);
  assert.equal(panelRoute({ ...route, view: "history" }, "sidebar").entry, "123");
});

test("a compact alert never treats a history or Worker entry as a Router link", () => {
  const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
  const questionId = QuestionId.from(7);
  const history = { projectId, view: "history", q: "draft", entry: "123" } as const;
  const worker = {
    projectId,
    view: "ticket",
    ticketId: TicketId.from(1),
    workerId: WorkerId.from(1),
    entry: "456",
  } as const;
  for (const route of [history, worker]) {
    const { target } = alertNavigation(projectId, questionId, true, route);
    assert.equal(target.panel, "chat");
    assert.equal(target.entry, undefined);
    assert.equal(alertNavigation(projectId, questionId, false, route).target.entry, route.entry);
  }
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

test("alert navigation uses a clean board target and lets pane actions reveal chat", () => {
  const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
  const withQuestion = alertRoute(projectId, QuestionId.from(7));
  assert.deepEqual(withQuestion, { projectId, view: "board", questionId: QuestionId.from(7) });
  assert.ok(!("panel" in withQuestion));
  const fallback = alertRoute(projectId);
  assert.deepEqual(fallback, { projectId, view: "board" });
});

test("compact alerts reveal chat in one route while desktop alerts use a clean URL plus show-chat", () => {
  const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
  const otherId = ProjectId.parse("p-79a6cd51-8042-46ab-a7fb-78f1a84397ec");
  const questionId = QuestionId.from(9);
  const current = { projectId: otherId, view: "board" } as const;
  assert.deepEqual(alertNavigation(projectId, questionId, true, current), {
    target: { projectId, view: "board", questionId, panel: "chat", entry: undefined },
    showChat: false,
  });
  assert.deepEqual(alertNavigation(projectId, undefined, true, current), {
    target: { projectId, view: "board", panel: "chat", entry: undefined },
    showChat: false,
  });
  assert.deepEqual(alertNavigation(projectId, questionId, false, current), {
    target: { projectId, view: "board", questionId },
    showChat: true,
  });
});

test("same-project alerts keep the current ticket context instead of forcing the board", () => {
  const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
  const questionId = QuestionId.from(12);
  const ticketId = TicketId.from(42);
  const current = { projectId, view: "ticket", ticketId, tab: "workers" } as const;
  assert.deepEqual(alertNavigation(projectId, questionId, false, current), {
    target: { ...current, questionId },
    showChat: true,
  });
  assert.deepEqual(alertNavigation(projectId, questionId, true, current), {
    target: { ...current, questionId, panel: "chat", entry: undefined },
    showChat: false,
  });
  const history = { projectId, view: "history", q: "a" } as const;
  assert.deepEqual(alertNavigation(projectId, questionId, false, history), {
    target: { projectId, view: "history", q: "a", questionId },
    showChat: true,
  });
});
