import assert from "node:assert/strict";
import { test } from "node:test";
import type { SkillEntry, TicketView, WorkspaceFile } from "@eevee/protocol";
import {
  chipForItem,
  compactMiddlePath,
  fileIconTone,
  filterWorkspaceFiles,
  highlightMatchSegments,
  mentionItems,
  SUGGESTION_TRIGGERS,
  searchesFiles,
  skillItems,
  suggestionTarget,
} from "../src/lib/composer-suggestions.ts";
import {
  fileChip,
  isInsideCode,
  isMessageEmpty,
  type MessageValue,
  messageText,
  normalizeMessageValue,
  skillChip,
  ticketChip,
} from "../src/lib/composer-value.ts";

const file = (path: string): WorkspaceFile => {
  const slash = path.lastIndexOf("/");
  return {
    workspace: 0,
    path,
    name: path.slice(slash + 1),
    dir: slash === -1 ? "" : path.slice(0, slash),
    label: path,
    mimeType: "text/plain",
    size: 10,
  };
};

const skill = (name: string, description = ""): SkillEntry => ({
  name,
  description,
  path: `/skills/${name}/SKILL.md`,
  baseDir: `/skills/${name}`,
  source: "global",
  disableModelInvocation: false,
  defaultMode: "model",
  effectiveMode: "model",
});

const ticketView: TicketView = {
  ticket: {
    id: "ticket-111111",
    title: "Fix login",
    body: "",
    todos: [],
    status: "open",
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  },
  displayStatus: "active",
  activity: "running",
  activeTaskCount: 0,
  tasks: [],
  pendingInboxCount: 0,
};

test("messageText writes chips in the form the engine resolves", () => {
  const value: MessageValue = [
    "Compare ",
    fileChip(file("src/app.ts")),
    " with ",
    fileChip(file("docs/my notes.md")),
    " for ",
    ticketChip(ticketView.ticket),
    " using ",
    skillChip(skill("review")),
  ];
  assert.equal(
    messageText(value),
    'Compare @src/app.ts with @"docs/my notes.md" for @ticket-111111 using /skill:review',
  );
});

test("messageText keeps chips apart from adjacent text, including text without spaces", () => {
  const app = fileChip(file("src/app.ts"));
  assert.equal(messageText(["请看", app, "，谢谢"]), "请看 @src/app.ts ，谢谢");
  assert.equal(messageText([app, skillChip(skill("review"))]), "@src/app.ts /skill:review");
  assert.equal(messageText(["see\n", app, "\nnext"]), "see\n@src/app.ts\nnext");
  assert.equal(messageText([app]), "@src/app.ts");
});

test("isMessageEmpty treats chips as content and whitespace as empty", () => {
  assert.equal(isMessageEmpty([]), true);
  assert.equal(isMessageEmpty(["  \n "]), true);
  assert.equal(isMessageEmpty([skillChip(skill("review"))]), false);
});

test("normalizeMessageValue merges adjacent text and drops empty text", () => {
  const chip = skillChip(skill("review"));
  assert.deepEqual(normalizeMessageValue(["a", "", "b", chip, "", "c", "d"]), ["ab", chip, "cd"]);
});

test("isInsideCode counts a chip as one character and detects code spans and fences", () => {
  const chip = fileChip(file("src/app.ts"));
  assert.equal(isInsideCode(["run `@x"], { start: 5, end: 7 }), false);
  assert.equal(isInsideCode(["run `@x`"], { start: 5, end: 7 }), true);
  assert.equal(isInsideCode([chip, " `@x`"], { start: 3, end: 5 }), true);
  assert.equal(isInsideCode([chip, " @x"], { start: 2, end: 4 }), false);
  assert.equal(isInsideCode(["```\n@x\n```"], { start: 4, end: 6 }), true);
});

test("suggestionTarget maps triggers to mention scopes and skill lookups", () => {
  const characters = SUGGESTION_TRIGGERS.map((trigger) => trigger.character);
  assert.ok(characters.includes("@files:"));
  assert.ok(characters.includes("@tickets:"));
  assert.ok(characters.includes("/skill:"));

  const range = { start: 0, end: 1 };
  assert.deepEqual(suggestionTarget({ character: "@", query: "src", range }), {
    kind: "mention",
    scope: "all",
    query: "src",
  });
  assert.deepEqual(suggestionTarget({ character: "@tickets:", query: "fix", range }), {
    kind: "mention",
    scope: "tickets",
    query: "fix",
  });
  assert.deepEqual(suggestionTarget({ character: "/skill:", query: "rev", range }), {
    kind: "skill",
    explicit: true,
    query: "rev",
  });
  assert.deepEqual(suggestionTarget({ character: "/", query: "", range }), {
    kind: "skill",
    explicit: false,
    query: "",
  });
});

test("searchesFiles only searches the workspace for unscoped and file mentions", () => {
  assert.equal(searchesFiles({ kind: "mention", scope: "all", query: "" }), true);
  assert.equal(searchesFiles({ kind: "mention", scope: "files", query: "" }), true);
  assert.equal(searchesFiles({ kind: "mention", scope: "tickets", query: "" }), false);
  assert.equal(searchesFiles({ kind: "skill", explicit: true, query: "" }), false);
});

test("suggestion items list files before tickets and become matching chips", () => {
  const items = mentionItems([file("src/app.ts")], [ticketView], "", "all");
  assert.deepEqual(
    items.map((item) => item.key),
    ["file:0:src/app.ts", "ticket:ticket-111111"],
  );
  assert.deepEqual(
    items.map((item) => messageText([chipForItem(item)])),
    ["@src/app.ts", "@ticket-111111"],
  );

  const skills = skillItems([skill("review"), skill("deploy", "ship a review build")], "rev");
  assert.deepEqual(
    skills.map((item) => messageText([chipForItem(item)])),
    ["/skill:review", "/skill:deploy"],
  );
});

test("chips get distinct ids", () => {
  const first = fileChip(file("src/app.ts"));
  const second = fileChip(file("src/app.ts"));
  assert.notEqual(first.id, second.id);
});

test("filterWorkspaceFiles ranks prefix, substring, path, multi-token, and subsequence matches", () => {
  const files = [
    file("packages/engine/src/workspace-files.ts"),
    file("apps/web/src/components/composer/ComposerSuggestions.tsx"),
    file("src/my-router-helper.ts"),
    file("src/router.ts"),
  ];

  assert.deepEqual(
    filterWorkspaceFiles(files, "router").map((f) => f.path),
    ["src/router.ts", "src/my-router-helper.ts"],
  );
  assert.deepEqual(
    filterWorkspaceFiles(files, "wsf").map((f) => f.path),
    ["packages/engine/src/workspace-files.ts"],
  );
  assert.deepEqual(
    filterWorkspaceFiles(files, "web comp").map((f) => f.path),
    ["apps/web/src/components/composer/ComposerSuggestions.tsx"],
  );
});

test("compactMiddlePath preserves first and trailing segments on long directories", () => {
  assert.equal(compactMiddlePath("kimi_quota", 34), "kimi_quota");
  assert.equal(
    compactMiddlePath("apps/web/src/components/workbench/settings", 32),
    "apps/…/workbench/settings",
  );
  assert.equal(compactMiddlePath("a/b/c/very-long-leaf-directory-name", 24).startsWith("…"), true);
});

test("highlightMatchSegments highlights contiguous substrings, multi-token, and subsequence matches", () => {
  assert.deepEqual(highlightMatchSegments("ComposerSuggestions.tsx", "suggest"), [
    { start: 0, text: "Composer", match: false },
    { start: 8, text: "Suggest", match: true },
    { start: 15, text: "ions.tsx", match: false },
  ]);
  assert.deepEqual(highlightMatchSegments("workspace-files.ts", "wsf"), [
    { start: 0, text: "w", match: true },
    { start: 1, text: "ork", match: false },
    { start: 4, text: "s", match: true },
    { start: 5, text: "pace-", match: false },
    { start: 10, text: "f", match: true },
    { start: 11, text: "iles.ts", match: false },
  ]);
  assert.deepEqual(highlightMatchSegments("README.md", ""), [
    { start: 0, text: "README.md", match: false },
  ]);
});

test("fileIconTone maps common extensions to semantic icon tones", () => {
  assert.equal(fileIconTone("cli.py"), "code");
  assert.equal(fileIconTone("rates.yaml"), "config");
  assert.equal(fileIconTone("composer.css"), "style");
  assert.equal(fileIconTone("README.md"), "doc");
  assert.equal(fileIconTone("shot.png"), "media");
  assert.equal(fileIconTone("LICENSE"), "default");
});
