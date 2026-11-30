import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EntryRecordPayload } from "@eevee/protocol";
import { promptTemplateItems, slashCommandItems } from "../src/lib/composer-suggestions.ts";
import { formatEnvText, parseEnvText } from "../src/lib/env-vars.ts";
import { formatTranscriptMarkdown } from "../src/lib/transcript-export.ts";

describe("Phase 1–3 controls", () => {
  it("parses and formats KEY=VALUE env text with comments and validation", () => {
    const parsed = parseEnvText('# comment\nFOO=bar\nAPI_URL="http://localhost:3000"\n');
    assert.equal(parsed.error, undefined);
    assert.deepEqual(parsed.env, { FOO: "bar", API_URL: "http://localhost:3000" });
    assert.equal(formatEnvText(parsed.env), "FOO=bar\nAPI_URL=http://localhost:3000");

    const invalid = parseEnvText("123BAD=nope");
    assert.ok(invalid.error);
  });
  it("filters prompt template shortcuts for inline / suggestions", () => {
    const items = promptTemplateItems(
      [
        { name: "review", content: "Review this diff for bugs" },
        { name: "test", content: "Write unit tests" },
      ],
      "rev",
    );
    assert.equal(items.length, 1);
    assert.equal(items[0]?.kind, "template");
    if (items[0]?.kind === "template") {
      assert.equal(items[0].template.name, "review");
    }
  });
  it("shows /compact and /clear for router, and only /compact for worker", () => {
    const routerCmds = slashCommandItems("", true).map((item) =>
      item.kind === "command" ? item.name : "",
    );
    assert.deepEqual(routerCmds, ["compact", "clear"]);

    const workerCmds = slashCommandItems("", false).map((item) =>
      item.kind === "command" ? item.name : "",
    );
    assert.deepEqual(workerCmds, ["compact"]);

    const filtered = slashCommandItems("cl", true).map((item) =>
      item.kind === "command" ? item.name : "",
    );
    assert.deepEqual(filtered, ["clear"]);
  });

  it("exports transcript entries to Markdown", () => {
    const entries: EntryRecordPayload[] = [
      {
        id: 1,
        conversationId: 1,
        kind: "pi.user",
        model: [{ role: "user", content: "Hello Eevee" }],
      },
      {
        id: 2,
        conversationId: 1,
        kind: "pi.assistant",
        model: [{ role: "assistant", content: [{ type: "text", text: "Hi there!" }] }],
      },
    ];
    const md = formatTranscriptMarkdown(entries, "Demo Project");
    assert.match(md, /^# Demo Project/m);
    assert.match(md, /## User\n\nHello Eevee/);
    assert.match(md, /## Assistant\n\nHi there!/);
  });
});
