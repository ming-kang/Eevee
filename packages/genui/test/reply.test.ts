import assert from "node:assert/strict";
import { test } from "node:test";
import { CATALOG, check, readableMarkdown, replyParts, replyProblems } from "../src/index.ts";

const fence = (code: string) => `\`\`\`genui\n${code}\n\`\`\``;
const good = fence("<Card><Text>Fine</Text></Card>");

test("problems name the block, the line and what the user saw instead", () => {
  const reply = `Here:\n\n${good}\n\n${fence("<Card>\n  <Text>One</Text>\n  <Gauge />\n</Card>")}\n\n${fence("<Card>\n  <Text>One</Card>")}`;
  assert.deepEqual(
    replyProblems(reply).map(({ block, line, shown }) => ({ block, line, shown })),
    [
      { block: 2, line: 3, shown: "partly" },
      { block: 3, line: 2, shown: "source" },
    ],
  );
  assert.deepEqual(replyProblems(`Nothing here, only \`genui\`.\n\n${good}`), []);
});

test("a style that falls back to its default leaves nothing to report", () => {
  const code = `<Card>\n  <Badge tone="accent">main</Badge>\n  <Timeline items={[{ label: "a", start: 1, tone: "red" }]} />\n</Card>`;
  const { shown, diagnostics } = check(code, { catalog: CATALOG });
  assert.deepEqual([shown, diagnostics.map(({ phase }) => phase)], ["whole", ["style", "style"]]);
  assert.deepEqual(replyProblems(fence(code)), []);
  const messages = replyProblems(fence(code.replace("</Card>", "  <Gauge />\n</Card>")));
  assert.deepEqual(messages.length, 1);
  assert.match(messages[0]?.message ?? "", /^<Gauge> does not exist/);
});

test("a block with nothing to show is reported even if only its style is wrong", () => {
  assert.deepEqual(replyProblems(fence('<Badge tone="zzz">{null}</Badge>')), [
    { block: 1, shown: "source", message: "The block renders nothing." },
  ]);
  assert.deepEqual(replyProblems(fence('<Badge tone="zzz">A</Badge>')), []);
});

test("live Tickets are not mistaken for problems", () => {
  const code = `const ticket = useTicket("t-1")\n<Card>{ticket.lastReply.split("\\n").map((line) => <Text key={line}>{line}</Text>)}</Card>`;
  assert.deepEqual(replyProblems(fence(code)), []);
});

test("an unfinished block is reported by why the reply ended", () => {
  const open = `${fence("<Gauge />")}\n\n\`\`\`genui\n<Card>\n  <Text>Ha`;
  const messages = (end?: "stopped" | "cut-off") =>
    replyProblems(open, end).map(({ block, message }) => `${block}: ${message}`);
  assert.equal(messages("stopped").length, 1);
  assert.match(messages("stopped")[0] ?? "", /^1: <Gauge> does not exist/);
  assert.match(messages("cut-off")[1] ?? "", /^2: The block was cut off/);
  assert.match(messages()[1] ?? "", /^2: The closing fence is missing/);
});

test("a reply reads as Markdown with every block written out", () => {
  const reply = `Conclusion.\n${good}\nAfter.\n\n${fence('<Stat label="Total" value={3} />')}`;
  assert.equal(readableMarkdown(reply), "Conclusion.\n\nFine\n\nAfter.\n\nTotal: 3");
  assert.equal(readableMarkdown("Plain **text**.\n"), "Plain **text**.\n");
  assert.deepEqual(
    replyParts(reply).map(({ kind }) => kind),
    ["markdown", "block", "markdown", "block"],
  );
  const button = fence("<Button onClick={() => eevee.copy('a')}>Copy</Button>");
  assert.equal(readableMarkdown(`Before.\n\n${button}\n\nAfter.`), "Before.\n\nAfter.");
});

test("a block that can't be shown keeps its source", () => {
  const broken = fence("<Card>");
  assert.equal(readableMarkdown(`A\n\n${broken}\n\nB`), `A\n\n${broken}\n\nB`);
  const listed = `- \`\`\`genui\n  <Card />\n  \`\`\``;
  assert.equal(readableMarkdown(listed), listed);
});

test("a problem says whether the user is missing anything", () => {
  const shown = (code: string) =>
    replyProblems(fence(`const t = useTicket("t-1")\n${code}`)).map((problem) => problem.shown);
  for (const [code, expected] of [
    ["<Text>A</Text>\n{t.owner && <Text>{t.owner}</Text>}", ["whole"]],
    ["<Text>A</Text>\n{t.owner && <Gauge />}", ["whole", "whole"]],
    ["<Text>A</Text>\n{t.todos.map((x) => <Text>{x}</Text>)}", ["partly"]],
    ["<Card>{t.todos.map((x) => <Text>{x}</Text>)}</Card>", ["source"]],
    ["<Text>{t.owner}</Text>\n<Gauge />", ["source", "source"]],
    ["<Text>A {t.owner}</Text>\n<Gauge />", ["partly", "partly"]],
    ["{t.owner && <Text>{t.owner}</Text>}", ["whole"]],
    ["{t.waitingForUser && t.owner && <Text>{t.owner}</Text>}", ["whole"]],
    ["{t.waitingForUser ? t.owner : null}", ["whole"]],
    ["{t.waitingForUser && <Text>A</Text>}\n{t.owner}", ["whole"]],
    ["{t.title}\n{t.owner}", ["whole"]],
    ['<Card title="A">{t.owner}</Card>', ["whole"]],
  ] as const)
    assert.deepEqual(shown(code), expected, code);
});
