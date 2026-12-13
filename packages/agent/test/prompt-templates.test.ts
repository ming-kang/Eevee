import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  discoverPromptTemplates,
  expandPromptTemplate,
  substitutePromptArgs,
} from "../src/context/prompt-templates.ts";
import { withTempDir } from "./harness.ts";

test("discovers project and global templates with metadata and ignores reserved names", async () => {
  await withTempDir(async (home) => {
    const global = join(home, "prompts");
    const workspace = join(home, "project");
    const local = join(workspace, ".agents", "prompts");
    const preferred = join(workspace, ".eevee", "prompts");
    await Promise.all([global, local, preferred].map((dir) => mkdir(dir, { recursive: true })));
    await Promise.all([
      writeFile(join(global, "compact.md"), "Not a command override"),
      writeFile(join(global, "review.md"), "Global review"),
      writeFile(join(global, "check.md"), "Global check"),
      writeFile(
        join(local, "plan.md"),
        `---\r\ndescription: Plan work\r\nargument-hint: '[scope]'\r\n---\r\nPlan \${1:-today}`,
      ),
      writeFile(join(preferred, "review.md"), "Review $1"),
    ]);
    const workspaces = [workspace];
    assert.deepEqual(await discoverPromptTemplates(home, workspaces), [
      { name: "check", description: "Global check", body: "Global check" },
      {
        name: "plan",
        description: "Plan work",
        argumentHint: "[scope]",
        body: `Plan \${1:-today}`,
      },
      { name: "review", description: "Review $1", body: "Review $1" },
    ]);
    assert.equal(
      await expandPromptTemplate(home, workspaces, '/review "API contract"'),
      "Review API contract",
    );
    assert.equal(await expandPromptTemplate(home, workspaces, "/plan"), "Plan today");
    assert.equal(await expandPromptTemplate(home, workspaces, "/skill:review"), "/skill:review");
  });
});

test("substitutes numbered, rest, and default arguments once, honoring quoted arguments", () => {
  assert.equal(
    substitutePromptArgs(`$1 | $2 | $@ | \${3:-none}`, '"hello world" $1'),
    "hello world | $1 | hello world $1 | none",
  );
  assert.equal(substitutePromptArgs(`\${1:-fallback} / $1`, ""), "fallback / ");
});
