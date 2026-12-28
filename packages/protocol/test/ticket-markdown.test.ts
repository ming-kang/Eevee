import assert from "node:assert/strict";
import { test } from "node:test";
import {
  searchTicketRows,
  summarizeTicket,
  TicketId,
  ticketPreview,
  ticketSearchText,
  ticketTitle,
  ticketTodoProgress,
  WorkerId,
} from "../src/index.ts";
import { parseTicketMarkdownWithSource } from "../src/ticket-markdown.ts";

test("ticketTitle prefers real headings and skips code, quotes and pure links", () => {
  assert.equal(ticketTitle("```md\n# Example heading\n```\n\n# Real heading\n"), "Real heading");
  assert.equal(
    ticketTitle("~~~\n# Example\n~~~\n> # Quoted heading\n\nPlain opening."),
    "Plain opening.",
  );
  assert.equal(
    ticketTitle(
      "[Spec](https://example.com/spec)\nhttps://example.com/raw\n\nActual **opening** with `code`.",
    ),
    "Actual opening with code.",
  );
  assert.equal(ticketTitle("<!--\n# Commented heading\n-->\n# Visible title"), "Visible title");
  assert.equal(
    ticketTitle("# **Bold** [label](https://example.com) heading"),
    "Bold label heading",
  );
});

test("ticketPreview takes the first valid body paragraph, skipping examples, quotes and pure links", () => {
  const source = [
    "# Board polish",
    "",
    "```ts",
    "const example = 'not the summary';",
    "```",
    "",
    "> A quoted suggestion is not the decision.",
    "",
    "[Design doc](https://example.com/design) · [Mock](https://example.com/mock)",
    "https://example.com/standalone",
    "",
    "<!-- internal note -->",
    "",
    "## Current state",
    "Router owns the",
    "summary and workers keep their **own** [notes](https://example.com/notes).",
    "",
    "A second paragraph that should not be used.",
  ].join("\n");
  assert.equal(ticketPreview(source), "Router owns the summary and workers keep their own notes.");
  assert.equal(ticketPreview("# Only title\n\n## Subtitle\n\n- [ ] item\n- [x] done\n"), undefined);
  assert.equal(ticketPreview("```\nunclosed fence\nReal text inside code"), undefined);
  assert.equal(ticketPreview("<!-- only comment -->"), undefined);
});

test("ticketPreview bounds work on long content and long lines", () => {
  const hugeCode = ["```", "const x = 1;\n".repeat(20000), "```", ""].join("\n");
  const longLine = `${"字".repeat(500)}${"a".repeat(200000)}`;
  const content = `${hugeCode}\n${longLine}\n`;
  const preview = ticketPreview(content);
  assert.ok(preview);
  assert.equal(Array.from(preview).length, 200);
  assert.equal(/[\uD800-\uDBFF]$/.test(preview), false);
});

test("paragraph after a closed list is a real lead paragraph", () => {
  const content = "# T\n\n- [ ] A\n\nThis is a real lead.";
  assert.equal(ticketPreview(content), "This is a real lead.");
  assert.equal(ticketTitle(content), "T");
  assert.deepEqual(ticketTodoProgress(content), { total: 1, completed: 0 });
  assert.equal(
    ticketPreview("- [ ] item\n\n[link](https://example.com)\n\nLead after links."),
    "Lead after links.",
  );
});

test("emoji boundaries and giant lines never split surrogates or scan unbounded text", () => {
  const emojiPara = `${"ab".repeat(99)}a😀🎉tail`;
  const preview = ticketPreview(`# T\n\n${emojiPara}`);
  assert.equal(Array.from(preview ?? "").length, 200);
  assert.ok(preview?.endsWith("😀"));
  assert.equal(/[\uD800-\uDBFF]$/.test(preview ?? ""), false);

  const hugeHeading = `# ${"😀标题 ".repeat(40000)}`;
  const hugePara = `Start ${"😀内容 ".repeat(50000)}`;
  const combined = `${hugeHeading}\n\n${hugePara}`;
  assert.equal(Array.from(ticketTitle(combined)).length, 200);
  assert.equal(Array.from(ticketPreview(combined) ?? "").length, 200);
  assert.equal(/[\uD800-\uDBFF]$/.test(ticketTitle(combined)), false);
  assert.equal(/[\uD800-\uDBFF]$/.test(ticketPreview(combined) ?? ""), false);
  assert.deepEqual(ticketTodoProgress(hugePara), { total: 0, completed: 0 });
});

test("ticketTodoProgress counts only real Markdown task list items", () => {
  const source = [
    "- [ ] root open",
    "  - [x] nested done",
    "    - [X] deep done",
    "- parent without marker",
    "      - [ ] indented code block inside list, not a task",
    "      - [x] also code under list parent",
    "1. [ ] ordered dot",
    "2) [x] ordered paren",
    "> - [x] quoted task",
    "",
    "```markdown",
    "- [x] example task in fence",
    "```",
    "",
    "    - [ ] root indented code",
    "- item with nested fence",
    "    ```",
    "    - [x] fenced task inside list item",
    "    ```",
    "- [x]at-least-one-space",
    "- [ ]",
    "- [] empty brackets",
    "Paragraph mentioning - [ ] inline",
  ].join("\n");
  assert.deepEqual(ticketTodoProgress(source), { total: 6, completed: 3 });
});

test("summarizeTicket keeps revision, contentUpdatedAt and lastWorker separate from summary", () => {
  const full = {
    id: TicketId.from(9),
    content:
      "# Decision\n\nUse SQLite. Do not broadcast edits.\n\n```\n- [x] fake\n```\n\n- [ ] real\n",
    revision: 12,
    contentUpdatedAt: 120,
    workers: [
      {
        id: WorkerId.from(3),
        title: "Worker",
        cwd: ".",
        activity: "running" as const,
        reply: { entryId: 5, summary: "Contradictory worker reply" },
        failure: { reason: "exit 1", detail: "crash" },
        startedAt: 10,
      },
    ],
    activeTasks: 1,
    failedTasks: 0,
    createdAt: 10,
    updatedAt: 999,
  };
  const summary = summarizeTicket(full);
  assert.equal(summary.title, "Decision");
  assert.equal(summary.preview, "Use SQLite. Do not broadcast edits.");
  assert.equal(summary.revision, 12);
  assert.equal(summary.contentUpdatedAt, 120);
  assert.equal(summary.updatedAt, 999);
  assert.deepEqual(summary.todoProgress, { total: 1, completed: 0 });
  assert.equal(summary.lastWorker?.text, "Contradictory worker reply");
});

test("source cache keys by source object only and verifies content identity", () => {
  const source = { content: "# Title A\n\nLead A." };
  const first = parseTicketMarkdownWithSource(source.content, source);
  const second = parseTicketMarkdownWithSource(source.content, source);
  assert.equal(second, first);

  const otherSource = { content: source.content };
  assert.notEqual(parseTicketMarkdownWithSource(otherSource.content, otherSource), first);

  const mismatch = parseTicketMarkdownWithSource("# Title B\n\nLead B.", source);
  assert.equal(mismatch.preview, "Lead B.");
  assert.equal(parseTicketMarkdownWithSource(source.content, source), first);

  const base = {
    id: TicketId.from(30),
    revision: 2,
    contentUpdatedAt: 20,
    workers: [],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 20,
  };
  const summarized = summarizeTicket(
    { ...base, content: "# Ticket\n\nFrom ticket." },
    { source: { content: "# Stale\n\nFrom source." } },
  );
  assert.equal(summarized.title, "Ticket");
  assert.equal(summarized.preview, "From ticket.");
  assert.equal(
    summarizeTicket({ ...base, content: source.content }, { source }).preview,
    "Lead A.",
  );
});

test("ticket search snippets stay bounded and focused on long content", () => {
  const filler = "irrelevant text ".repeat(20000);
  const content = `# Design\n\n${filler}\n\nConclusion: switch the storage engine to SQLite for tickets.\n\n${filler}`;
  const [hit] = searchTicketRows(
    [{ id: TicketId.from(4), content, updatedAt: 10 }],
    "switch storage engine",
    (ticket) => ticketSearchText(ticket, [], []),
  );
  assert.ok(hit?.match);
  assert.equal(hit.match.where, "content");
  assert.ok(hit.match.text.includes("SQLite"));
  assert.ok(hit.match.text.startsWith("…"));
  assert.ok(Array.from(hit.match.text).length <= 145);
});
