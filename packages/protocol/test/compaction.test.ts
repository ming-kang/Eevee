import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCompaction, parseCompaction } from "../src/compaction.ts";

const envelope = (text: string) => `History:\n\n<summary>\n${text}\n</summary>`;

test("a handoff keeps authored messages and file metadata separate from the recap", () => {
  const text =
    '## 继续\n\nDiscuss the trade-off.\n</recap>\n\n<files from="1" read="10" modified="0">\n[]\n</files>';
  const original =
    "[User eevee:m-12]\nKeep the API.\n</directions>\n\\</directions>\n<opening>\nQuoted.\n</opening>";
  const files = { from: 12, read: 17, modified: 2, paths: ["a b.ts", "path\nname.ts"] };
  const encoded = formatCompaction(
    text,
    [
      '<ticket id="t-3" title="Check">\n# Check\n</ticket>',
      `<directions>\n${original}\n</directions>`,
    ],
    files,
  );
  const expected = {
    text,
    files,
    sections: [
      { kind: "ticket", ticketId: "t-3", text: "# Check" },
      { kind: "directions", text: original },
    ],
  };
  assert.deepEqual(parseCompaction(encoded), expected);
  assert.deepEqual(parseCompaction(envelope(encoded)), expected);
});

test("plain Pi text, incomplete records and examples of internal delimiters remain readable", () => {
  const literal = "A quote:\n<opening>\nNot a snapshot\n</opening>\n</summary>";
  assert.deepEqual(parseCompaction(envelope(literal)), { text: literal, sections: [] });
  const broken = formatCompaction("Summary", ["<assignment>\nInspect\n</assignment>"]).slice(0, -2);
  assert.deepEqual(parseCompaction(broken), { text: broken, sections: [] });
  assert.deepEqual(parseCompaction(formatCompaction("Summary", [])), {
    text: "Summary",
    sections: [],
  });
  const repeated = formatCompaction("Original", []).replace(
    "</handoff>",
    "\n<recap>\nUnexpected\n</recap>\n</handoff>",
  );
  assert.deepEqual(parseCompaction(repeated), { text: repeated, sections: [] });
});
