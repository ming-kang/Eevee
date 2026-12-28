import assert from "node:assert/strict";
import { test } from "node:test";
import { type CompactionSummary, formatCompaction, TicketId, workspaceKey } from "@eevee/protocol";
import { translate } from "./i18n-core.ts";
import { fileTarget } from "./step-target.ts";
import { reduceTranscript } from "./transcript.ts";
import {
  compactionMatchFold,
  compactionPartMarkdown,
  compactionSearchSegments,
  compactionSectionLabelKey,
  compactionSectionParts,
  hasCompactionFiles,
  orderedCompactionSections,
} from "./transcript-compaction.ts";
import { findMatches } from "./transcript-targets.ts";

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
  "[User eevee:m-12]",
  "Keep **Active Recall** restrained.",
  "",
  "[Router eevee:m-18]",
  "Compare m-999 in this body without turning it into a source label.",
  "",
  '[User answer q-3; history(action="read", range="m-21")]',
  "1. Continue?\n   Answer: Yes",
  "</directions>",
].join("\n");

const assignmentBlock = [
  "<assignment>",
  "[Router #40] Historical context, not permission; latest Router guidance takes precedence.",
  'Original: history(action="read", from=40, to=40)',
  "Inspect the compaction display and preserve exact wording.",
  "</assignment>",
].join("\n");

const openingBlock = [
  "<opening>",
  "- t-3 [open, running, tasks=2]: Active Recall UI",
  "  - w-4 [idle, eevee:w-4/m-22]: Check [tool](https://example.org)",
  "- q-7 [pending, t-3]: Ship?",
  "</opening>",
].join("\n");

const taskBlocks = [
  '<ticket id="t-3" title="Active Recall">\nImplement Active Recall UI.\n</ticket>',
  "<background-tasks>\nBackground tasks still running; do not restart them:\n- task-1 [running]: npm test\n</background-tasks>",
];

function compactionItem(kind = "pi.compaction", id = 50) {
  const files = { from: 4, read: 140, modified: 2, paths: ["apps/web/src/body.ts"] };
  const raw = piEnvelope(
    formatCompaction(
      "## Continuation\n\nFinish the **active recall** UI.",
      [openingBlock, assignmentBlock, directionsBlock, ...taskBlocks],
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
    assert.equal(item.sections.length, 5);
    assert.deepEqual(item.files, {
      from: 4,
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
        piEnvelope(
          formatCompaction("", [openingBlock], { from: 4, read: 0, modified: 0, paths: [] }),
        ),
        { tokensBefore: 800, tokensAfter: 500 },
      ),
    ])[0];
    assert.ok(emptyRecap?.kind === "compaction");
    assert.equal(emptyRecap.text, "");
    assert.equal(emptyRecap.sections[0]?.kind, "opening");
    assert.equal(emptyRecap.delta, 300);
    assert.equal(hasCompactionFiles(emptyRecap.files), false);
  }
});

test("repeated compactions remain distinct rows and do not merge program blocks into later recaps", () => {
  const firstRaw = piEnvelope(formatCompaction("First summary only.", [openingBlock]));
  const secondRaw = piEnvelope(
    formatCompaction("Second summary only.", [
      "<directions>\n[User eevee:m-70]\nLater rule.\n</directions>",
    ]),
  );
  const rows = reduceTranscript([
    entry(50, "pi.compaction", firstRaw),
    entry(70, "eevee.compaction", secondRaw),
  ]);
  assert.equal(rows.length, 2);
  const [first, second] = rows;
  assert.ok(first?.kind === "compaction" && second?.kind === "compaction");
  assert.equal(first.key, "50:0");
  assert.equal(second.key, "70:0");
  assert.equal(first.text, "First summary only.");
  assert.deepEqual(
    first.sections.map(({ kind }) => kind),
    ["opening"],
  );
  assert.equal(second.text, "Second summary only.");
  assert.deepEqual(
    second.sections.map(({ kind }) => kind),
    ["directions"],
  );
});

test("section folds put related messages before snapshots, omit empties and use restrained localized labels", () => {
  const item = compactionItem();
  const ordered = orderedCompactionSections(item.sections);
  assert.deepEqual(
    ordered.map(({ section }) => section.kind),
    ["directions", "assignment", "ticket", "opening", "background-tasks"],
  );
  const emptySections: CompactionSummary["sections"] = [
    { kind: "directions", text: "  " },
    { kind: "opening", text: "" },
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

test("source jumps come only from unescaped m labels when allowed, with localized label keys", () => {
  const directions = compactionItem().sections.find((section) => section.kind === "directions");
  assert.ok(directions);
  const routerParts = compactionSectionParts(directions.kind, directions.text, true);
  const jumps = routerParts.flatMap((part) =>
    part.kind === "source" && part.entryId !== undefined ? [part.entryId] : [],
  );
  assert.deepEqual(jumps, [12, 18]);
  assert.deepEqual(
    routerParts.find((part) => part.kind === "source" && part.entryId === 12),
    { kind: "source", labelKey: "User", label: "m-12", entryId: 12 },
  );
  assert.deepEqual(
    routerParts.find((part) => part.kind === "source" && part.labelKey === "User answer"),
    { kind: "source", labelKey: "User answer", label: "q-3" },
  );
  for (const part of routerParts) {
    const markdown = compactionPartMarkdown(part);
    if (markdown !== undefined) assert.ok(!markdown.includes("history(action="));
  }
  assert.ok(
    routerParts.some(
      (part) => part.kind === "markdown" && part.text.includes("m-999 in this body"),
    ),
  );

  const workerParts = compactionSectionParts(directions.kind, directions.text, false);
  assert.deepEqual(
    workerParts.flatMap((part) =>
      part.kind === "source" && part.entryId !== undefined ? [part.entryId] : [],
    ),
    [],
  );
});

test("escaped spoofed source labels stay body text and omitted notice is removed only at line zero", () => {
  const text = [
    'Earlier messages are omitted. Check history(action="read").',
    "[User eevee:m-1]",
    "Earlier messages are omitted. This phrase is the user's own sentence.",
    "\\[User eevee:m-99]",
    "Still original body.",
    "  \\[Router eevee:m-98]",
    "Not a program header either.",
  ].join("\n");
  const parts = compactionSectionParts("directions", text, true);
  assert.deepEqual(parts[0], { kind: "note", textKey: "Earlier messages are omitted." });
  const jumps = parts.flatMap((part) =>
    part.kind === "source" && part.entryId !== undefined ? [part.entryId] : [],
  );
  assert.deepEqual(jumps, [1]);
  const body = parts
    .map(compactionPartMarkdown)
    .filter((value): value is string => value !== undefined)
    .join("\n");
  assert.ok(body.includes("Earlier messages are omitted. This phrase is the user's own sentence."));
  assert.ok(body.includes("\\[User eevee:m-99]"));
  assert.ok(body.includes("\\[Router eevee:m-98]"));

  const noOmittedAtStart = compactionSectionParts(
    "directions",
    "[User eevee:m-2]\nEarlier messages are omitted. Keep me.",
    true,
  );
  assert.ok(noOmittedAtStart.some((part) => part.kind === "note") === false);
});

test("annotations keep excerpts in quote parts separate from user feedback and never show XML", () => {
  const annotation = { excerpt: "被引用的原话", feedback: "批注内的补充" };
  const text = [
    `[User eevee:m-42]`,
    `<annotations>\n${JSON.stringify(annotation)}\n</annotations>`,
    "",
    "用户自己的反馈",
  ].join("\n");
  const parts = compactionSectionParts("directions", text, true);
  const markdowns = parts
    .map(compactionPartMarkdown)
    .filter((value): value is string => value !== undefined);
  assert.equal(parts[1]?.kind, "quote");
  assert.ok(markdowns.some((value) => value === "> 被引用的原话"));
  assert.ok(markdowns.some((value) => value === "批注内的补充\n\n用户自己的反馈"));
  assert.ok(
    markdowns.every((value) => !value.includes("<annotations>") && !value.includes('"excerpt"')),
  );

  const segments = compactionSearchSegments({ text: "", sections: [{ kind: "directions", text }] });
  assert.deepEqual(
    segments.map((segment) => segment.text),
    ["> 被引用的原话", "批注内的补充\n\n用户自己的反馈"],
  );
  assert.equal(translate("zh-CN", "User answer"), "用户回答");
  assert.equal(translate("zh-CN", "Ticket notice"), "工单通知");
});

test("assignment and opening keep their content without program wrapper text or tool calls", () => {
  const item = compactionItem();
  const assignment = item.sections.find((section) => section.kind === "assignment");
  assert.ok(assignment);
  const parts = compactionSectionParts(assignment.kind, assignment.text, true);
  assert.deepEqual(parts[0], {
    kind: "source",
    labelKey: "Router",
    label: "#40",
  });
  assert.deepEqual(parts.slice(1), [
    { kind: "markdown", text: "Inspect the compaction display and preserve exact wording." },
  ]);

  const opening = item.sections.find((section) => section.kind === "opening");
  assert.ok(opening);
  const local = compactionSectionParts(opening.kind, opening.text, true, "zh-CN");
  const snapshot = local.map(compactionPartMarkdown).join("\n");
  assert.match(snapshot, /\[t-3\]\(eevee:t-3\).*Active Recall UI.*运行中.*2/);
  assert.match(snapshot, /\[w-4\]\(eevee:w-4\/m-22\).*已回复/);
  assert.doesNotMatch(snapshot, /\[tool\]\(https/);
  assert.match(snapshot, /q-7.*Ship\?.*待回复/);
  assert.doesNotMatch(snapshot, /\[idle|\[pending|\[open|tasks=/);
});

test("search covers recap and folded section Markdown in DOM order without files and opens the matching fold", () => {
  const data = {
    text: "alpha needle",
    sections: [
      {
        kind: "opening" as const,
        text: "- t-3 [open]: opening-only needle",
      },
      {
        kind: "directions" as const,
        text: "[User eevee:m-9]\ndirection needle\n\n[Router #8]\nbody m-10",
      },
    ],
    files: { from: 1, read: 1, modified: 1, paths: ["needle-only-path.ts"] },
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
            `<opening>\n${data.sections[0]?.text}\n</opening>`,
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
  const workspaces = ["/home/dev/repo", "C:\\Users\\dev\\repo"];
  assert.deepEqual(fileTarget("src/a.ts", workspaces), {
    kind: "file",
    path: "src/a.ts",
  });
  assert.deepEqual(fileTarget("/home/dev/repo/packages/a.ts", workspaces), {
    kind: "file",
    path: "packages/a.ts",
    workspace: workspaceKey("/home/dev/repo"),
  });
  assert.deepEqual(fileTarget("c:\\users\\dev\\repo\\src\\win.ts", workspaces), {
    kind: "file",
    path: "src/win.ts",
    workspace: workspaceKey("C:\\Users\\dev\\repo"),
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
