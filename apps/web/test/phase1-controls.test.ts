import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EntryRecordPayload } from "@eevee/protocol";
import { slashCommandItems } from "../src/lib/composer-suggestions.ts";
import { formatEnvText, formatEnvTextError, parseEnvText } from "../src/lib/env-vars.ts";
import { type LocaleKey, translateFor } from "../src/lib/i18n.ts";
import { formatTranscriptMarkdown } from "../src/lib/transcript-export.ts";

describe("Phase 1–3 controls", () => {
  it("losslessly roundtrips KEY=VALUE env text including whitespace, quotes, #, and multiline values", () => {
    const parsed = parseEnvText('# comment\nFOO=bar\nAPI_URL="http://localhost:3000"\n');
    assert.equal(parsed.error, undefined);
    assert.deepEqual(parsed.env, { FOO: "bar", API_URL: "http://localhost:3000" });
    assert.equal(formatEnvText(parsed.env), "FOO=bar\nAPI_URL=http://localhost:3000");

    const tricky = {
      PADDED: "  keep spaces  ",
      HASH_START: "#not-a-comment",
      QUOTED: '"inner"',
      MULTILINE: "line1\nline2",
    };
    const formatted = formatEnvText(tricky);
    const reparsed = parseEnvText(formatted);
    assert.equal(reparsed.error, undefined);
    assert.deepEqual(reparsed.env, tricky);

    const invalid = parseEnvText("123BAD=nope");
    assert.deepEqual(invalid.error, { code: "invalid_key", line: 1, key: "123BAD" });
    const enT = (key: LocaleKey, params?: Readonly<Record<string, string | number>>) =>
      translateFor("en", key, params);
    assert.match(formatEnvTextError(invalid.error, enT), /123BAD/);

    const missingEq = parseEnvText("NO_EQUALS");
    assert.deepEqual(missingEq.error, { code: "expected_pair", line: 1 });
  });

  it("exposes /compact slash command for conversations", () => {
    const cmds = slashCommandItems("").map((item) => (item.kind === "command" ? item.name : ""));
    assert.deepEqual(cmds, ["compact"]);

    const filtered = slashCommandItems("com").map((item) =>
      item.kind === "command" ? item.name : "",
    );
    assert.deepEqual(filtered, ["compact"]);

    assert.deepEqual(slashCommandItems("zzz"), []);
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
