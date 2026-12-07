import assert from "node:assert/strict";
import test from "node:test";
import { renderMarkdown } from "./render-markdown.ts";

test("renders Markdown and code without rendering raw HTML or script URLs", () => {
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
