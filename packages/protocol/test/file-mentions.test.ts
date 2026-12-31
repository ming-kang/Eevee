import assert from "node:assert/strict";
import test from "node:test";
import {
  formatEeveeRef,
  formatWorkspaceMention,
  parseEeveeRef,
  workspaceMentions,
} from "@eevee/protocol";

test("readable workspace paths round trip without exposing nested references or commands", () => {
  for (const path of [
    "初访/043.txt",
    "文 件/☀，!!",
    "notes/原文.md.",
    "a @work/x",
    '1/引号"@中文#1',
    "𝔲/80%/skill:pdf",
    "readme\n新行",
    "%22%3A%40",
    "a/`b`.md",
  ]) {
    const token = formatWorkspaceMention("ws-2", path);
    assert.ok(!token.includes("/skill:"));
    assert.ok(!token.slice(1).includes("@"));
    const prefix = "🐾 查";
    const mentions = workspaceMentions(`${prefix}${token}，`);
    assert.deepEqual(mentions, [
      { workspace: "ws-2", path, start: prefix.length, end: prefix.length + token.length },
    ]);
    for (const { workspace, path } of mentions) {
      const ref = { kind: "file", workspace, path } as const;
      assert.deepEqual(parseEeveeRef(formatEeveeRef(ref)), ref);
    }
  }
});

test("ignore code, URL, email and malformed paths without losing the next valid mention", () => {
  const text = [
    "a@work/demo",
    "https://x/@work/foo",
    "` @work/demo `",
    "~~~lang",
    " @work/foo",
    "~~~",
    "@ws-0/foo",
    "@work/../foo",
    "@work/%2F",
    '@"work/\ud800"',
    '@"ws-2/a%3Ab"',
    "看＠work/文档.md。 @ws-2/demo.rs.",
  ].join("\n");
  assert.deepEqual(
    workspaceMentions(text).map((m) => m.path),
    ["文档.md", "demo.rs"],
  );
});

test("consecutive Chinese mentions resolve through punctuation without falling back to guesses", () => {
  assert.deepEqual(
    workspaceMentions("对照@work/a.md，＠ws-2/b.md、@ws-1/c.md！").map((item) => item.workspace),
    ["work", "ws-2", "ws-1"],
  );
});
