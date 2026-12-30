import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { thoughtsMarkdown } from "./thoughts-markdown.ts";

function render(text: string) {
  return renderToStaticMarkup(thoughtsMarkdown(text));
}

test("public summaries render formatting when streamed emphasis closes", () => {
  const text = "**我核对工单标题**\n\n**我确认当前范围**";
  assert.match(render(text.slice(0, -1)), /我确认当前范围/);
  assert.equal(
    render(text),
    "<p><strong>我核对工单标题</strong></p><p><strong>我确认当前范围</strong></p>",
  );
  assert.equal(
    render("- *one*\n- ~~two~~ `three`"),
    "<ul><li><em>one</em></li><li><del>two</del> <code>three</code></li></ul>",
  );
});

test("public summary formatting never mounts resources, active links, HTML, or rich blocks", () => {
  const html = render(
    [
      "# Title",
      "[**label**](https://example.org) ![alt](https://example.org/sample.png) <img src=x>",
      "<script>alert(1)</script>",
      "```mermaid\ngraph LR\n```",
      "```genui\n<img src=x>\n```",
      "- [x] $formula$",
    ].join("\n\n"),
  );
  assert.doesNotMatch(
    html,
    /<(?:img|a|input|script|button|iframe|svg|h1)\b|example\.org|alert\(1\)/,
  );
  assert.match(html, /<strong>label<\/strong>/);
  assert.match(html, /<pre><code>graph LR<\/code><\/pre>/);
  assert.match(html, /<pre><code>&lt;img src=x&gt;<\/code><\/pre>/);
  assert.match(html, /formula/);
});
