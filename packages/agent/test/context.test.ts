import assert from "node:assert/strict";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { bool, obj } from "@earendil-works/pi-schema";
import { discoverContext } from "../src/context/discovery.ts";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import {
  createBaseExtension,
  createCodingToolsExtension,
  createTasksExtension,
} from "../src/index.ts";
import { createTestHarness, promptInput, sectionByKey, withTempDir } from "./harness.ts";

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

const git = (fn: (dir: string) => Promise<void>) => withTempDir(fn, { gitBoundary: true });

test("discoverContext collects root-down and global-first files and deduplicates", async () => {
  await git(async (dir) => {
    const globalDir = join(dir, "global");
    const workspace = join(dir, "project", "nested");
    await put(join(globalDir, "AGENTS.md"), "global instructions");
    await put(join(dir, "AGENTS.md"), "outer instructions");
    await put(join(dir, "project", "AGENTS.md"), "inner instructions");
    const { contextFiles: files } = await discoverContext({
      userHomeDir: null,
      globalDir,
      workspaces: [workspace],
    });
    assert.deepEqual(
      files.map((f) => f.content),
      ["global instructions", "outer instructions", "inner instructions"],
    );
    const dedupeDir = join(dir, "ws");
    await put(join(dedupeDir, "AGENTS.md"), "only this");
    const { contextFiles: again } = await discoverContext({
      userHomeDir: null,
      globalDir: dedupeDir,
      workspaces: [dedupeDir],
    });
    assert.equal(again.filter((f) => f.content === "only this").length, 1);
    assert.equal(new Set(again.map((f) => f.content)).size, again.length);
  });
});

test("discoverContext enforces per-directory precedence and strips UTF-8 BOM", async () => {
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
        await discoverContext({
          userHomeDir: null,
          ...(global === undefined ? {} : { globalDir: global }),
          workspaces,
        })
      ).contextFiles.map((f) => f.content);
    assert.deepEqual(await contents([join(dir, "ws-override")], globalDir), [
      "global claude",
      "override wins",
    ]);
    assert.deepEqual(await contents([join(dir, "ws-claude")]), ["claude only"]);
    assert.deepEqual(await contents([join(dir, "ws-both")]), ["agents beats claude"]);
  });
});

test("discoverContext deduplicates canonical symlink aliases", async () => {
  await git(async (dir) => {
    const realDir = join(dir, "real");
    const linkDir = join(dir, "link");
    await put(join(realDir, "AGENTS.md"), "shared canonical rules");
    await symlink(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    const { contextFiles: files } = await discoverContext({
      userHomeDir: null,
      globalDir: realDir,
      workspaces: [linkDir],
    });
    assert.equal(files.length, 1);
    assert.equal(files[0]?.content, "shared canonical rules");
    assert.equal(files[0]?.workspace, undefined);
    assert.equal(
      (await discoverContext({ userHomeDir: null, workspaces: [realDir, linkDir] })).contextFiles
        .length,
      1,
    );
  });
});

test("discoverContext handles git linked worktree shadowing without spawning git", async () => {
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
      (await discoverContext({ userHomeDir: null, workspaces: [worktree] })).contextFiles.map(
        (f) => f.content,
      ),
      ["worktree context"],
    );
    await rm(join(worktree, "AGENTS.md"));
    assert.deepEqual(
      (await discoverContext({ userHomeDir: null, workspaces: [worktree] })).contextFiles.map(
        (f) => f.content,
      ),
      ["main repo context"],
    );

    const sibling = join(dir, "sibling-feat");
    const siblingGitDir = join(commonGit, "worktrees", "sibling");
    await put(join(siblingGitDir, "HEAD"), "ref: refs/heads/sibling\n");
    await put(join(siblingGitDir, "commondir"), "../..\n");
    await put(join(sibling, ".git"), `gitdir: ${siblingGitDir}\n`);
    await put(join(sibling, "AGENTS.md"), "sibling worktree context");
    assert.deepEqual(
      (await discoverContext({ userHomeDir: null, workspaces: [sibling] })).contextFiles.map(
        (f) => f.content,
      ),
      ["sibling worktree context"],
    );
  });
});

test("discoverContext attributes multiple workspaces cleanly", async () => {
  await git(async (dir) => {
    const globalDir = join(dir, "global");
    const wsA = join(dir, "mono", "pkg-a");
    const wsB = join(dir, "mono", "pkg-b");
    await put(join(globalDir, "AGENTS.md"), "global rules");
    await put(join(dir, "mono", "AGENTS.md"), "shared monorepo rules");
    await put(join(wsA, "AGENTS.md"), "rules for A");
    await put(join(wsB, "CLAUDE.md"), "rules for B");
    const { contextFiles: files } = await discoverContext({
      userHomeDir: null,
      globalDir,
      workspaces: [wsA, wsB],
    });
    assert.equal(files.length, 4);
    assert.deepEqual(
      files.map((f) => f.workspace),
      [undefined, undefined, wsA, wsB],
    );
  });
});

test("createBaseExtension renders preamble, cwd, and context", async () => {
  await git(async (dir) => {
    await put(join(dir, "AGENTS.md"), "project rules");
    const extension = createBaseExtension({ userHomeDir: null, workspaces: [dir] });
    const input = promptInput(dir, ["read", "bash"]);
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

test("the base prompt has no dynamic tool listing and keeps only fixed global rules", async () => {
  const extension = createBaseExtension({ workspaces: [] });
  const keys = (extension.sections ?? []).map((entry) => entry.key);
  assert.equal(keys.includes("tools"), false);
  assert.ok(keys.includes("rules"));
  const rulesSection = sectionByKey(extension, "rules");
  const render = (names: string[]) =>
    rulesSection.render(promptInput(undefined, names), {} as never);
  assert.equal(await render([]), undefined);
  const rules = await render(["read", "bash"]);
  assert.equal(
    rules,
    [
      "- bash can list and search files (ls, rg, find).",
      "- Show file paths clearly when working with files",
    ].join("\n"),
  );
  assert.doesNotMatch(rules ?? "", /- read:/);
  assert.doesNotMatch(rules ?? "", /Use read rather than cat/);
});

test("the prompt offers shell search guidance only without dedicated search tools", async () => {
  const extension = createBaseExtension({ workspaces: [] });
  const rulesSection = sectionByKey(extension, "rules");
  const rules = async (...names: string[]) =>
    (await rulesSection.render(promptInput(undefined, names), {} as never)) ?? "";
  const bashRules = await rules("bash", "powershell");
  assert.match(bashRules, /bash can list and search/);
  assert.doesNotMatch(bashRules, /powershell can list and search/);
  assert.match(bashRules, /Show file paths clearly/);
  assert.match(await rules("powershell"), /powershell can list and search/);
  for (const tool of ["grep", "find", "ls"]) {
    assert.doesNotMatch(await rules("bash", tool), /can list and search/);
  }
});

test("extension tools carry their guidance in their native descriptions", async () => {
  const base = createBaseExtension({ workspaces: [] });
  const th = await createTestHarness({
    extensions: [
      base,
      createCodemodeExtension(),
      createCodingToolsExtension({ powerShell: true }),
      createTasksExtension(),
    ],
  });
  try {
    const conversation = await th.createConversation();
    const resolved = await conversation.agent(BACKGROUND_CONTEXT);
    const description = (name: string) =>
      resolved.tools.find((tool) => tool.name === name)?.description ?? "";
    for (const name of ["bash", "powershell", "tasks", "codemode"]) {
      assert.ok(description(name).length > 0, `${name} has a description`);
    }
    assert.match(description("read"), /Use read rather than cat/);
    assert.match(description("edit"), /multiple disjoint edits/);
    assert.match(description("bash"), /POSIX shell/);
    assert.match(description("bash"), /async: true/);
    assert.match(description("powershell"), /PowerShell syntax/);
    assert.match(description("tasks"), /Never poll tasks/);
    assert.match(description("codemode"), /batch independent calls/i);
    const rules = await sectionByKey(base, "rules").render(
      {
        conversationId: conversation.id,
        agent: resolved,
        env: undefined,
        shown: {},
        read: th.harness,
      },
      BACKGROUND_CONTEXT,
    );
    assert.ok(rules?.includes("Show file paths clearly"));
    assert.equal(rules?.includes("- bash:"), false);
    assert.equal(rules?.includes("POSIX shell"), false);
    assert.equal(rules?.includes("PowerShell syntax"), false);
    assert.equal(rules?.includes("Never poll tasks"), false);
    assert.equal(rules?.match(/async: true/g), null);
  } finally {
    await th.cleanup();
  }
});

test("codemode description matches actual callable script tools rather than all offered tools", async () => {
  const stubTool = (name: string, callers: readonly ("model" | "tools")[] | undefined) =>
    defineTool({
      name,
      description: `${name} test tool`,
      parameters: obj({}),
      structuredOutputSchema: obj({ ok: bool() }),
      ...(callers === undefined ? {} : { callers: [...callers] }),
      execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
    });
  const filtered = defineExtension({
    name: "test.codemode-callers",
    tools: [
      stubTool("model_only_tool", ["model"]),
      stubTool("nested_only_tool", ["tools"]),
      stubTool("shared_tool", undefined),
      { ...stubTool("deferred_tool", undefined), deferred: true },
      {
        ...stubTool("library__search", ["tools"]),
        namespace: { name: "library", description: "Documents." },
      },
      defineTool({
        name: "text_tool",
        description: "Plain text.",
        parameters: obj({}),
        execute: async () => ({ output: [] }),
      }),
    ],
  });
  const th = await createTestHarness({
    extensions: [createCodemodeExtension(), filtered],
  });
  try {
    const conversation = await th.createConversation();
    const agent = await conversation.agent(BACKGROUND_CONTEXT);
    assert.ok(agent.tools.some((tool) => tool.name === "model_only_tool"));
    assert.ok(!agent.callable.some((tool) => tool.name === "model_only_tool"));
    assert.ok(!agent.tools.some((tool) => tool.name === "nested_only_tool"));
    assert.ok(agent.callable.some((tool) => tool.name === "nested_only_tool"));

    const codemodeTool = agent.tools.find((tool) => tool.name === "codemode");
    assert.ok(codemodeTool);
    const description = codemodeTool.description;
    assert.ok(!description.includes("the tools you are offered"), description);
    assert.match(description, /not every tool offered/i);
    assert.ok(description.includes("`codemode` section"), description);
    assert.match(description, /api\(/);
    assert.match(description, /await tools\.<name>\(args\)/);
    assert.match(description, /plain JavaScript without Node or browser APIs/);
    assert.match(description, /batch independent calls/i);
    assert.match(description, /Default timeout: 30s/);
    assert.equal(description.match(/\/\/ @options:/g)?.length, 1, description);

    const cmSection = agent.sections.find((section) => section.key === "codemode");
    assert.ok(cmSection);
    const sectionText = await cmSection.render(
      {
        conversationId: conversation.id,
        agent,
        env: undefined,
        shown: {},
        read: th.harness,
      },
      BACKGROUND_CONTEXT,
    );
    assert.ok(sectionText?.includes("nested_only_tool"), sectionText);
    assert.ok(!sectionText?.includes("model_only_tool"), sectionText);
    assert.ok(sectionText?.includes("shared_tool"), sectionText);
    assert.match(sectionText ?? "", /Tools scripts can call: .*text_tool/);
    assert.doesNotMatch(
      sectionText ?? "",
      /the tools you are offered|deferred_tool|library__search/,
    );
    assert.match(sectionText ?? "", /library: Documents\./);
  } finally {
    await th.cleanup();
  }
});
