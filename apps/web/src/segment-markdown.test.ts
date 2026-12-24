import assert from "node:assert/strict";
import { test } from "node:test";
import { renderMarkdown } from "./render-markdown.ts";
import { segmentMarkdown } from "./segment-markdown.ts";

const split = (source: string) => segmentMarkdown(source, { genui: true });
const kinds = (source: string) => split(source).map(({ kind }) => kind);
const F = "```";
const block = (code = "<Text>hi</Text>") => `${F}genui\n${code}\n${F}`;

test("a fence becomes its own segment even when it is the whole message", () => {
  assert.deepEqual(kinds(block()), ["genui"]);
  assert.deepEqual(kinds(`before\n\n${block()}\n\nafter`), ["markdown", "genui", "markdown"]);
  assert.deepEqual(kinds(`before\n${block()}\nafter`), ["markdown", "genui", "markdown"]);
});

test("callers without permission get a code block", () => {
  assert.deepEqual(
    segmentMarkdown(block(), { genui: false }).map(({ kind }) => kind),
    ["markdown"],
  );
});

test("definitions reach prose on both sides, wherever they are written", () => {
  const def = '[site]: https://example.com/a_b "A \\"quoted\\" title"';
  for (const source of [
    `See [site].\n\n${block()}\n\nAnd [the site][SITE].\n\n${def}`,
    `${def}\n\nSee [site].\n\n${block()}\n\nAnd [the site][site].`,
    `See [site].\n\n${block()}\n\nAnd [the site][site].\n\n> ${def}`,
  ]) {
    const prose = split(source).flatMap((part) => (part.kind === "markdown" ? [part.raw] : []));
    const html = prose.map((raw) => renderMarkdown(raw)).join("");
    assert.equal(html.match(/href="https:\/\/example\.com\/a_b"/g)?.length, 2, html);
    assert.doesNotMatch(html, /\[site\]/i);
  }
});

test("the first of two definitions wins across a block", () => {
  const source = `[a]: https://one.example\n\n${block()}\n\n[a]\n\n[a]: https://two.example`;
  const after = split(source).at(-1);
  assert.ok(after?.kind === "markdown");
  assert.match(renderMarkdown(after.raw), /one\.example/);
});

test("a definition is never written into a fence that is still open", () => {
  const last = split(`[a]: https://a.example\n\n${block()}\n\n${F}js\nlist[a]`).at(-1);
  assert.ok(last?.kind === "markdown");
  assert.doesNotMatch(renderMarkdown(last.raw).replace(/<[^>]+>/g, ""), /a\.example/);
});

test("a computed key inside the program is not mistaken for a definition", () => {
  assert.deepEqual(
    kinds(`${block("const a = {\n  [id]: 1,\n}\n<Text>x</Text>")}\n\n[t](eevee:t-1)`),
    ["genui", "cards"],
  );
});

test("examples inside lists, quotes, longer fences, indents and HTML stay code", () => {
  const nested = {
    list: `- item\n\n  ${F}genui\n  <Text>x</Text>\n  ${F}`,
    ordered: `1. item\n   ${F}genui\n   <Text>x</Text>\n   ${F}`,
    quote: `> ${F}genui\n> <Text>x</Text>\n> ${F}`,
    longer: `${F}${F}\n${block()}\n${F}${F}`,
    markdown: `~~~md\n${block()}\n~~~`,
    indented: `text\n\n    ${F}genui\n    <Text>x</Text>\n    ${F}`,
    html: `<div>\n${block()}\n</div>`,
    comment: `<!--\n${block()}\n-->`,
  };
  for (const [name, source] of Object.entries(nested))
    assert.ok(!kinds(source).includes("genui"), name);
  assert.deepEqual(
    kinds(`- item\n${block()}`),
    ["markdown", "genui"],
    "a flush fence ends the list",
  );
});

test("info strings", () => {
  const active = ["genui", "GenUI", " genui", "genui v=1", 'genui title="a b"', "genui\t"];
  const inert = ["genui-example", "genuix", "jsx genui", "jsx", "", "genui{1}", "gen"];
  for (const info of active) assert.deepEqual(kinds(`${F}${info}\nx\n${F}`), ["genui"], info);
  for (const info of inert) assert.deepEqual(kinds(`${F}${info}\nx\n${F}`), ["markdown"], info);
  assert.deepEqual(kinds("~~~genui\nx\n~~~"), ["genui"]);
  assert.deepEqual(kinds("~~~genui\r\nx\r\n~~~\r\n"), ["genui"]);
});

test("open and closed fences", () => {
  const read = (source: string) => {
    const part = split(source)[0];
    assert.ok(part?.kind === "genui", source);
    return [part.code.trimEnd(), part.closed];
  };
  assert.deepEqual(read(`${F}genui\nx`), ["x", false]);
  assert.deepEqual(read(`${F}genui\nx\n\`\``), ["x", false], "half a closing fence is not code");
  assert.deepEqual(read(`${F}genui\nx\n${F}`), ["x", true]);
  assert.deepEqual(read(`${F}\`genui\nx\n${F}\ny\n${F}\``), [`x\n${F}\ny`, true]);
  assert.deepEqual(read(`${F}\`genui\nx\n${F}`), ["x", false]);
  assert.deepEqual(kinds(`${F}genui`), ["markdown"], "waits for the end of the info line");
});

test("keys ignore the blank lines that settling trims", () => {
  const text = `\n\nHi\n\n${block()}\n\nafter`;
  assert.deepEqual(
    split(text).map(({ key }) => key),
    split(text.trim()).map(({ key }) => key),
  );
});

const SAMPLES = {
  only: block("const [n, setN] = useState(0)\n\n<Card>\n  <Text>`a`</Text>\n</Card>"),
  prose: `前言，**重点**。\n\n${block()}\n\n中间 [link][a]\n\n${block("<Badge>2</Badge>")}\n\n[a]: https://a.example\n\n尾声`,
  cards: `[Ticket](eevee:t-1)\n\n${block()}\n\n[Doc](eevee:file/a.md)\n[Doc 2](eevee:file/b.md)\n\ntext`,
  tilde: "x\n~~~GenUI v=1\n<Text>```</Text>\n~~~\ny\n===\n\n- a\n- b\n",
  examples: `> ${F}genui\n> x\n> ${F}\n\n- a\n\n  ${block().replaceAll("\n", "\n  ")}\n\n${block()}\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n<!-- c\n${block()}\n-->\n\n${block()}`,
  crlf: `a\r\n\r\n${block().replaceAll("\n", "\r\n")}\r\n\r\nb`,
  blank: `\n\n  \n\n${block("const o = {\n  [k]: 1 }\n\n\n<Text>x</Text>")}\n\nend`,
};

for (const [name, sample] of Object.entries(SAMPLES))
  test(`every byte of "${name}" keeps the segments before it`, () => {
    const bytes = new TextEncoder().encode(sample);
    const decoder = new TextDecoder();
    let seen: { key: string; code: string }[] = [];
    let before: readonly { key: string; kind: string }[] = [];
    for (let end = 0; end <= bytes.length; end++) {
      const parts = split(decoder.decode(bytes.subarray(0, end)));
      assert.equal(new Set(parts.map(({ key }) => key)).size, parts.length, `unique at ${end}`);
      const blocks = parts.flatMap((part) => (part.kind === "genui" ? [part] : []));
      assert.deepEqual(
        blocks.slice(0, seen.length).map(({ key }) => key),
        seen.map(({ key }) => key),
        `at ${end}`,
      );
      for (const [index, held] of seen.slice(0, -1).entries())
        assert.equal(blocks[index]?.code, held.code);
      seen = blocks;
      const ended = before.slice(0, -1).map(({ key }) => key);
      if (name !== "cards")
        assert.deepEqual(
          parts.slice(0, ended.length).map(({ key }) => key),
          ended,
          `at ${end}`,
        );
      before = parts;
    }
    assert.ok(seen.length > 0);
  });

test("standalone cards and workspace images are promoted while inline prose stays intact", () => {
  const source = [
    "初稿检查完啦，修复了 7 处排版问题。",
    "",
    "[论文修订稿.docx](eevee:file/out/paper.docx)",
    "[论文修订稿.pdf](eevee:file/out/paper.pdf)",
    "",
    "![误码率对比图](eevee:file/figs/ber_compare.png)",
    "",
    "在 10 dB 时，[正文第 4.2 节](eevee:file/paper/draft.md#L142) 与 [simulation_v3.csv](eevee:file/data/simulation_v3.csv#L18) 相差一个数量级，见 [核查报告](eevee:w-42/report)。",
    "",
    "[打开预览](http://localhost:5173)",
    "",
    "[论文初稿检查](eevee:t-17)",
  ].join("\n");

  const segments = segmentMarkdown(source, { genui: false });
  assert.deepEqual(
    segments.map((segment) => segment.kind),
    ["markdown", "cards", "images", "markdown", "cards", "cards"],
  );
  assert.equal(segments[1]?.kind, "cards");
  assert.equal(segments[1].items.length, 2);
  assert.equal(segments[2]?.kind, "images");
  assert.equal(segments[2].items[0]?.alt, "误码率对比图");
  assert.equal(segments[4]?.kind, "cards");
  assert.equal(segments[4].items[0]?.kind, "external");
  assert.equal(segments[5]?.kind, "cards");
  assert.equal(segments[5].items[0]?.kind, "eevee");

  const proseHtml = renderMarkdown(segments[3]?.kind === "markdown" ? segments[3].raw : "");
  assert.match(
    proseHtml,
    /class="eevee-file-link" title="[^"]*" data-place-link="eevee:file\/paper\/draft\.md#L142"/,
  );
  assert.match(proseHtml, /class="ticket-link" data-place-link="eevee:w-42\/report"/);
});

test("relative paths in a reply become file cards, images and links", () => {
  const hrefs: string[] = [];
  const [card, images, prose] = segmentMarkdown(
    "[guide](docs/guide.md#L3)\n\n![chart](out/chart.png)\n\nsee [main](src/main.ts:12)",
    { genui: false, onImage: (href) => hrefs.push(href), routerEntryId: 27 },
  );
  assert.ok(card?.kind === "cards" && images?.kind === "images" && prose?.kind === "markdown");
  const [item] = card.items;
  assert.ok(item?.kind === "eevee");
  assert.deepEqual(item.ref, { kind: "file", path: "docs/guide.md", start: 3, routerEntryId: 27 });
  assert.deepEqual(hrefs, ["out/chart.png"]);
  assert.match(renderMarkdown(prose.raw), /title="src\/main\.ts:12" data-place-link/);
});

test("bare URLs and reference-style definitions stay standard markdown", () => {
  assert.deepEqual(
    segmentMarkdown("https://example.com", { genui: false }).map((segment) => segment.kind),
    ["markdown"],
  );
  const refStyle = "[Paper][p]\n\n[p]: eevee:file/paper.pdf";
  assert.deepEqual(
    segmentMarkdown(refStyle, { genui: false }).map((segment) => segment.kind),
    ["markdown"],
  );
});
