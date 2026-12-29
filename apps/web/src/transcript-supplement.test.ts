import assert from "node:assert/strict";
import { test } from "node:test";
import { plainReply } from "./genui/readable.ts";
import type { TranscriptItem } from "./transcript.ts";
import { supplementMatches } from "./transcript-targets.ts";

const rows: TranscriptItem[] = [
  { kind: "user", key: "u", text: "ordinary history" },
  { kind: "notice", key: "n", text: "not visible" },
  {
    kind: "worked",
    key: "worked:a",
    steps: [
      { key: "note", thinking: "one **public** note" },
      {
        key: "a",
        name: "bash",
        args: { command: "sensitive" },
        output: "sensitive",
        status: "done",
      },
    ],
    live: true,
    liveThinking: "another public note",
    autoOpen: false,
  },
  {
    kind: "assistant",
    key: "reply",
    thinking: "public [link](https://unlisted)",
    text: "ordinary history",
  },
  { kind: "assistant", key: "streaming", streaming: true, text: "public stream" },
];

test("a local fallback locates visible thinking and streaming text, not indexed messages, tools or hidden fields", () => {
  assert.deepEqual(
    supplementMatches(rows, "PUBLIC", plainReply, []).map(({ key, groupKey }) => [key, groupKey]),
    [
      ["note", "worked:a"],
      ["thought:streaming", "worked:a"],
      ["reply-thought:reply", undefined],
      ["streaming", undefined],
    ],
  );
  for (const query of ["sensitive", "ordinary history", "unlisted", "not visible", " "])
    assert.deepEqual(supplementMatches(rows, query, plainReply, []), []);
});

test("a mounted GenUI block contributes its current value once, never the source or an earlier value", () => {
  const block = {} as HTMLElement;
  const current = [{ key: "reply", block, text: "Budget: 25 / 25" }];
  const read = () => [{ kind: "block" as const, text: "Budget: 24" }];
  const results = supplementMatches(rows, "25", read, current);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.key, "reply");
  assert.equal(results[0]?.block, block);
  assert.deepEqual(supplementMatches(rows, "24", read, current), []);
});
