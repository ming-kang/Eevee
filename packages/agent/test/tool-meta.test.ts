import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import {
  createBaseExtension,
  createCodingToolsExtension,
  createReadonlyToolsExtension,
  createTasksExtension,
  getToolPromptMeta,
  renderRulesSection,
  renderToolsSection,
  resolveToolPromptMeta,
  withToolPromptMeta,
} from "../src/index.ts";
import { createTestHarness } from "./harness.ts";

function dummyTool(name: string) {
  return defineTool({
    name,
    description: `Run ${name}`,
    parameters: obj({ input: str() }),
    execute: async () => ({ output: [{ type: "text" as const, text: "ok" }] }),
  });
}

test("withToolPromptMeta attaches metadata via WeakMap without mutating tools and merges cleanly", () => {
  const frozen = Object.freeze(dummyTool("frozen_tool"));
  const ownKeysBefore = Reflect.ownKeys(frozen);

  const returned = withToolPromptMeta(frozen, {
    promptSnippet: "Original snippet",
    promptGuidelines: ["Rule one", "Rule two"],
  });
  assert.equal(returned, frozen);
  assert.deepEqual(Reflect.ownKeys(frozen), ownKeysBefore);
  assert.equal("promptSnippet" in frozen, false);
  assert.equal("promptGuidelines" in frozen, false);

  assert.deepEqual(getToolPromptMeta(frozen), {
    promptSnippet: "Original snippet",
    promptGuidelines: ["Rule one", "Rule two"],
  });

  withToolPromptMeta(frozen, {
    promptSnippet: "Updated snippet",
    promptGuidelines: ["Rule two", "Rule three"],
  });
  assert.deepEqual(getToolPromptMeta(frozen), {
    promptSnippet: "Updated snippet",
    promptGuidelines: ["Rule one", "Rule two", "Rule three"],
  });

  const wrapped = dummyTool("frozen_tool");
  withToolPromptMeta(wrapped, { promptGuidelines: ["Rule four"] }, frozen);
  assert.deepEqual(getToolPromptMeta(wrapped), {
    promptSnippet: "Updated snippet",
    promptGuidelines: ["Rule one", "Rule two", "Rule three", "Rule four"],
  });
});

test("Router readonly tools produce accurate tools/rules without false ls claims", () => {
  const readonly = createReadonlyToolsExtension();
  const tools = readonly.tools ?? [];

  const toolsText = renderToolsSection(tools);
  assert.ok(toolsText);
  assert.ok(toolsText.includes("- read:"));
  assert.ok(toolsText.includes("- ls:"));
  assert.ok(toolsText.includes("- find:"));
  assert.ok(toolsText.includes("- grep:"));

  const rulesText = renderRulesSection(tools);
  assert.ok(rulesText);
  assert.ok(rulesText.includes("'/' suffix for directories"));
  assert.equal(rulesText.toLowerCase().includes("shows sizes"), false);
  assert.equal(rulesText.toLowerCase().includes("entry kinds"), false);
  assert.ok(rulesText.includes("instead of cat or sed"));
  assert.ok(rulesText.includes("offset and limit"));
  assert.ok(rulesText.includes(".gitignore"));
  assert.equal(rulesText.includes("Use bash for file operations"), false);
});

test("Codemode replaces shell file-operation fallback guidance", () => {
  const extension = createCodemodeExtension();
  assert.equal(extension.name, "eevee.codemode");
  const [codemode] = extension.tools ?? [];
  assert.ok(codemode);
  assert.equal(codemode.name, "codemode");
  assert.deepEqual(
    Object.keys((codemode.parameters as { properties: Record<string, unknown> }).properties),
    ["code"],
  );
  assert.match(codemode.description, /return await api\(\.\.\.\)/);
  assert.equal(codemode.description.includes("models."), false);
  const tools = [dummyTool("bash"), codemode];
  assert.match(renderToolsSection(tools) ?? "", /codemode: Run JavaScript/);
  const rules = renderRulesSection(tools) ?? "";
  assert.match(rules, /return await api\(\.\.\.\) to check its signature/);
  assert.match(rules, /await tools\.<name>\(args\)/);
  assert.match(rules, /Use codemode for nested ls, find, and grep/);
  assert.doesNotMatch(rules, /inspect/);
  assert.doesNotMatch(rules, /Use bash for file operations/);
});

test("Worker coding tools + tasks + PowerShell produce accurate wrapped bash, PowerShell, and tasks rules", async () => {
  const th = await createTestHarness({
    extensions: [
      createBaseExtension({ workspaces: [] }),
      createCodingToolsExtension({ powerShell: true }),
      createTasksExtension(),
    ],
  });
  try {
    const conversation = await th.createConversation();
    const resolved = await conversation.agent(BACKGROUND_CONTEXT);

    const bash = resolved.tools.find((tool) => tool.name === "bash");
    assert.ok(bash);
    const bashMeta = resolveToolPromptMeta(bash, resolved.extensions);
    assert.equal(bashMeta?.promptSnippet, "Execute bash commands, foreground or background");

    const toolsText = renderToolsSection(resolved.tools, resolved.extensions);
    assert.ok(toolsText?.includes("- bash: Execute bash commands, foreground or background"));
    assert.ok(toolsText?.includes("- powershell: Execute PowerShell commands"));
    assert.ok(toolsText?.includes("- tasks: List, read, or stop background tasks"));

    const rulesText = renderRulesSection(resolved.tools, undefined, resolved.extensions);
    assert.ok(rulesText);
    assert.ok(
      rulesText.includes(
        "Use bash or PowerShell for file operations like listing, searching, and finding files",
      ),
    );
    assert.ok(rulesText.includes("/dev/null"));
    assert.ok(rulesText.includes("background: true"));
    assert.ok(rulesText.includes("handoff timeout"));
    assert.ok(rulesText.includes("$null"));
    assert.ok(rulesText.includes("batch edits to one file in a single call"));
    assert.ok(rulesText.includes("write only for new files or complete rewrites"));
    assert.ok(rulesText.includes("tasks cannot start work"));
    assert.ok(rulesText.includes("Never poll tasks"));
    assert.ok(rulesText.includes("sinceBytes"));
    assert.ok(rulesText.includes("Be concise in your responses"));
    assert.ok(rulesText.includes("Show file paths clearly when working with files"));

    const directRules = renderRulesSection(resolved.tools);
    assert.ok(directRules?.includes("/dev/null"));
    assert.ok(directRules?.includes("background: true"));
  } finally {
    await th.cleanup();
  }
});
