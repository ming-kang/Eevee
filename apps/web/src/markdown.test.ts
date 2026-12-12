import assert from "node:assert/strict";
import test from "node:test";
import { parseFrontmatter } from "./frontmatter.ts";
import {
  loadHighlighter,
  loadKatex,
  renderMarkdown,
  renderMarkdownIncremental,
  type StreamingMarkdownState,
} from "./render-markdown.ts";

test("strips a UTF-8 BOM before parsing the first heading", () => {
  assert.match(renderMarkdown("\uFEFF# Heading"), /<h1>Heading<\/h1>/);
  assert.match(
    renderMarkdownIncremental("\uFEFF# Heading", "en", undefined).html,
    /<h1>Heading<\/h1>/,
  );
});

test("does not request placeholder image URLs in settled or streaming markdown", () => {
  const source =
    "![pending](https://example.com/blobs/abc...) ![local](images/…/icon.png) ![query](/image?file=abc%2e%2e%2e.png)";
  const resolve = () => assert.fail("should not resolve placeholder images");
  assert.doesNotMatch(renderMarkdown(source, "en", resolve), /<img/);
  assert.doesNotMatch(renderMarkdownIncremental(source, "en", undefined, resolve).html, /<img/);
});

test("renders Markdown and code without rendering raw HTML or script URLs", async () => {
  await loadHighlighter();
  const html = renderMarkdown(
    [
      "# Hello",
      "",
      "[external](https://example.com) [bad](javascript:alert%281%29)",
      "",
      '<img src="broken" onerror="alert(1)">',
      "",
      "~~~js",
      'const text = "<script>";',
      "~~~",
    ].join("\n"),
  );
  assert.match(html, /<h1>Hello<\/h1>/);
  assert.match(html, /href="https:\/\/example\.com"/);
  assert.match(html, /<span class="hljs-keyword">const<\/span>/);
  assert.doesNotMatch(html, /href="javascript:|<script>|<img src="broken"/);
});

test("wraps GFM tables so wide content can scroll within the pane", () => {
  const html = renderMarkdown("| Model | Time |\n| --- | --- |\n| Router | 3 s |");
  assert.match(html, /<div class="markdown-table"><table>/);
  assert.match(html, /<td>Router<\/td>/);
  assert.match(html, /<\/table>\s*<\/div>/);
});

test("adds copy and wrap controls and escapes the fenced code language label", () => {
  const html = renderMarkdown('```"><img/src=x>\nhello\n```');
  assert.match(html, /class="fence-toolbar"/);
  assert.match(html, /data-code-action="wrap" aria-pressed="false"/);
  assert.match(html, /data-code-action="copy" aria-label="Copy code"/);
  assert.match(renderMarkdown("```\nhello\n```", "zh-CN"), /aria-label="复制代码"[^>]*>复制</);
  assert.match(html, /&quot;&gt;&lt;img\/src=x&gt;/);
  assert.doesNotMatch(html, /<img/);
});

test("collapses only code blocks that hide a meaningful number of lines", () => {
  const code = (lines: number) =>
    `\`\`\`js\n${Array.from({ length: lines }, (_, i) => `line${i}`).join("\n")}\n\`\`\``;
  assert.doesNotMatch(renderMarkdown(code(25)), /data-collapsed|fence-expand/);
  const html = renderMarkdown(code(30));
  assert.match(html, /<div class="fenced-code" data-collapsed="true">/);
  assert.match(html, /data-code-action="expand" data-hidden-lines="10"[^>]*>Show 10 more lines</);
  assert.match(renderMarkdown(code(30), "zh-CN"), />展开其余 10 行</);
});

test("renders TeX delimiters, without consuming code, escaped dollars or currency", async () => {
  await loadKatex();
  const source = [
    String.raw`An inline $x$ and \(y^2\). Prices are $5 and $10.00; escaped: \$12.`,
    "",
    "$$",
    "x^2 + y^2",
    "$$",
    "",
    String.raw`\[ z^2 \]`,
    "",
    "Prices: $5, $10, $15.",
    "",
    "`$x$`",
    "",
    "~~~",
    "$x$",
    "~~~",
  ].join("\n");
  const html = renderMarkdown(source);
  assert.equal(html.match(/class="katex"/g)?.length, 4);
  assert.equal(html.match(/class="katex-display"/g)?.length, 2);
  assert.match(html, /Prices are \$5 and \$10\.00; escaped: \$12/);
  assert.match(html, /Prices: \$5, \$10, \$15/);
  assert.match(html, /<code>\$x\$<\/code>/);
  assert.doesNotMatch(renderMarkdown(String.raw`$\href{javascript:alert(1)}{unsafe}$`), /href=/);
});

test("splits valid leading YAML and leaves invalid or non-leading frontmatter intact", () => {
  assert.deepEqual(
    parseFrontmatter("\uFEFF---\r\ntitle: Research\r\ncount: 2\r\ntags: [a, b]\r\n---\r\n# Body"),
    {
      metadata: [
        ["title", "Research"],
        ["count", "2"],
        ["tags", '["a","b"]'],
      ],
      body: "# Body",
    },
  );
  for (const source of [
    "Text\n---\nkey: value\n---\n",
    "---\nkey: [broken\n---\n",
    "---\nnot a map\n---\n",
  ]) {
    assert.deepEqual(parseFrontmatter(source), { body: source, metadata: [] });
  }
});

test("workspace image resolver remains opt-in and image attributes are escaped", () => {
  const source = '![caption](../figs/loss.svg "Loss")';
  assert.doesNotMatch(renderMarkdown(source), /<img/);
  assert.match(
    renderMarkdown(source, "en", () => "/api/loss.svg?x=1&y=2"),
    /<img src="\/api\/loss\.svg\?x=1&amp;y=2"/,
  );
});

test("incremental streaming markdown matches full render output", async () => {
  await Promise.all([loadHighlighter(), loadKatex()]);
  const full = [
    "# Title",
    "",
    "Intro paragraph with $x^2$ math.",
    "",
    "```ts",
    "const answer = 42;",
    "```",
    "",
    "Second paragraph.",
    "",
    "Third paragraph with [ref] link.",
    "",
    "[ref]: https://example.com",
  ].join("\n");
  let state: StreamingMarkdownState | undefined;
  let lastHtml = "";
  for (let i = 10; i <= full.length; i += 17) {
    const slice = full.slice(0, i);
    const res = renderMarkdownIncremental(slice, "en", state);
    state = res.state;
    lastHtml = res.html;
    assert.equal(res.html, renderMarkdown(slice, "en"));
  }
  const final = renderMarkdownIncremental(full, "en", state);
  assert.equal(final.html, renderMarkdown(full, "en"));
  assert.ok(lastHtml.length > 0);
});
