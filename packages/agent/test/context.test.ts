import assert from "node:assert/strict";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
  discoverContextFiles,
  getToolPromptMeta,
  renderRulesSection,
  renderToolsSection,
  resolveToolPromptMeta,
  withToolPromptMeta,
} from "../src/index.ts";
import { createTestHarness, promptInput, sectionByKey, withTempDir } from "./harness.ts";

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

const git = (fn: (dir: string) => Promise<void>) => withTempDir(fn, { gitBoundary: true });

test("discoverContextFiles collects root-down and global-first files and deduplicates", async () => {
  await git(async (dir) => {
    const globalDir = join(dir, "global");
    const workspace = join(dir, "project", "nested");
    await put(join(globalDir, "AGENTS.md"), "global instructions");
    await put(join(dir, "AGENTS.md"), "outer instructions");
    await put(join(dir, "project", "AGENTS.md"), "inner instructions");
    const files = await discoverContextFiles({ globalDir, workspaces: [workspace] });
    assert.deepEqual(
      files.map((f) => f.content),
      ["global instructions", "outer instructions", "inner instructions"],
    );
    const dedupeDir = join(dir, "ws");
    await put(join(dedupeDir, "AGENTS.md"), "only this");
    const again = await discoverContextFiles({ globalDir: dedupeDir, workspaces: [dedupeDir] });
    assert.equal(again.filter((f) => f.content === "only this").length, 1);
    assert.equal(new Set(again.map((f) => f.content)).size, again.length);
  });
});

test("discoverContextFiles enforces per-directory precedence and strips UTF-8 BOM", async () => {
  await git(async (dir) => {
    const globalDir = join(dir, "global");
    await put(join(globalDir, "CLAUDE.md"), "\uFEFFglobal claude");
    await put(join(dir, "ws-override", "AGENTS.override.md"), "\uFEFFoverride wins");
    await put(join(dir, "ws-override", "AGENTS.md"), "agents shadowed");
    await put(join(dir, "ws-override", "CLAUDE.md"), "claude shadowed");
    await put(join(dir, "ws-claude", "CLAUDE.md"), "\uFEFFclaude only");
    await put(join(dir, "ws-both", "AGENTS.md"), "agents beats claude");
    await put(join(dir, "ws-both", "CLAUDE.md"), "claude ignored");

    const contents = async (workspaces: string[], global?: string) =>
      (
        await discoverContextFiles({
          ...(global === undefined ? {} : { globalDir: global }),
          workspaces,
        })
      ).map((f) => f.content);
    assert.deepEqual(await contents([join(dir, "ws-override")], globalDir), [
      "global claude",
      "override wins",
    ]);
    assert.deepEqual(await contents([join(dir, "ws-claude")]), ["claude only"]);
    assert.deepEqual(await contents([join(dir, "ws-both")]), ["agents beats claude"]);
  });
});

test("discoverContextFiles deduplicates canonical symlink aliases", async () => {
  await git(async (dir) => {
    const realDir = join(dir, "real");
    const linkDir = join(dir, "link");
    await put(join(realDir, "AGENTS.md"), "shared canonical rules");
    await symlink(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    const files = await discoverContextFiles({ globalDir: realDir, workspaces: [linkDir] });
    assert.equal(files.length, 1);
    assert.equal(files[0]?.content, "shared canonical rules");
    assert.equal(files[0]?.workspace, undefined);
    assert.equal((await discoverContextFiles({ workspaces: [realDir, linkDir] })).length, 1);
  });
});

test("discoverContextFiles handles git linked worktree shadowing without spawning git", async () => {
  await git(async (dir) => {
    const repo = join(dir, "repo");
    const commonGit = join(repo, ".git");
    const worktreeGitDir = join(commonGit, "worktrees", "feat");
    const worktree = join(repo, ".worktrees", "feat");
    await put(join(worktreeGitDir, "HEAD"), "ref: refs/heads/feat\n");
    await put(join(worktreeGitDir, "commondir"), "../..\n");
    await put(join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);
    await put(join(repo, "AGENTS.md"), "main repo context");
    await put(join(worktree, "AGENTS.md"), "worktree context");
    assert.deepEqual(
      (await discoverContextFiles({ workspaces: [worktree] })).map((f) => f.content),
      ["worktree context"],
    );
    await rm(join(worktree, "AGENTS.md"));
    assert.deepEqual(
      (await discoverContextFiles({ workspaces: [worktree] })).map((f) => f.content),
      ["main repo context"],
    );

    const sibling = join(dir, "sibling-feat");
    const siblingGitDir = join(commonGit, "worktrees", "sibling");
    await put(join(siblingGitDir, "HEAD"), "ref: refs/heads/sibling\n");
    await put(join(siblingGitDir, "commondir"), "../..\n");
    await put(join(sibling, ".git"), `gitdir: ${siblingGitDir}\n`);
    await put(join(sibling, "AGENTS.md"), "sibling worktree context");
    assert.deepEqual(
      (await discoverContextFiles({ workspaces: [sibling] })).map((f) => f.content),
      ["sibling worktree context"],
    );
  });
});

test("discoverContextFiles and agent-context attribute multiple workspaces cleanly", async () => {
  await git(async (dir) => {
    const globalDir = join(dir, "global");
    const wsA = join(dir, "mono", "pkg-a");
    const wsB = join(dir, "mono", "pkg-b");
    await put(join(globalDir, "AGENTS.md"), "global rules");
    await put(join(dir, "mono", "AGENTS.md"), "shared monorepo rules");
    await put(join(wsA, "AGENTS.md"), "rules for A");
    await put(join(wsB, "CLAUDE.md"), "rules for B");
    const files = await discoverContextFiles({ globalDir, workspaces: [wsA, wsB] });
    assert.equal(files.length, 4);
    assert.deepEqual(
      files.map((f) => f.workspace),
      [undefined, undefined, wsA, wsB],
    );
    const ext = createBaseExtension({ globalDir, userHomeDir: null, workspaces: [wsA, wsB] });
    const rendered = await sectionByKey(ext, "agent-context").render(
      promptInput(wsA, ["read"]),
      {} as never,
    );
    for (const path of [
      join(globalDir, "AGENTS.md"),
      join(dir, "mono", "AGENTS.md"),
      join(wsA, "AGENTS.md"),
      join(wsB, "CLAUDE.md"),
    ]) {
      assert.ok(rendered?.includes(`<context-file path="${path}"`), path);
    }
    assert.ok(rendered?.includes(`workspace="${wsA}"`));
    assert.ok(rendered?.includes(`workspace="${wsB}"`));
  });
});

test("createBaseExtension exposes sections in order and renders preamble, cwd, and context", async () => {
  await git(async (dir) => {
    await put(join(dir, "AGENTS.md"), "project rules");
    const extension = createBaseExtension({ userHomeDir: null, workspaces: [dir] });
    assert.equal(extension.name, "eevee.base");
    assert.deepEqual(
      (extension.sections ?? []).map((entry) => entry.key),
      ["preamble", "tools", "rules", "model", "cwd", "agent-context", "skills"],
    );
    const input = promptInput(dir, ["read", "bash"]);
    assert.equal(
      await sectionByKey(extension, "model").render(input, BACKGROUND_CONTEXT),
      undefined,
    );
    const preamble = await sectionByKey(extension, "preamble").render(input, {} as never);
    assert.ok(preamble?.includes("Eevee"));
    assert.equal(
      await sectionByKey(extension, "cwd").render(input, {} as never),
      dir.replace(/\\/g, "/"),
    );
    const agentContext = await sectionByKey(extension, "agent-context").render(input, {} as never);
    assert.ok(agentContext?.includes("project rules"));
    assert.equal(agentContext?.includes("workspace="), false);
  });
});

test("a dynamic workspaces getter switches discovered files on the next prompt render", async () => {
  await git(async (dir) => {
    const wsA = join(dir, "ws-a");
    const wsB = join(dir, "ws-b");
    await put(join(wsA, "AGENTS.md"), "rules from workspace A");
    await put(join(wsB, "AGENTS.md"), "rules from workspace B");
    await put(
      join(wsA, ".agents", "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: skill a\n---\n",
    );
    await put(
      join(wsB, ".agents", "skills", "beta", "SKILL.md"),
      "---\nname: beta\ndescription: skill b\n---\n",
    );
    let current = wsA;
    const extension = createBaseExtension({ userHomeDir: null, workspaces: () => [current] });
    const renderAll = async (ws: string) => {
      const input = promptInput(ws, ["read"]);
      return {
        context: await sectionByKey(extension, "agent-context").render(input, {} as never),
        skills: await sectionByKey(extension, "skills").render(input, {} as never),
      };
    };
    const a = await renderAll(wsA);
    assert.ok(a.context?.includes("workspace A") && !a.context?.includes("workspace B"));
    assert.ok(a.skills?.includes("<name>alpha</name>") && !a.skills?.includes("<name>beta</name>"));
    current = wsB;
    const b = await renderAll(wsB);
    assert.ok(b.context?.includes("workspace B") && !b.context?.includes("workspace A"));
    assert.ok(b.skills?.includes("<name>beta</name>") && !b.skills?.includes("<name>alpha</name>"));
  });
});

function dummyTool(name: string) {
  return defineTool({
    name,
    description: `Run ${name}`,
    parameters: obj({ input: str() }),
    execute: async () => ({ output: [{ type: "text" as const, text: "ok" }] }),
  });
}

test("withToolPromptMeta attaches metadata via WeakMap without mutating tools, merges, and renders only offered tools", () => {
  const frozen = Object.freeze(dummyTool("frozen_tool"));
  const ownKeysBefore = Reflect.ownKeys(frozen);
  const returned = withToolPromptMeta(frozen, {
    promptSnippet: "Original snippet",
    promptGuidelines: ["Rule one", "Rule two"],
  });
  assert.equal(returned, frozen);
  assert.deepEqual(Reflect.ownKeys(frozen), ownKeysBefore);
  assert.equal("promptSnippet" in frozen, false);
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

  const read = withToolPromptMeta(
    { name: "read", description: "read", parameters: {}, execute: async () => ({}) },
    { promptSnippet: "Read file contents", promptGuidelines: ["Use read before editing."] },
  );
  const edit = withToolPromptMeta(
    { name: "edit", description: "edit", parameters: {}, execute: async () => ({}) },
    { promptSnippet: "Edit files", promptGuidelines: ["Keep edit matches short."] },
  );
  assert.equal(renderToolsSection([read] as never), "- read: Read file contents");
  assert.equal(renderToolsSection([]), undefined);
  assert.ok(renderToolsSection([read, edit] as never)?.includes("- edit: Edit files"));
  const rulesText = renderRulesSection([read] as never);
  assert.ok(rulesText?.includes("- Use read before editing."));
  assert.equal(rulesText?.includes("Keep edit matches short."), false);
  assert.equal(renderRulesSection([]), undefined);
});

test("Router readonly and codemode tools produce structural tools/rules without false claims", () => {
  const toolsText = renderToolsSection(createReadonlyToolsExtension().tools ?? []);
  assert.ok(toolsText);
  assert.deepEqual(
    toolsText.split("\n").map((line) => line.split(":")[0]),
    ["- read", "- ls", "- find", "- grep"],
  );
  const rulesText = renderRulesSection(createReadonlyToolsExtension().tools ?? []);
  assert.ok(rulesText?.includes(".gitignore"));
  assert.equal(rulesText?.toLowerCase().includes("shows sizes"), false);
  assert.equal(rulesText?.toLowerCase().includes("entry kinds"), false);
  assert.equal(rulesText?.includes("Use bash for file operations"), false);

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
  assert.match(renderToolsSection(tools) ?? "", /^- codemode: /m);
  const rules = renderRulesSection(tools) ?? "";
  assert.match(rules, /codemode.*batch.*chain.*filter/i);
  assert.match(rules, /bash.*ls, rg, find/i);
  assert.doesNotMatch(rules, /api\(|nested ls|tools\.<name>/);
});

test("Worker coding tools + tasks + PowerShell produce structural wrapped tool metadata", async () => {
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
    assert.equal(
      resolveToolPromptMeta(bash, resolved.extensions)?.promptSnippet,
      "Execute bash commands, foreground or background",
    );
    const toolsText = renderToolsSection(resolved.tools, resolved.extensions) ?? "";
    for (const line of [
      "- bash: Execute bash commands, foreground or background",
      "- powershell: Execute PowerShell commands",
      "- tasks: List, read, or stop background tasks",
    ]) {
      assert.ok(
        toolsText.split("\n").some((entry) => entry.startsWith(line)),
        line,
      );
    }
    const rulesText = renderRulesSection(resolved.tools, undefined, resolved.extensions) ?? "";
    for (const token of ["/dev/null", "background: true", "$null", "sinceBytes"]) {
      assert.ok(rulesText.includes(token), token);
    }
    const directRules = renderRulesSection(resolved.tools) ?? "";
    assert.ok(directRules.includes("/dev/null") && directRules.includes("background: true"));
  } finally {
    await th.cleanup();
  }
});
