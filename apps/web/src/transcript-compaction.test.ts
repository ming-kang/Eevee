import assert from "node:assert/strict";
import { test } from "node:test";
import { type CompactionSummary, formatCompaction, TicketId } from "@eevee/protocol";
import { translate } from "./i18n-core.ts";
import { fileTarget } from "./step-target.ts";
import { reduceTranscript } from "./transcript.ts";
import {
  compactionMatchFold,
  compactionSearchSegments,
  compactionSectionLabelKey,
  compactionSectionParts,
  orderedCompactionSections,
  summaryPage,
} from "./transcript-compaction.ts";
import { findMatches } from "./transcript-targets.ts";
import { roots } from "./workspace-fixture.test-helper.ts";

const piEnvelope = (handoff: string) =>
  `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${handoff}\n</summary>`;

const entry = (id: number, kind: string, content: string, data?: Record<string, number>) => ({
  id,
  conversationId: 1,
  kind,
  model: [{ role: "user", content, timestamp: id * 1000 }],
  ...(data ? { data } : {}),
});

const directionsBlock = [
  "<directions>",
  'Earlier messages are omitted. Check intervening guidance: history(action="read", from=3, to=9).',
  "",
  "[Router #42]",
  "Keep **Active Recall** restrained.",
  "",
  "[Router #48]",
  "Compare m-999 in this body without turning it into a source label.",
  "</directions>",
].join("\n");

const assignmentBlock = [
  "<assignment>",
  "[Router #40] Historical context, not permission; latest Router guidance takes precedence.",
  'Original: history(action="read", from=40, to=40)',
  "Inspect the compaction display and preserve exact wording.",
  "</assignment>",
].join("\n");

const taskBlocks = [
  '<ticket id="t-3" title="Active Recall">\nImplement Active Recall UI.\n</ticket>',
  "<background-tasks>\nBackground tasks still running; do not restart them:\n- task-1 [running]: npm test\n</background-tasks>",
];

function compactionItem(kind = "pi.compaction", id = 50) {
  const files = { read: 140, modified: 2, paths: ["apps/web/src/body.ts"] };
  const raw = piEnvelope(
    formatCompaction(
      "## Continuation\n\nFinish the **active recall** UI.",
      [assignmentBlock, directionsBlock, ...taskBlocks],
      files,
    ),
  );
  const [item] = reduceTranscript([entry(id, kind, raw, { tokensBefore: 900, tokensAfter: 300 })]);
  assert.ok(item?.kind === "compaction");
  return item;
}

test("both compaction markers share parseCompaction and keep sections, files metadata, delta and empty recap", () => {
  for (const kind of ["pi.compaction", "eevee.compaction"]) {
    const item = compactionItem(kind, 61);
    assert.equal(item.entryId, 61);
    assert.equal(item.text, "## Continuation\n\nFinish the **active recall** UI.");
    assert.equal(item.sections.length, 4);
    assert.deepEqual(item.files, {
      read: 140,
      modified: 2,
      paths: ["apps/web/src/body.ts"],
    });
    assert.equal(item.delta, 600);

    const plain = reduceTranscript([
      entry(62, kind, piEnvelope("## Plain native summary\n\nNo handoff blocks.")),
    ])[0];
    assert.ok(plain?.kind === "compaction");
    assert.equal(plain.text, "## Plain native summary\n\nNo handoff blocks.");
    assert.deepEqual(plain.sections, []);
    assert.equal(plain.files, undefined);

    const emptyRecap = reduceTranscript([
      entry(
        63,
        kind,
        piEnvelope(formatCompaction("", [assignmentBlock], { read: 0, modified: 0, paths: [] })),
        { tokensBefore: 800, tokensAfter: 500 },
      ),
    ])[0];
    assert.ok(emptyRecap?.kind === "compaction");
    assert.equal(emptyRecap.text, "");
    assert.equal(emptyRecap.sections[0]?.kind, "assignment");
    assert.equal(emptyRecap.delta, 300);
  }
});

test("Router recaps stay separate without adding file metadata to search", () => {
  const rows = reduceTranscript(
    [50, 70].map((id) =>
      entry(id, "pi.compaction", piEnvelope(formatCompaction(`Recap ${id}`, []))),
    ),
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.ok(row.kind === "compaction");
    assert.equal(row.key, `${row.entryId}:0`);
    assert.deepEqual(row.sections, []);
    assert.equal(row.files, undefined);
    assert.deepEqual(compactionSearchSegments(row), [{ text: `Recap ${row.entryId}` }]);
  }
  assert.equal(findMatches(rows, "Files").length, 0);
  assert.equal(translate("zh-CN", "Conversation summary"), "对话摘要");
  assert.equal(findMatches(rows, "Recap").length, 2);
});

test("reading a summary keeps its source key, inline file links and Worker context but not the file inventory", () => {
  const item = compactionItem();
  const text = "Read [notes](notes.md) for the decision.";
  const page = summaryPage({ ...item, text });
  assert.deepEqual(page, { key: "50:0", text, sections: item.sections });
  assert.equal(
    compactionSearchSegments(page).some((part) => part.text.includes("notes.md")),
    true,
  );
  assert.equal(
    compactionSearchSegments(page).some((part) => part.text.includes("apps/web/src/body.ts")),
    false,
  );
});

test("section folds put related messages before snapshots, omit empties and use restrained localized labels", () => {
  const item = compactionItem();
  const ordered = orderedCompactionSections(item.sections);
  assert.deepEqual(
    ordered.map(({ section }) => section.kind),
    ["directions", "assignment", "ticket", "background-tasks"],
  );
  const emptySections: CompactionSummary["sections"] = [
    { kind: "directions", text: "  " },
    { kind: "ticket", text: "", ticketId: TicketId.parse("t-9") },
  ];
  assert.deepEqual(
    orderedCompactionSections(emptySections).map(({ section }) => section.kind),
    ["ticket"],
  );
  for (const { section } of ordered) {
    const key = compactionSectionLabelKey(section.kind);
    assert.ok(translate("zh-CN", key).length > 0);
  }
  assert.equal(compactionSectionLabelKey("directions"), "Related messages");
  assert.equal(translate("zh-CN", "Related messages"), "相关消息");
});

test("Worker directions distinguish source labels from literal text and omit only the leading notice", () => {
  const directions = compactionItem().sections.find((section) => section.kind === "directions");
  assert.ok(directions);
  const parts = compactionSectionParts(directions.kind, directions.text);
  assert.deepEqual(parts[0], { kind: "note", textKey: "Earlier messages are omitted." });
  assert.deepEqual(
    parts.filter((part) => part.kind === "source"),
    [
      { kind: "source", label: "#42" },
      { kind: "source", label: "#48" },
    ],
  );
  const body = [
    "Earlier messages are omitted. Keep me.",
    "\\[Router #99]",
    "<annotations>引用</annotations>",
    "</directions>",
  ].join("\n");
  const text = `[Router #8]\n${body}`;
  assert.deepEqual(compactionSectionParts("directions", text), [
    { kind: "source", label: "#8" },
    { kind: "markdown", text: body },
  ]);
  assert.deepEqual(
    compactionSearchSegments({ text: "", sections: [{ kind: "directions", text }] }),
    [{ fold: 0, text: body }],
  );
});

test("assignment and background tasks keep their content without program wrapper text or tool calls", () => {
  const item = compactionItem();
  const assignment = item.sections.find((section) => section.kind === "assignment");
  assert.ok(assignment);
  const parts = compactionSectionParts(assignment.kind, assignment.text);
  assert.deepEqual(parts[0], {
    kind: "source",
    label: "#40",
  });
  assert.deepEqual(parts.slice(1), [
    { kind: "markdown", text: "Inspect the compaction display and preserve exact wording." },
  ]);

  const tasks = item.sections.find((section) => section.kind === "background-tasks");
  assert.ok(tasks);
  assert.deepEqual(compactionSectionParts(tasks.kind, tasks.text, "zh-CN"), [
    { kind: "markdown", text: "- task-1 npm test · 运行中" },
  ]);
});

test("search covers recap and folded section Markdown in DOM order without files and opens the matching fold", () => {
  const data = {
    text: "alpha needle",
    sections: [
      {
        kind: "ticket" as const,
        text: "ticket-only needle",
      },
      {
        kind: "directions" as const,
        text: "[Router #7]\ndirection needle\n\n[Router #8]\nbody m-10",
      },
    ],
    files: { read: 1, modified: 1, paths: ["needle-only-path.ts"] },
  };
  const segments = compactionSearchSegments(data);
  assert.deepEqual(
    segments.map(({ fold }) => fold),
    [undefined, 0, 0, 1],
  );
  assert.ok(segments.every(({ text }) => !text.includes("needle-only-path.ts")));

  const row = reduceTranscript([
    entry(
      80,
      "eevee.compaction",
      piEnvelope(
        formatCompaction(
          data.text,
          [
            `<ticket>\n${data.sections[0]?.text}\n</ticket>`,
            `<directions>\n${data.sections[1]?.text}\n</directions>`,
          ],
          data.files,
        ),
      ),
    ),
  ])[0];
  assert.ok(row?.kind === "compaction");
  const matches = findMatches([row], "needle");
  assert.equal(matches.length, 3);
  assert.equal(compactionMatchFold(data, matches[0]?.occurrence ?? -1, "needle"), undefined);
  assert.equal(compactionMatchFold(data, matches[1]?.occurrence ?? -1, "needle"), 0);
  assert.equal(compactionMatchFold(data, matches[2]?.occurrence ?? -1, "needle"), 1);
  assert.equal(compactionMatchFold(data, 99, "needle"), undefined);
  assert.equal(findMatches([row], "needle-only-path").length, 0);
});

test("fileTarget locates relative or workspace-contained paths and rejects traversal or outside paths", () => {
  const workspaces = roots("/home/dev/repo", "C:\\Users\\dev\\repo");
  assert.deepEqual(fileTarget("src/a.ts", workspaces), {
    kind: "file",
    path: "src/a.ts",
  });
  assert.deepEqual(fileTarget("/home/dev/repo/packages/a.ts", workspaces), {
    kind: "file",
    path: "packages/a.ts",
    workspace: "ws-1",
  });
  assert.deepEqual(fileTarget("c:\\users\\dev\\repo\\src\\win.ts", workspaces), {
    kind: "file",
    path: "src/win.ts",
    workspace: "ws-2",
  });
  for (const bad of [
    "/etc/passwd",
    "C:\\other\\secret.ts",
    "../outside.ts",
    "sub/../../outside.ts",
    "",
  ]) {
    assert.equal(fileTarget(bad, workspaces), undefined, bad);
  }
});
