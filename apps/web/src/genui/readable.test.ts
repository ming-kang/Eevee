import assert from "node:assert/strict";
import test from "node:test";
import { replyParts } from "@eevee/genui";
import { conversationMarkdown } from "../conversation-export.ts";
import { translate } from "../i18n-core.ts";
import type { TranscriptItem } from "../transcript.ts";
import { buildQuotedTargets, findMatches } from "../transcript-targets.ts";
import { turnPreviews } from "../turn-rail-core.ts";
import { plainReply, replyReader, replyText } from "./readable.ts";

const t = (key: Parameters<typeof translate>[1]) => translate("en", key);
const read = replyReader({ replyParts }, "en", t);
const block = [
  "```genui",
  '<Card title="Budget"><Text>Budget for the budget year</Text><Stat label="Total" value={42} /></Card>',
  "```",
].join("\n");
const reply = `Budget first.\n\n${block}\n\nThat was the budget.`;
const items = (text: string) =>
  [
    { kind: "user", key: "e1", text: "What is left?" },
    { kind: "assistant", key: "e2", text },
  ] as unknown as TranscriptItem[];
const count = (text: string, query: string, reader = read) =>
  findMatches(items(text), query, "en", reader).length;

test("a block is found once by the text it shows, between the words around it", () => {
  assert.deepEqual(
    findMatches(items(reply), "budget", "en", read).map(({ occurrence }) => occurrence),
    [0, 1, 2],
  );
  assert.equal(count(reply, "42"), 1);
});

test("nobody can find the source of a block that is shown", () => {
  assert.equal(count(reply, "<Stat"), 0);
  assert.equal(count(reply, "<Stat", plainReply), 1);
});

test("a block that can't be shown is found by its source, as on screen", () => {
  assert.equal(count("```genui\n<Card title={>\n```", "<Card"), 1);
});

test("copied and exported replies carry no source of a block", () => {
  const copied = replyText(read, { text: reply });
  assert.match(copied, /^Budget first\.\n\n[\s\S]*42[\s\S]*\n\nThat was the budget\.$/);
  for (const text of [copied, conversationMarkdown(items(reply), t, read)])
    assert.doesNotMatch(text, /genui|<Card/);
});

test("a reply that is only a block still has a preview", () => {
  assert.match(turnPreviews(items(block), read)[0]?.answer ?? "", /Budget.*42/s);
});

test("until the language is loaded a block reads as a placeholder; without it as code", () => {
  const waiting = replyReader(undefined, "en", t);
  assert.equal(
    replyText(waiting, { text: reply }),
    "Budget first.\n\n[Interactive block]\n\nThat was the budget.",
  );
  assert.equal(replyText(replyReader("failed", "en", t), { text: reply }), reply);
});

test("a quote taken from a block leads back to its reply", () => {
  const quoting = { kind: "user", key: "e3", text: replyText(read, { text: block }) };
  const rows = [...items(block), quoting] as unknown as TranscriptItem[];
  const quoted = (text: string) => (text.includes("42") ? text : undefined);
  assert.deepEqual(buildQuotedTargets(rows, quoted, read).get("e3"), { key: "e2" });
});

test("a stopped reply reads, exports and is found by what stays on screen", () => {
  const text =
    'Try it:\n\n```genui\nconst [n, setN] = useState(5)\n<Slider label="Retries" value={n} onChange={setN} />\n<Text>{2 ** n - 1} seconds</Text>\nconst data = [';
  const rows = (end?: "stopped" | "cut-off") =>
    [
      { kind: "user", key: "e1", text: "Why?" },
      { kind: "assistant", key: "e2", text, end },
    ] as unknown as TranscriptItem[];
  const found = (query: string, end?: "stopped" | "cut-off", reader = read) =>
    findMatches(rows(end), query, "en", reader).length;
  for (let round = 0; round < 2; round += 1) {
    assert.deepEqual([found("31 seconds", "stopped"), found("<Slider", "stopped")], [1, 0]);
    for (const end of ["cut-off", undefined] as const)
      assert.deepEqual([found("31 seconds", end), found("<Slider", end)], [0, 1], end);
  }
  assert.equal(found("<Slider", "stopped", plainReply), 1);
  assert.match(conversationMarkdown(rows("stopped"), t, read), /Retries: 5\n\n31 seconds/);
  assert.match(turnPreviews(rows("stopped"), read)[0]?.answer ?? "", /31 seconds/);
  const waiting = replyReader(undefined, "en", t);
  assert.equal(replyText(waiting, { text, end: "stopped" }), "Try it:\n\n[Interactive block]");
  assert.equal(replyText(waiting, { text }), text);
});
