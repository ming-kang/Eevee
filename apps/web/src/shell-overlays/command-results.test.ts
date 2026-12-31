import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId, QuestionId, TicketId } from "@eevee/protocol";
import { formatHash, parseHash } from "../route.ts";
import {
  buildCommandResults,
  type CommandContext,
  fileLocation,
  selectionIndex,
  ticketQuery,
} from "./command-results.ts";
import { labels } from "./labels.ts";
import { keyLabel, shortcutFor } from "./shortcuts.ts";

const projectId = ProjectId.parse("p-12345678ab");
const other = ProjectId.parse("p-87654321ab");
const active = { id: TicketId.from(7), title: "Fix navigation", updatedAt: 1 };
const closed = { id: TicketId.from(78), title: "Previously closed", updatedAt: 50, closedAt: 51 };
const pending = { id: QuestionId.from(3), status: "pending" as const, ticketId: active.id };
const context: CommandContext = {
  route: { projectId, view: "board", q: "docs" },
  mode: "commands",
  scheme: "dark",
  projects: [
    { id: projectId, title: "Current" },
    { id: other, title: "Another project" },
  ],
  tickets: [closed, { ...active, id: TicketId.from(9), title: "Fix tabs", updatedAt: 10 }, active],
  questions: [pending],
};
const results = (query: string, patch: Partial<CommandContext> = {}) =>
  buildCommandResults(query, { ...context, ...patch }, labels.en);

test("empty palette lists recent actions once, then open tickets with pending questions first", () => {
  const items = results("", { recent: ["history", "board"], reopenTitle: "Readme.md" });
  assert.deepEqual(
    items.slice(0, 2).map((item) => item.id),
    ["history", "board"],
  );
  assert.equal(new Set(items.map((item) => item.id)).size, items.length);
  assert.deepEqual(
    items.filter((item) => item.group === "tickets").map((item) => item.id),
    [active.id, TicketId.from(9)],
  );
  assert.deepEqual(items.find(({ id }) => id === "question")?.operation, {
    kind: "go",
    route: { ...context.route, questionId: pending.id },
  });
  assert.deepEqual(items.find(({ id }) => id === "reopen")?.operation, {
    kind: "run",
    action: "reopen-tab",
  });
  assert.ok(!results("", { questions: [] }).some(({ id }) => id === "reopen" || id === "question"));
});

test("recent hidden actions stay discoverable without surfacing unrelated settings", () => {
  const items = results("", { recent: ["settings:models", "sidebar", "newProject"] });
  assert.deepEqual(
    items.slice(0, 3).map((item) => item.id),
    ["settings:models", "sidebar", "newProject"],
  );
  assert.ok(!items.some(({ id }) => id === "settings:mcp"));
  assert.ok(
    !results("", { route: { view: "projects" }, recent: ["sidebar", "settings:project"] }).some(
      ({ id }) => id === "sidebar" || id === "settings:project",
    ),
  );
});

test("server content hits join window results once; exact ticket numbers beat partial matches", () => {
  assert.equal(ticketQuery(" #7 "), "t-7");
  for (const query of ["7", "t-7", "#7"]) assert.equal(results(query)[0]?.id, active.id);
  const found = results("fix", { found: [closed, active] });
  assert.deepEqual(
    found.filter(({ group }) => group === "tickets").map(({ id }) => id),
    [active.id, TicketId.from(9), closed.id],
  );
  assert.deepEqual(found[0]?.operation, {
    kind: "go",
    route: { projectId, view: "ticket", ticketId: active.id },
  });
  assert.equal(results("unrelated").length, 0);
});

test("project switch, bilingual aliases, settings and global scope produce only applicable actions", () => {
  assert.deepEqual(results("another")[0]?.operation, { kind: "project", projectId: other });
  assert.equal(results(other)[0]?.id, other);
  assert.equal(results("外观")[0]?.id, "settings:appearance");
  assert.deepEqual(results("石墨")[0]?.operation, { kind: "preset", value: "graphite" });
  assert.deepEqual(results("纸笺")[0]?.operation, { kind: "preset", value: "paper" });
  for (const section of Object.keys(labels.en.sections)) {
    const target =
      section === "providers"
        ? { section: "models", entry: section }
        : section === "usage"
          ? { section: "project", entry: section }
          : { section };
    assert.deepEqual(
      results(section).find((item) => item.id === `settings:${section}`)?.operation,
      { kind: "go", route: { projectId, view: "settings", ...target } },
    );
  }
  const global = results("", { route: { view: "projects" } });
  assert.ok(global.every(({ id }) => id !== "quickOpen" && id !== "board" && id !== "history"));
  assert.equal(global.filter(({ group }) => group === "projects").length, 2);
});

test("settings aliases target exact General items in both locales without applying a preference", () => {
  for (const t of Object.values(labels)) {
    const find = (word: string) => buildCommandResults(word, context, t)[0]?.operation;
    for (const [word, q] of Object.entries({
      语言: "language",
      theme: "theme",

      字号: "font-size",
      "font size": "font-size",
      proxy: "proxy",
      通知: "notifications",
    })) {
      assert.deepEqual(find(word), {
        kind: "go",
        route: { projectId, view: "settings", section: "appearance", q },
      });
    }
    assert.deepEqual(find("供应商"), {
      kind: "go",
      route: { projectId, view: "settings", section: "models", entry: "providers" },
    });
    assert.deepEqual(find("tokens"), {
      kind: "go",
      route: { projectId, view: "settings", section: "project", entry: "usage" },
    });
    for (const [word, section] of Object.entries({
      通用: "appearance",
      model: "models",

      技能: "skills",
      MCP: "mcp",
    })) {
      assert.deepEqual(find(word), { kind: "go", route: { projectId, view: "settings", section } });
    }
  }
});

test("theme preset commands only offer paper and graphite", () => {
  assert.deepEqual(
    results("theme")
      .filter((item) => item.id.startsWith("preset:"))
      .map((item) => item.id),
    ["preset:paper", "preset:graphite"],
  );
  assert.deepEqual(results("Paper")[0]?.operation, { kind: "preset", value: "paper" });
  assert.ok(!results("slate").some((item) => item.id === "preset:slate"));
});

test("without a project, provider setup is available but usage and removed font commands are absent", () => {
  const route = { view: "projects" } as const;
  assert.deepEqual(results("providers", { route })[0]?.operation, {
    kind: "go",
    route: { view: "settings", projectId: undefined, section: "models", entry: "providers" },
  });
  for (const word of ["usage", "tokens", "typeface", "字体", "font", ""]) {
    assert.ok(
      !results(word, { route, recent: ["settings:appearance:font", "settings:usage"] }).some(
        (item) => ["settings:appearance:font", "settings:usage"].includes(item.id),
      ),
    );
  }
});

test("message search uses history snippets, suppresses tools, and routes to the exact dialogue context", () => {
  const row = {
    source: "user" as const,
    entryId: 45,
    at: 0,
    preview: "Original",
    marks: [{ author: "user" as const, text: "See this detail", references: [] }],
  };
  const messages = [
    { ...row, source: "tool" as const, entryId: 44 },
    row,
    row,
    {
      ...row,
      source: "assistant" as const,
      entryId: 46,
      preview: "A detail from Router",
      marks: [],
    },
  ];
  const hits = results("detail", { messages }).filter((item) => item.group === "messages");
  assert.equal(hits.length, 2);
  assert.equal(hits[0]?.label, "See this detail");
  assert.match(hits[0]?.detail ?? "", /Marked · You/);
  assert.match(hits[1]?.detail ?? "", /Router/);
  assert.deepEqual(hits[0]?.operation, {
    kind: "go",
    route: { projectId, view: "history", mode: "dialogue", q: "detail", entry: "45" },
  });
  assert.deepEqual(results("detail", { mode: "quick-open", messages }), []);
  assert.ok(!results("", { messages }).some((item) => item.group === "messages"));
});

test("quick open normalizes Windows input, keeps workspace identity and routes to the requested line", () => {
  assert.deepEqual(fileLocation("C:\\src\\index.ts:12:3"), { path: "C:/src/index.ts", line: "12" });
  assert.deepEqual(fileLocation("C:27"), { path: "C:27" });
  assert.deepEqual(fileLocation("foo:0"), { path: "foo:0" });
  const file = {
    name: "a #1.ts",
    path: "src/a #1.ts",
    dir: "src",
    workspace: "ws-abc" as const,
    label: "src/a #1.ts",
  };
  const files = results("src/a #1.ts:4-7", {
    mode: "quick-open",
    files: [file, file, { ...file, workspace: "ws-def" }],
  });
  assert.equal(files.length, 2);
  const op = files[0]?.operation;
  assert.ok(op?.kind === "go");
  assert.deepEqual(parseHash(formatHash(op.route)), {
    projectId,
    view: "file",
    ws: file.workspace,
    path: file.path,
    line: "4-7",
  });
  assert.equal(selectionIndex(files, files[0]?.id, -1), 1);
  assert.equal(selectionIndex(files, files[1]?.id, 1), 0);
  assert.equal(selectionIndex([], "missing"), -1);
});

test("quick open merges recent file tabs and server hits by workspace + path, preserving the tab unless a line is specified", () => {
  const tab = {
    projectId,
    view: "file" as const,
    ws: "ws-abc" as const,
    path: "src/Case.ts",
    mode: "diff",
  };
  const data: CommandContext = {
    ...context,
    mode: "quick-open",
    openFiles: [tab],
    files: [{ workspace: tab.ws, name: "Case.ts", path: tab.path, label: tab.path, dir: "src" }],
  };
  const found = results("", data);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0]?.operation, { kind: "go", route: tab });
  assert.equal(results("missing", { ...data, files: [] }).length, 0);
  assert.deepEqual(results("Case.ts:20", data)[0]?.operation, {
    kind: "go",
    route: { projectId, view: "file", ws: tab.ws, path: tab.path, line: "20" },
  });
});

test("same-name roots remain distinct before and after file lookup, including recent tabs", () => {
  const roots = [
    { key: "ws-east" as const, path: "C:\\east\\repo" },
    { key: "ws-west" as const, path: "/west/repo" },
  ];
  const path = "src/main.ts";
  const files = roots.map(({ key }) => ({
    workspace: key,
    path,
    label: `repo/${path}`,
    name: "main.ts",
    dir: "repo/src",
  }));
  const tab = { projectId, view: "file" as const, ws: "ws-west" as const, path, mode: "diff" };
  const data: CommandContext = { ...context, mode: "quick-open", roots, openFiles: [tab] };
  assert.equal(results("main.ts:36", data)[0]?.detail, "west/repo · src");
  for (const mode of ["quick-open", "commands"] as const) {
    const found = results("main.ts:36", { ...data, mode, files });
    assert.deepEqual(
      found.map((item) => item.detail),
      ["west/repo · src", "east/repo · src"],
    );
    assert.deepEqual(found[1]?.operation, {
      kind: "go",
      route: { projectId, view: "file", ws: "ws-east", path, line: "36" },
    });
  }
});

test("quick open labels files from the project work root with the project files label", () => {
  const roots = [
    { key: "ws-east" as const, path: "C:\\east\\repo" },
    { key: "work" as const, path: "C:\\state\\work" },
  ];
  const file = {
    workspace: "work" as const,
    path: "notes/plan.md",
    label: "work/notes/plan.md",
    name: "plan.md",
    dir: "notes",
  };
  const found = results("plan.md", { mode: "quick-open", roots, files: [file] });
  const item = found.find(
    (entry) => entry.operation.kind === "go" && entry.operation.route.view === "file",
  );
  assert.equal(item?.detail, "Project files · notes");
  assert.deepEqual(item?.operation, {
    kind: "go",
    route: { projectId, view: "file", ws: "work", path: "notes/plan.md", line: undefined },
  });
});

test("shortcuts respect composition, handled keys, editable targets and lower dialogs", () => {
  const key = {
    key: "k",
    code: "KeyK",
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 75,
    repeat: false,
    defaultPrevented: false,
  };
  assert.equal(shortcutFor(key, true, true), "commands");
  assert.equal(
    shortcutFor({ ...key, key: "P", ctrlKey: false, metaKey: true }, false, false),
    "quickOpen",
  );
  for (const patch of [
    { isComposing: true },
    { keyCode: 229 },
    { defaultPrevented: true },
    { altKey: true },
    { repeat: true },
  ])
    assert.equal(shortcutFor({ ...key, ...patch }, false, false), undefined);
  const help = { ...key, key: "?", ctrlKey: false, shiftKey: true };
  assert.equal(shortcutFor(help, false, false), "help");
  assert.equal(shortcutFor(help, true, false), undefined);
  assert.equal(shortcutFor({ ...key, key: "f" }, false, true), undefined);
  assert.equal(keyLabel("Mod+Shift+P", true), "⌘⇧P");
  assert.equal(keyLabel("Mod+K", false), "Ctrl+K");
});
