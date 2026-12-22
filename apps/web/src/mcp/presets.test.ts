import assert from "node:assert/strict";
import { test } from "node:test";
import { McpServerEntryInputSchema, validateWithSchema } from "@eevee/protocol";
import { translate } from "../i18n-core.ts";
import { emptyMcpForm, mcpConfigFromForm, mcpNameIssue } from "./form.ts";
import { availableMcpPresets, isMcpPresetChosen, MCP_PRESETS } from "./presets.ts";

const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
  translate("en", key, params);

test("every preset fills a form that can be saved as it is", () => {
  for (const preset of MCP_PRESETS) {
    const form = { ...emptyMcpForm(), ...preset.form };
    assert.equal(mcpNameIssue(preset.name, []), undefined);
    assert.equal(
      validateWithSchema(McpServerEntryInputSchema, mcpConfigFromForm(form, t)).ok,
      true,
      preset.name,
    );
    assert.equal(isMcpPresetChosen(preset, preset.name, form), true);
    assert.equal(isMcpPresetChosen(preset, "renamed", form), false);
  }
});

test("presets leave out servers that are already set up", () => {
  const names = availableMcpPresets(["notion", "mine"]).map(({ name }) => name);
  assert.equal(names.includes("notion"), false);
  assert.equal(names.length, MCP_PRESETS.length - 1);
});
