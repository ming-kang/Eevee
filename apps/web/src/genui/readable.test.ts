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
  const copied = replyText(read, reply);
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
    replyText(waiting, reply),
    "Budget first.\n\n[Interactive block]\n\nThat was the budget.",
  );
  assert.equal(replyText(replyReader("failed", "en", t), reply), reply);
});

test("a quote taken from a block leads back to its reply", () => {
  const quoting = { kind: "user", key: "e3", text: replyText(read, block) };
  const rows = [...items(block), quoting] as unknown as TranscriptItem[];
  const quoted = (text: string) => (text.includes("42") ? text : undefined);
  assert.deepEqual(buildQuotedTargets(rows, quoted, read).get("e3"), { key: "e2" });
});
