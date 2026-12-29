import assert from "node:assert/strict";
import test from "node:test";
import { plainText } from "@eevee/protocol";
import { hasDiagram, keepDrawing } from "./diagrams.ts";
import { parseEeveeRef } from "./eevee-links.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import { workspaceLink } from "./preview.ts";
import {
  loadHighlighter,
  loadKatex,
  renderFormula,
  renderMarkdown,
  renderMarkdownIncremental,
  type StreamingMarkdownState,
} from "./render-markdown.ts";

test("only parsed formulas and highlighted fences request Markdown renderers", async () => {
  for (const text of [
    "`$x$` costs $20 or $30.",
    "Unfinished $x",
    "```\n$HOME\n```",
    "~~~text\n$x$\n~~~",
    "```mermaid\nflowchart LR\nA --> B\n```",
    "```genui\n<Text>$x$</Text>\n```",
  ]) {
    assert.doesNotMatch(renderMarkdown(text), /data-pending-(math|highlight)/, text);
  }
  const shell = renderMarkdown('```bash\necho "$HOME"\n```');
  assert.match(shell, /data-pending-highlight/);
  assert.doesNotMatch(shell, /data-pending-math/);

  const source = "> ```ts\n> const n = 1;\n> ```\n\nResult: $x$\n\n$$y$$";
  const first = renderMarkdownIncremental(source, "en", undefined);
  assert.match(first.html, /data-pending-highlight/);
  assert.equal(first.html.match(/data-pending-math/g)?.length, 2);
  assert.match(renderFormula("<img>", true, 10), /data-pending-math>&lt;img&gt;/);
  await Promise.all([loadHighlighter(), loadKatex()]);
  const rule = String.raw`\rule{50em}{1em}`;
  assert.match(renderFormula(rule, false), /width:50em/);
  assert.match(renderFormula(rule, false, 10), /width:10em/);
  assert.doesNotMatch(renderFormula(String.raw`\href{https://example.org}{x}`, false, 10), /<a /);
  const next = renderMarkdownIncremental(source, "en", first.state);
  assert.doesNotMatch(next.html, /data-pending-(math|highlight)/);
  assert.match(next.html, /hljs-keyword/);
  assert.match(next.html, /katex-html/);
});

test("a finished Mermaid fence shows its drawing, or its source and why it can’t be drawn", () => {
  const fence = (text: string) => `\`\`\`mermaid\n${text}\n\`\`\``;
  const drawn = "flowchart LR\n  A --> B";
  const broken = "flowchart LR\n  A[ --> B";
  assert.match(renderMarkdown(fence(drawn)), /data-diagram="pending"[\s\S]*<pre><code>/);
  assert.doesNotMatch(renderMarkdown(`\`\`\`mermaid\n${drawn}`), /data-diagram/);
  assert.doesNotMatch(renderMarkdown("```js\nmermaid\n```"), /data-diagram/);

  let state: StreamingMarkdownState | undefined;
  const stream = (source: string) => {
    const next = renderMarkdownIncremental(source, "en", state);
    state = next.state;
    return next.html;
  };
  assert.match(stream(`${fence(drawn)}\n\nAfter`), /data-diagram="pending"/);
  keepDrawing(drawn, "light", { src: "data:image/svg+xml,%3Csvg%3E" });
  keepDrawing(broken, "light", { error: 'Parse "error" <here>' });
  assert.match(
    stream(`${fence(drawn)}\n\nAfter it`),
    /data-diagram="shown"[\s\S]*data-code-action="diagram"[\s\S]*<img src="data:image\/svg\+xml,%3Csvg%3E" alt="Diagram">[\s\S]*<pre><code>/,
  );
  const failed = renderMarkdown(fence(broken));
  assert.match(failed, /data-diagram="failed"/);
  assert.match(failed, /title="Parse &quot;error&quot; &lt;here&gt;"/);
  assert.doesNotMatch(failed, /<img|data-code-action="diagram"/);

  assert.ok(hasDiagram(`Text\n\n- item\n  ${fence(drawn)}`));
  assert.ok(hasDiagram(`> ${fence(drawn)}`));
  assert.ok(!hasDiagram("A mermaid ```js\nx\n```"));
});

test("internal links navigate to a Ticket, Worker, or Worker message and reject retired routes", () => {
  const ticketLink = (href: string) => {
    const ref = parseEeveeRef(href);
    return ref?.kind === "ticket" ? ref.selection : undefined;
  };
  const ticket = "eevee:t-17";
  const item = "eevee:w-42/m-13";
  assert.deepEqual(ticketLink(ticket), { id: "t-17" });
  assert.deepEqual(parseEeveeRef("eevee:w-42"), { kind: "worker", workerId: "w-42" });
  assert.deepEqual(parseEeveeRef(item), { kind: "message", workerId: "w-42", entryId: 13 });
  assert.match(
    renderMarkdown(`[图 **6**](${ticket})`, "en", undefined, undefined, {
      address: () => "#/p-1/t-17",
    }),
    new RegExp(
      `<a class="ticket-link" data-place-link="${ticket}" href="#/p-1/t-17">图 <strong>6</strong></a>`,
    ),
  );
  for (const href of [
    `${ticket}/0`,
    `${ticket}/01`,
    `${ticket}/1.2`,
    `${ticket}/9007199254740991`,
    `${ticket}/1/no`,
    `${ticket}?other`,
    `${ticket}/next`,
    `${ticket}x`,
    "eevee:t-17/delivery/13/item/2",
    "eevee:w-42/report",
    "eevee:w-42/result",
    "eevee:w-42/m-0",
    "eevee:w-42/m-013",
    `${ticket}/1/%22onclick=`,
  ]) {
    assert.equal(ticketLink(href), undefined);
    assert.doesNotMatch(renderMarkdown(`[not a destination](${href})`), /<button|<a /);
  }
  assert.doesNotMatch(renderMarkdown(`<a data-place-link="${item}">fake</a>`), /<a/);
});

test("strips a UTF-8 BOM before parsing the first heading", () => {
  assert.match(renderMarkdown("\uFEFF# Heading"), /<h1>Heading<\/h1>/);
});

test("does not request placeholder image URLs in settled or streaming markdown", () => {
  const source =
    "![pending](https://example.com/blobs/abc...) ![local](images/…/icon.png) ![query](/image?file=abc%2e%2e%2e.png)";
  const resolve = () => assert.fail("should not resolve placeholder images");
  assert.doesNotMatch(renderMarkdown(source, "en", resolve), /<img/);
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

test("wraps GFM tables, adds copy/wrap controls, escapes fence labels, and collapses long code", () => {
  const html = renderMarkdown("| Model | Time |\n| --- | --- |\n| Router | 3 s |");
  assert.match(html, /<div class="markdown-table"><table>/);
  assert.match(html, /<td[^>]*>Router<\/td>/);
  assert.match(html, /<\/table>\s*<\/div>/);
  const fence = renderMarkdown('```"><img/src=x>\nhello\n```');
  assert.match(fence, /class="fence-toolbar"/);
  assert.match(fence, /data-code-action="wrap" aria-pressed="false"/);
  assert.match(fence, /data-code-action="copy" aria-label="Copy code"/);
  assert.match(renderMarkdown("```\nhello\n```", "zh-CN"), /aria-label="复制代码"[^>]*>复制</);
  assert.match(fence, /&quot;&gt;&lt;img\/src=x&gt;/);
  assert.doesNotMatch(fence, /<img/);
  const code = (lines: number) =>
    `\`\`\`js\n${Array.from({ length: lines }, (_, i) => `line${i}`).join("\n")}\n\`\`\``;
  assert.doesNotMatch(renderMarkdown(code(25)), /data-collapsed|fence-expand/);
  assert.match(renderMarkdown(code(30)), /<div class="fenced-code" data-collapsed="true">/);
  assert.match(
    renderMarkdown(code(30)),
    /data-code-action="expand" data-hidden-lines="10"[^>]*>Show 10 more lines</,
  );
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

test("splits valid leading YAML and leaves invalid/non-leading frontmatter intact", () => {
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
  for (const source of ["Text\n---\nkey: value\n---\n", "---\nkey: [broken\n---\n"])
    assert.deepEqual(parseFrontmatter(source), { body: source, metadata: [] });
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
  for (let i = 10; i <= full.length; i += 17) {
    const slice = full.slice(0, i);
    const res = renderMarkdownIncremental(slice, "en", state);
    state = res.state;
    assert.equal(res.html, renderMarkdown(slice, "en"));
  }
  assert.equal(renderMarkdownIncremental(full, "en", state).html, renderMarkdown(full, "en"));
});

test("incremental lockedHtml stays a rendered prefix across chunk boundaries and rollbacks", async () => {
  await Promise.all([loadHighlighter(), loadKatex()]);
  const corpus = [
    "\uFEFF# 标题\r\n\r\n段落 **加粗。**紧接中文 [外链](https://example.com)。\r\n\r\n",
    "- 项目一\n  - 子项 `code`\n  - 子项二\n\n> 引用 $x^2$ 与 \\(y\\)\n\n",
    "| 名称 | 值 |\n| --- | --- |\n| a | 1 |\n\n",
    "```ts\nconst x = '<script>alert(1)</script>';\n```\n\n",
    "[ref] 与 [内联](eevee:t-12) ![图](./pic.png)\n\n[ref]: https://example.com/ref\n\n",
    "$$\\frac{a}{b}$$\n\n结尾文本 **未完成",
  ].join("");
  const checkPrefix = (source: string, locale: "en" | "zh-CN", state?: StreamingMarkdownState) => {
    const next = renderMarkdownIncremental(source, locale, state);
    assert.ok(next.html.startsWith(next.state.lockedHtml));
    assert.equal(next.html, renderMarkdown(source, locale));
    return next.state;
  };

  for (const seedStep of [1, 3, 17, 64, 211]) {
    let state: StreamingMarkdownState | undefined;
    let pos = 0;
    while (pos < corpus.length) {
      pos = Math.min(corpus.length, pos + seedStep + ((pos * 7) % 5));
      state = checkPrefix(corpus.slice(0, pos), "zh-CN", state);
    }
  }

  let state: StreamingMarkdownState | undefined;
  const prefix1 = corpus.slice(0, 180);
  state = checkPrefix(prefix1, "en", state);
  assert.ok(state.lockedHtml.length > 0);
  state = checkPrefix(`${prefix1}追加一段新文本`, "en", state);
  state = checkPrefix(prefix1.slice(0, 90), "en", state);
  state = checkPrefix(`${prefix1.slice(0, 90)}完全不同的后续`, "zh-CN", state);
  state = checkPrefix(`${prefix1.slice(0, 90)}完全不同的后续`, "en", state);

  const imageSource = "![图](./pic.png)\n\n后续段落一\n\n后续段落二\n\n后续段落三";
  const resolverA = (href: string) => `/a/${href.length}`;
  const resolverB = (href: string) => `/b/${href.length}`;
  const imageState = renderMarkdownIncremental(imageSource, "en", undefined, resolverA).state;
  const withA = renderMarkdownIncremental(imageSource, "en", imageState, resolverA);
  assert.match(withA.html, /src="\/a\/9"/);
  const withB = renderMarkdownIncremental(imageSource, "en", withA.state, resolverB);
  assert.match(withB.html, /src="\/b\/9"/);
  assert.equal(withB.html, renderMarkdown(imageSource, "en", resolverB));
});

test("plainText drops Markdown syntax/code, reads headings as lead-ins, keeps identifiers", () => {
  const cases: [string, string][] = [
    ["## Plan\n\n```js\nconst x = 1;\n```\nMerge **env** first.", "Plan: Merge env first."],
    ["## Notes\n\nChecked the tests.", "Notes: Checked the tests."],
    ["Here:\n```ts\nconst partial", "Here:"],
    [
      "## Stuck\n\n- No **key**\n- Windows is fine.\n1. Ask",
      "Stuck: No key · Windows is fine. Ask",
    ],
  ];
  for (const [input, expected] of cases) assert.equal(plainText(input), expected, input);
});

test("a document's own links open workspace files from its directory", () => {
  const html = renderMarkdown(
    "[api](../api.md#L3) [home](/README.md) [up](../../../secret.md) [site](https://example.org) [ticket](eevee:t-4) [install](#install)",
    "en",
    undefined,
    undefined,
    {
      address: () => "#/p-1",
      resolve: (href) => workspaceLink("ws-docs", "docs/guide/start.md", href),
    },
  );
  assert.deepEqual(
    [...html.matchAll(/data-place-link="([^"]+)"/g)].map(([, link]) => link),
    [
      "eevee:file/docs/api.md?workspace=ws-docs#L3",
      "eevee:file/README.md?workspace=ws-docs",
      "eevee:t-4",
    ],
  );
  assert.match(html, /<a data-heading-link href="#install">install<\/a>/);
  assert.match(html, /up <a href="https:\/\/example\.org"/);
});

test("bold text next to Chinese characters and punctuation loses its asterisks", () => {
  const inline = (source: string) => renderMarkdown(source).trim();
  assert.equal(inline("**检查完成。**接着执行"), "<p><strong>检查完成。</strong>接着执行</p>");
  assert.equal(inline("使用**注意：**这个"), "<p>使用<strong>注意：</strong>这个</p>");
  assert.equal(inline("前文**“重点”**后文"), "<p>前文<strong>“重点”</strong>后文</p>");
  assert.equal(inline("见*《指南》*一节"), "<p>见<em>《指南》</em>一节</p>");
  assert.equal(
    inline("**调用 `a**b` 时。**再试"),
    "<p><strong>调用 <code>a**b</code> 时。</strong>再试</p>",
  );
  assert.equal(inline("a **b.**c"), "<p>a **b.**c</p>");
  assert.equal(
    inline("**普通**文字和 **bold** text"),
    "<p><strong>普通</strong>文字和 <strong>bold</strong> text</p>",
  );
});
