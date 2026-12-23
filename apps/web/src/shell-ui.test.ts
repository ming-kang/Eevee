import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketId, type TicketSummary } from "@eevee/protocol";
import {
  filterCommands,
  filterQuickOpen,
  type QuickOpenCandidate,
  rememberRecent,
  withFoundTickets,
  withRecent,
} from "./command-palette.ts";
import { createEscapeStack } from "./escape-stack.ts";
import { type Command, commandGroups, ticketCommands } from "./global-commands-core.ts";
import {
  clampWidth,
  layoutKind,
  parseStoredCollapsed,
  parseStoredWidth,
  resolveEffectivePanelWidths,
  splitFits,
} from "./layout.ts";
import { crashDetail } from "./panel-reset.ts";

const base = {
  viewportWidth: 1440,
  navWidth: 240,
  inspectorWidth: 380,
  navCollapsed: false,
  inspectorCollapsed: false,
};

test("effective widths keep preferences, trim inspector first, and honor collapsed panes", () => {
  const { nav, inspector } = resolveEffectivePanelWidths(base);
  assert.equal(nav, 240);
  assert.equal(inspector, 380);
  const prefs = { ...base, viewportWidth: 1201, navWidth: 400, inspectorWidth: 900 };
  const trimmed = resolveEffectivePanelWidths(prefs);
  assert.equal(trimmed.nav, 400);
  assert.equal(trimmed.inspector, 361);
  assert.equal(trimmed.inspectorMax, 361);
  assert.equal(resolveEffectivePanelWidths({ ...prefs, viewportWidth: 1920 }).inspector, 800);
  const collapsed = resolveEffectivePanelWidths({
    ...prefs,
    navCollapsed: true,
    inspectorCollapsed: true,
  });
  assert.equal(collapsed.nav, 0);
  assert.equal(collapsed.inspector, 0);
});

test("only a narrow touch screen gets the phone layout, however narrow a desktop window is", () => {
  const kinds = (coarse: boolean) =>
    [390, 880, 881, 1200, 1201].map((width) => layoutKind(width, coarse));
  assert.deepEqual(kinds(true), ["mobile", "mobile", "drawer", "drawer", "wide"]);
  assert.deepEqual(kinds(false), ["compact", "compact", "drawer", "drawer", "wide"]);
});

test("the Router fits beside a document once each side has 360 px", () => {
  assert.equal(splitFits({ viewportWidth: 720, nav: 0, inspector: 0 }), true);
  assert.equal(splitFits({ viewportWidth: 719, nav: 0, inspector: 0 }), false);
  assert.equal(splitFits({ viewportWidth: 1300, nav: 280, inspector: 380 }), false);
});

test("panes over the page claim no docked width; widths clamp and malformed prefs use defaults", () => {
  const narrow = resolveEffectivePanelWidths({ ...base, viewportWidth: 880 });
  assert.equal(narrow.nav, 0);
  assert.equal(narrow.inspector, 0);
  assert.equal(clampWidth(152, 200, 360), 200);
  assert.equal(clampWidth(271.7, 200, 360), 272);
  assert.equal(clampWidth(812, 200, 360), 360);
  for (const value of [null, "", "  ", "bad", "Infinity", "-42", "0"])
    assert.equal(parseStoredWidth(value, 380, 300, 800), 380);
  assert.equal(parseStoredWidth("280", 380, 300, 800), 300);
  assert.equal(parseStoredWidth("900", 380, 300, 800), 800);
  assert.equal(parseStoredWidth("406.5", 380, 300, 800), 407);
  assert.equal(parseStoredCollapsed("1"), true);
  for (const value of [null, "", "0", "true"]) assert.equal(parseStoredCollapsed(value), false);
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

const ticket = (id: number, title: string, updatedAt: number, status = "draft") =>
  ({ id: TicketId.from(id), title, updatedAt, status }) as TicketSummary;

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
    ticket(1, "Export CSV", 90, "done"),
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

test("tickets waiting for the user lead the palette, then stuck ones", () => {
  const listed = ticketCommands(
    [
      ticket(1, "Newest", 90),
      { ...ticket(2, "Later", 80, "failed"), aside: true as const },
      ticket(3, "Stuck", 20, "blocked"),
      ticket(4, "Asks", 10, "running"),
    ],
    new Set([TicketId.from(4)]),
    ticketCommand(() => {}),
  );
  assert.deepEqual(
    listed.map(({ label }) => label),
    ["Asks", "Stuck", "Newest", "Later"],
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

test("Tickets found by the server join the palette without moving what is already shown", () => {
  const command = ticketCommand(() => {});
  const board = { id: "board", group: "Navigate", label: "Export board", run: () => {} };
  const shown = [command(ticket(12, "Export CSV", 1)), board];
  const found = [ticket(12, "Export CSV", 1), ticket(3, "Import", 1)].map(command);
  const labels = (query: string, items: Command[] = shown, extra = found) =>
    withFoundTickets(items, extra, query).map(({ label }) => label);
  assert.deepEqual(labels("export"), ["Export CSV", "Import", "Export board"]);
  assert.deepEqual(labels("t-3"), ["Import", "Export CSV", "Export board"]);
  assert.deepEqual(labels("export", [board]), ["Export board", "Export CSV", "Import"]);
  assert.deepEqual(labels("export", shown, []), ["Export CSV", "Export board"]);
});

test("a better match moves its group ahead of loosely matching commands", () => {
  const items = [
    { group: "Navigate", label: "Compact board" },
    { group: "Tickets", label: "Board export", detail: "t-3" },
    { group: "Navigate", label: "Open documents" },
  ];
  assert.deepEqual(
    filterCommands(items, "board").map((item) => item.label),
    ["Board export", "Compact board"],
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
