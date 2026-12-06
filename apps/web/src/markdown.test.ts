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
