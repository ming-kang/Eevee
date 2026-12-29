import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketId, type TicketSummary } from "@eevee/protocol";
import {
  filterCommands,
  filterQuickOpen,
  type QuickOpenCandidate,
  rememberRecent,
  withRecent,
} from "./command-palette.ts";
import { createEscapeStack } from "./escape-stack.ts";
import { type Command, commandGroups, ticketCommands } from "./global-commands-core.ts";
import {
  CENTER_MIN,
  CHAT_DEFAULT,
  CHAT_MIN,
  clampWidth,
  collapsesOnDrag,
  layoutKind,
  NAV_DEFAULT,
  NAV_MAX,
  NAV_MIN,
  nextPaneFocus,
  paneVisibility,
  parseChatWidth,
  parseNavWidth,
  parseStoredCollapsed,
  parseStoredWidth,
  resolveEffectivePanelWidths,
  resolveWidthCommit,
  revealPaneInFocus,
} from "./layout.ts";
import { crashDetail } from "./panel-reset.ts";
import { documentPlace, START } from "./place.ts";

const base = {
  viewportWidth: 1440,
  kind: "wide" as const,
  navWidth: NAV_DEFAULT,
  chatWidth: CHAT_DEFAULT,
  navCollapsed: false,
  chatCollapsed: false,
};

test("desktop tucks away navigation before chat; touch screens use bottom navigation", () => {
  assert.equal(layoutKind(1040, false), "wide");
  assert.equal(layoutKind(1039, false), "drawer");
  assert.equal(layoutKind(800, false), "drawer");
  assert.equal(layoutKind(799, false), "compact");
  assert.equal(layoutKind(881, true), "drawer");
  assert.equal(layoutKind(880, true), "mobile");
  for (const kind of ["compact", "mobile"] as const) {
    const { nav, chat } = resolveEffectivePanelWidths({ ...base, viewportWidth: 640, kind });
    assert.deepEqual({ nav, chat }, { nav: 0, chat: 0 });
  }
});

test("the file tree and Router flank the Board and documents and collapse independently", () => {
  const document = documentPlace({ path: "README.md" });
  for (const place of [START, document]) {
    for (const nav of [true, false]) {
      for (const chat of [true, false]) {
        const panes = paneVisibility("wide", place, { nav, chat });
        assert.equal(panes.shown, place === START ? "board" : "document");
        assert.equal(panes.navClosed, nav);
        assert.equal(panes.chatClosed, chat);
        assert.equal(panes.drawer, undefined);
      }
    }
  }
});

test("narrow layouts reveal files and chat without replacing the center tab", () => {
  const hidden = { nav: false, chat: true };
  const document = documentPlace({ path: "README.md" });
  const chat = paneVisibility("compact", { ...START, surface: "chat" }, hidden);
  assert.equal(chat.drawer, "right");
  assert.equal(chat.shown, "board");
  assert.equal(chat.navClosed, true);
  assert.equal(chat.chatClosed, false);
  assert.equal(paneVisibility("compact", { ...document, surface: "chat" }, hidden).drawer, "right");
  assert.equal(paneVisibility("compact", { ...START, surface: "sidebar" }, hidden).drawer, "left");
  assert.equal(paneVisibility("mobile", { ...START, surface: "sidebar" }, hidden).chatClosed, true);
});

test("Router history uses the chat drawer without replacing its underlying document", () => {
  const place = { ...documentPlace({ path: "notes.md" }), surface: "history" as const };
  for (const kind of ["compact", "mobile"] as const) {
    const pane = paneVisibility(kind, place, { nav: false, chat: true });
    assert.equal(pane.shown, "document");
    assert.equal(pane.chatClosed, false);
    assert.equal(pane.drawer, kind === "compact" ? "right" : undefined);
  }
});

test("docked panes preserve a readable center even with oversized stored widths", () => {
  for (const viewportWidth of [800, 900, 1039, 1040, 1200, 1440, 1920]) {
    const kind = layoutKind(viewportWidth, false);
    for (const navWidth of [NAV_MIN, NAV_DEFAULT, NAV_MAX]) {
      for (const chatWidth of [CHAT_MIN, CHAT_DEFAULT, 1600]) {
        const { nav, chat } = resolveEffectivePanelWidths({
          ...base,
          kind,
          viewportWidth,
          navWidth,
          chatWidth,
        });
        if (kind === "drawer") assert.equal(nav, 0);
        else assert.ok(nav >= NAV_MIN && nav <= NAV_MAX);
        assert.ok(chat >= CHAT_MIN);
        assert.ok(viewportWidth - nav - chat >= CENTER_MIN);
      }
    }
  }
  assert.deepEqual(resolveEffectivePanelWidths({ ...base, viewportWidth: 1040 }), {
    nav: 240,
    chat: 360,
    navMax: 240,
    chatMax: 360,
  });
});

test("each pane collapses independently and chat can use all spare space", () => {
  const widths = (patch: Partial<typeof base>) => {
    const { nav, chat } = resolveEffectivePanelWidths({ ...base, ...patch });
    return [nav, chat];
  };
  assert.deepEqual(widths({}), [240, 460]);
  assert.deepEqual(widths({ chatCollapsed: true }), [240, 0]);
  assert.deepEqual(widths({ navCollapsed: true }), [0, 460]);
  assert.deepEqual(widths({ chatCollapsed: true, navCollapsed: true }), [0, 0]);
  assert.deepEqual(widths({ chatWidth: 1200 }), [240, 760]);
  assert.deepEqual(widths({ chatWidth: 1200, viewportWidth: 1920 }), [240, 1200]);
  assert.deepEqual(widths({ navCollapsed: true, chatWidth: 1600, viewportWidth: 1920 }), [0, 1480]);
});

test("only dragging past the threshold collapses a pane, keyboard resizing clamps", () => {
  for (const [side, min] of [
    ["left", NAV_MIN],
    ["right", CHAT_MIN],
  ] as const) {
    assert.equal(collapsesOnDrag(side, min - 50), false);
    assert.deepEqual(resolveWidthCommit(side, min - 51, true, 480), { collapse: true });
    assert.deepEqual(resolveWidthCommit(side, min - 51, false, 480), {
      collapse: false,
      width: min,
    });
    assert.deepEqual(resolveWidthCommit(side, min - 50, true, 480), {
      collapse: false,
      width: min,
    });
    assert.deepEqual(resolveWidthCommit(side, 760, true, 480), { collapse: false, width: 480 });
  }
});

test("revealing either side in focus mode leaves the other one hidden", () => {
  const focused = nextPaneFocus(null);
  assert.deepEqual(focused, { nav: true, chat: true });
  const afterOpenNav = revealPaneInFocus(focused, "left");
  assert.deepEqual(afterOpenNav, { nav: false, chat: true });
  assert.deepEqual(revealPaneInFocus(focused, "right"), { nav: true, chat: false });
  assert.deepEqual(nextPaneFocus(afterOpenNav), focused);
  assert.equal(nextPaneFocus(focused), null);
  assert.equal(revealPaneInFocus(null, "left"), null);
});

test("stored widths clamp and malformed preferences use defaults", () => {
  assert.equal(clampWidth(152, 200, 360), 200);
  assert.equal(clampWidth(271.7, 200, 360), 272);
  assert.equal(clampWidth(812, 200, 360), 360);
  for (const value of [null, "", "  ", "bad", "NaN", "Infinity", "-Infinity", "-42", "0"]) {
    assert.equal(parseStoredWidth(value, 460, 360, Number.POSITIVE_INFINITY), 460);
    assert.equal(parseNavWidth(value), NAV_DEFAULT);
    assert.equal(parseChatWidth(value), CHAT_DEFAULT);
  }
  assert.equal(parseNavWidth("150"), NAV_MIN);
  assert.equal(parseNavWidth("9999"), NAV_MAX);
  assert.equal(parseChatWidth("100"), CHAT_MIN);
  assert.equal(parseChatWidth("1400"), 1400);
  assert.equal(parseStoredWidth("406.5", 460, 360, 800), 407);
  assert.equal(parseStoredCollapsed("1"), true);
  for (const value of [null, "", "0", "true", "yes", "2"])
    assert.equal(parseStoredCollapsed(value), false);
});

const commands = [
  { group: "Projects", label: "UI Overhaul" },
  { group: "Navigate", label: "Documents" },
  { group: "Navigate", label: "Board", keywords: "Board" },
  { group: "Appearance", label: "Slate", keywords: "switch theme" },
];

test("command palette preserves order on blank, groups once, and matches fuzzy/group/label/aliases", () => {
  assert.deepEqual(filterCommands(commands, "   "), commands);
  const scattered = [
    { group: "Navigate", label: "Router" },
    { group: "Router", label: "Compact conversation" },
    { group: "Navigate", label: "Documents" },
  ];
  assert.deepEqual(
    filterCommands(scattered, "").map((i) => i.label),
    ["Router", "Documents", "Compact conversation"],
  );
  assert.deepEqual(filterCommands(commands, "  tHeMe slatE "), [commands[3]]);
  assert.deepEqual(filterCommands(commands, "nav dcmnts"), [commands[1]]);
  assert.deepEqual(filterCommands(commands, "tnemucod"), []);
  assert.deepEqual(filterCommands(commands, "board"), [commands[2]]);
  const settings = {
    group: "设置",
    label: "打开供应商设置",
    keywords: "Open provider settings group",
  };
  assert.deepEqual(filterCommands([settings], "provider"), [settings]);
  assert.deepEqual(
    filterCommands([settings], "opsngr"),
    [],
    "hidden words match whole, not scattered",
  );
});

const ticket = (
  id: number,
  title: string,
  updatedAt: number,
  closed = false,
  activity?: "running" | "idle",
) =>
  ({
    id: TicketId.from(id),
    title,
    updatedAt,
    ...(closed ? { closedAt: 1 } : activity ? { activity } : {}),
  }) as TicketSummary;

const ticketCommand =
  (open: (id: string) => void) =>
  ({ id, title }: TicketSummary) => ({
    id: `ticket:${id}`,
    ticketId: id,
    group: "Tickets",
    label: title,
    detail: id,
    run: () => open(id),
  });

test("the palette lists recent open tickets and finds the rest by title or exact number", () => {
  const opened: string[] = [];
  const tickets = [
    ticket(1, "Export CSV", 90, true),
    ...Array.from({ length: 12 }, (_, i) => ticket(i + 2, `Chore ${i + 2}`, i)),
  ];
  const items = ticketCommands(
    tickets,
    new Set(),
    ticketCommand((id) => opened.push(id)),
  );
  assert.deepEqual(
    filterCommands(items, "").map((item) => item.detail),
    ["t-13", "t-12", "t-11", "t-10", "t-9"],
  );
  assert.equal(filterCommands(items, "T-1")[0]?.label, "Export CSV");
  filterCommands(items, "csv")[0]?.run();
  assert.deepEqual(opened, ["t-1"]);
});

test("tickets waiting for the user lead the palette, then running, idle and closed", () => {
  const listed = ticketCommands(
    [
      ticket(1, "Newest", 90),
      ticket(2, "Later", 80, true),
      ticket(3, "Busy", 20, false, "running"),
      ticket(4, "Asks", 10, false, "running"),
    ],
    new Set([TicketId.from(4)]),
    ticketCommand(() => {}),
  );
  assert.deepEqual(
    listed.map(({ label }) => label),
    ["Asks", "Busy", "Newest", "Later"],
  );
});

test("recently used commands come first, even those that only show up in a search", () => {
  const items = [
    { id: "board", group: "Navigate", label: "Board" },
    { id: "dark", group: "Appearance", label: "Dark", searchOnly: true },
    { id: "files", group: "Navigate", label: "Files" },
  ];
  const listed = filterCommands(withRecent(items, ["dark", "gone", "files"], "Recent"), "");
  assert.deepEqual(
    listed.map(({ group, id }) => [group, id]),
    [
      ["Recent", "dark"],
      ["Recent", "files"],
      ["Navigate", "board"],
    ],
  );
  assert.deepEqual(rememberRecent(["a", "b", "c"], "b"), ["b", "a", "c"]);
  assert.deepEqual(rememberRecent(["a", "b", "c"], "d"), ["d", "a", "b"]);
});

test("server ticket titles rank with local commands and body-only hits come last without duplicates", () => {
  const command = ticketCommand(() => {});
  const board = { id: "board", group: "Navigate", label: "Export board", run: () => {} };
  const shown: Command[] = [
    command(ticket(12, "Export CSV", 1)),
    board,
    command(ticket(3, "Import", 1)),
  ];
  const found = [ticket(12, "Export CSV", 1), ticket(3, "Import", 1), ticket(2, "Export", 1)].map(
    command,
  );
  const labels = (query: string, items = shown, extra = found) =>
    filterCommands(items, query, extra).map(({ label }) => label);
  assert.deepEqual(labels("export"), ["Export", "Export CSV", "Export board", "Import"]);
  assert.deepEqual(labels("t-3", [board], [command(ticket(3, "Import", 1))]), ["Import"]);
  assert.deepEqual(labels("2", shown, [command(ticket(2, "Export", 1))]), ["Export", "Export CSV"]);
  assert.deepEqual(labels("export", shown, []), ["Export CSV", "Export board"]);
});

test("command search ranks individual hits across groups without promoting weak group mates", () => {
  const items = [
    { group: "Navigate", label: "Compact board" },
    { group: "Tickets", label: "Board export", detail: "t-3" },
    { group: "Navigate", label: "Board" },
    { group: "Create", label: "Board preview" },
    { group: "Navigate", label: "Open documents" },
  ];
  assert.deepEqual(
    filterCommands(items, "board").map((item) => item.label),
    ["Board", "Board export", "Board preview", "Compact board"],
  );
});

const quickOpenItems: QuickOpenCandidate[] = [
  { name: "documents.tsx", path: "apps/web/src/documents.tsx" },
  { name: "app.tsx", path: "apps/web/src/app.tsx" },
  { name: "http-routes.ts", path: "packages/engine/src/http-routes.ts" },
  { name: "workspace-files.ts", path: "packages/engine/src/workspace-files.ts" },
];

test("quick open ranks an exact name match before path matches", () => {
  assert.deepEqual(
    filterQuickOpen(quickOpenItems, "app.tsx").map((i) => i.name),
    ["app.tsx", "documents.tsx"],
  );
});

test("quick open preserves file order for empty queries", () => {
  assert.deepEqual(filterQuickOpen(quickOpenItems, "  "), quickOpenItems);
});

test("Escape dispatches only to the topmost layer and cleans up removed layers", (t) => {
  const keydown = (key: string, options = {}) =>
    Object.assign(new Event("keydown", { cancelable: true }), { key, ...options });
  const target = new EventTarget();
  const add = t.mock.method(target, "addEventListener");
  const remove = t.mock.method(target, "removeEventListener");
  const push = createEscapeStack(target);
  const calls: string[] = [];
  const unmountDrawer = push(() => calls.push("drawer"));
  const unmountSelect = push(() => calls.push("select"));
  const unmountPicker = push(() => calls.push("picker"));
  assert.equal(add.mock.callCount(), 1);
  assert.equal(add.mock.calls[0]?.arguments[2], true);
  const event = keydown("Escape");
  assert.equal(target.dispatchEvent(event), false);
  assert.equal(event.cancelBubble, true);
  assert.deepEqual(calls, ["picker"]);
  unmountSelect();
  unmountPicker();
  target.dispatchEvent(keydown("Escape", { repeat: true }));
  target.dispatchEvent(keydown("Escape", { isComposing: true }));
  target.dispatchEvent(keydown("Enter"));
  target.dispatchEvent(keydown("Escape"));
  assert.deepEqual(calls, ["picker", "drawer"]);
  unmountDrawer();
  unmountDrawer();
  assert.equal(remove.mock.callCount(), 1);
  assert.equal(target.dispatchEvent(keydown("Escape")), true);
  assert.deepEqual(calls, ["picker", "drawer"]);
});

test("the palette groups neighbouring commands and keeps their overall row numbers", () => {
  const commands = ["a", "a", "b", "a"].map((group) => ({ group }));
  assert.deepEqual(
    commandGroups(commands).map(({ group, items }) => [group, items.map(({ row }) => row)]),
    [
      ["a", [0, 1]],
      ["b", [2]],
      ["a", [3]],
    ],
  );
});

test("a crashed panel keeps its message and the first lines of both stacks", () => {
  const error = new Error("boom");
  error.stack = ["Error: boom", ...Array.from({ length: 30 }, (_, i) => `    at f${i}`)].join("\n");
  const detail = crashDetail(error, "\n    at Board\n    at App");
  assert.equal(detail.match(/boom/g)?.length, 1);
  assert.ok(detail.includes("at f10") && !detail.includes("at f11"));
  assert.ok(detail.endsWith("    at Board\n    at App"));
  assert.equal(crashDetail("just text"), "just text");
});
