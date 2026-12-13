import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  discoverContext,
  discoverSkills,
  discoverSkillsWithDiagnostics,
  parseSkillFrontmatter,
  stripSkillFrontmatter,
} from "../src/context/index.ts";
import { withTempDir } from "./harness.ts";

const git = (fn: (dir: string) => Promise<void>) => withTempDir(fn, { gitBoundary: true });

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function putSkill(root: string, name: string, frontmatter: string): Promise<string> {
  const path = join(root, name, "SKILL.md");
  await put(path, `---\n${frontmatter}\n---\nbody\n`);
  return path;
}

test("discoverSkillsWithDiagnostics scans only userHomeDir/.agents/skills and workspace .agents/skills", async () => {
  await git(async (dir) => {
    const userHomeDir = join(dir, "home");
    const globalDir = join(dir, "eevee-global");
    const workspace = join(dir, "ws");
    await putSkill(
      join(userHomeDir, ".agents", "skills"),
      "home-skill",
      "name: home-skill\ndescription: Global home skill",
    );
    await putSkill(
      join(workspace, ".agents", "skills"),
      "ws-skill",
      "name: ws-skill\ndescription: Workspace skill",
    );
    await putSkill(
      join(globalDir, "skills"),
      "ignored-global-skills",
      "name: ignored-global-skills\ndescription: Should not be scanned",
    );
    await putSkill(
      join(globalDir, ".agents", "skills"),
      "ignored-global-agents",
      "name: ignored-global-agents\ndescription: Should not be scanned",
    );
    await putSkill(
      join(workspace, ".pi", "skills"),
      "ignored-pi",
      "name: ignored-pi\ndescription: Should not be scanned",
    );

    const { skills, diagnostics } = await discoverSkillsWithDiagnostics({
      globalDir,
      userHomeDir,
      workspaces: [workspace],
    });
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(
      skills.map((s) => ({
        name: s.name,
        source: s.source,
        baseDir: s.baseDir,
        workspace: s.workspace,
      })),
      [
        {
          name: "ws-skill",
          source: "workspace",
          baseDir: join(workspace, ".agents", "skills", "ws-skill"),
          workspace,
        },
        {
          name: "home-skill",
          source: "global",
          baseDir: join(userHomeDir, ".agents", "skills", "home-skill"),
          workspace: undefined,
        },
      ],
    );
    assert.deepEqual(
      (await discoverSkills({ globalDir, userHomeDir: null, workspaces: [workspace] })).map(
        (s) => s.name,
      ),
      ["ws-skill"],
    );
  });
});

test("discoverSkillsWithDiagnostics walks ancestors up to git repo root and categorizes $HOME separately", async () => {
  await git(async (dir) => {
    const repo = join(dir, "git-case", "repo");
    const nested = join(repo, "apps", "web");
    await put(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    await putSkill(
      join(dir, "git-case", ".agents", "skills"),
      "outside-repo",
      "name: outside-repo\ndescription: Above git root",
    );
    await putSkill(
      join(repo, ".agents", "skills"),
      "repo-skill",
      "name: repo-skill\ndescription: At git root",
    );
    await putSkill(
      join(nested, ".agents", "skills"),
      "app-skill",
      "name: app-skill\ndescription: At nested workspace",
    );
    assert.deepEqual(
      (await discoverSkills({ userHomeDir: null, workspaces: [nested] })).map((s) => s.name),
      ["app-skill", "repo-skill"],
    );

    const homeDir = join(dir, "home-case", "user-home");
    const nonGitWs = join(homeDir, "scratch");
    await putSkill(
      join(homeDir, ".agents", "skills"),
      "global-helper",
      "name: global-helper\ndescription: Global under home",
    );
    await putSkill(
      join(nonGitWs, ".agents", "skills"),
      "local-helper",
      "name: local-helper\ndescription: Local non-git",
    );
    assert.deepEqual(
      (await discoverSkills({ userHomeDir: homeDir, workspaces: [nonGitWs] })).map((s) => ({
        name: s.name,
        source: s.source,
      })),
      [
        { name: "local-helper", source: "workspace" },
        { name: "global-helper", source: "global" },
      ],
    );
  });
});

test("discoverSkillsWithDiagnostics handles recursive layout, ignore files, hidden dirs, node_modules, and symlinks", async () => {
  await git(async (dir) => {
    const root = join(dir, ".agents", "skills");
    await put(
      join(root, "root-skill.md"),
      "---\ndescription: Direct root markdown skill\n---\nroot body\n",
    );
    await put(
      join(root, ".gitignore"),
      "gitignored/\n*.draft.md\nnegated/*.md\n!negated/kept.md\n",
    );
    await put(join(root, ".ignore"), "ignored-by-ignore/\n");
    await put(join(root, ".fdignore"), "ignored-by-fd/\n");
    await put(
      join(root, "wip.draft.md"),
      "---\nname: wip-draft\ndescription: Should be ignored\n---\n",
    );
    await put(
      join(root, "category", "README.md"),
      "---\nname: category-readme\ndescription: Non-root md must be ignored\n---\n",
    );
    await put(
      join(root, "category", "nested-skill", "SKILL.md"),
      "---\nname: nested-skill\ndescription: Nested skill root\n---\n",
    );
    await put(
      join(root, "category", "nested-skill", "references", "sub", "SKILL.md"),
      "---\nname: unreachable-child\ndescription: Must not recurse past SKILL.md\n---\n",
    );
    await putSkill(
      join(root, ".hidden-dir", "skills"),
      "secret",
      "name: hidden-skill\ndescription: Hidden dir must be skipped",
    );
    await putSkill(
      join(root, "node_modules", "skills"),
      "pkg",
      "name: nm-skill\ndescription: node_modules must be skipped",
    );
    await putSkill(
      join(root, "gitignored", "skills"),
      "s",
      "name: gitignored-skill\ndescription: gitignored",
    );
    await putSkill(
      join(root, "ignored-by-ignore", "skills"),
      "s",
      "name: dotignore-skill\ndescription: dotignore",
    );
    await putSkill(
      join(root, "ignored-by-fd", "skills"),
      "s",
      "name: fdignore-skill\ndescription: fdignore",
    );
    await putSkill(
      join(root, "negated", "skills"),
      "kept",
      "name: kept\ndescription: Negated sub-rule still recurses",
    );

    const externalSkill = join(dir, "external-skill");
    await put(
      join(externalSkill, "SKILL.md"),
      "---\nname: linked-skill\ndescription: Loaded via symlink\n---\n",
    );
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await symlink(externalSkill, join(root, "linked-skill"), linkType);
    await symlink(externalSkill, join(root, "linked-skill-dup"), linkType);
    await symlink(root, join(root, "category", "cycle"), linkType);

    const { skills, diagnostics } = await discoverSkillsWithDiagnostics({
      userHomeDir: null,
      workspaces: [dir],
    });
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(skills.map((s) => s.name).sort(), [
      "kept",
      "linked-skill",
      "nested-skill",
      "root-skill",
    ]);
  });
});

test("discoverSkillsWithDiagnostics resolves collisions by priority and emits collision diagnostics", async () => {
  await git(async (dir) => {
    const userHomeDir = join(dir, "home");
    const repo = join(dir, "repo");
    const nested = join(repo, "sub");
    const nestedPath = await putSkill(
      join(nested, ".agents", "skills"),
      "shared",
      "name: shared\ndescription: nested wins",
    );
    const repoPath = await putSkill(
      join(repo, ".agents", "skills"),
      "shared",
      "name: shared\ndescription: outer repo",
    );
    const globalPath = await putSkill(
      join(userHomeDir, ".agents", "skills"),
      "shared",
      "name: shared\ndescription: global",
    );

    const context = await discoverContext({ userHomeDir, workspaces: [nested] });
    assert.equal(context.skills.length, 1);
    assert.equal(context.skills[0]?.description, "nested wins");
    assert.equal(context.skills[0]?.source, "workspace");
    assert.equal(context.skillDiagnostics.length, 2);
    assert.ok(context.skillDiagnostics.every((d) => d.type === "collision"));
    assert.equal(context.skillDiagnostics[0]?.path, repoPath);
    assert.ok(context.skillDiagnostics[0]?.message.includes(nestedPath));
    assert.ok(context.skillDiagnostics[0]?.message.includes(repoPath));
    assert.equal(context.skillDiagnostics[1]?.path, globalPath);
    assert.ok(context.skillDiagnostics[1]?.message.includes(nestedPath));
    assert.ok(context.skillDiagnostics[1]?.message.includes(globalPath));
  });
});

test("full YAML frontmatter parsing, stripSkillFrontmatter, and validation diagnostics", async () => {
  const folded =
    "\uFEFF---\r\nname: pdf-tool\r\ndescription: >\r\n  Extract tables and\r\n  text from PDFs.\r\ndisable-model-invocation: true\r\n---\r\n\r\n# PDF Guide\r\nUse pdf.py.\r\n";
  assert.deepEqual(parseSkillFrontmatter(folded), {
    name: "pdf-tool",
    description: "Extract tables and text from PDFs.",
    disableModelInvocation: true,
  });
  assert.equal(stripSkillFrontmatter(folded).trim(), "# PDF Guide\nUse pdf.py.");
  assert.deepEqual(parseSkillFrontmatter("no frontmatter"), {});
  const literal = '---\nname: "quoted-skill"\ndescription: |\n  Line one\n  Line two\n---\nBody\n';
  assert.deepEqual(parseSkillFrontmatter(literal), {
    name: "quoted-skill",
    description: "Line one\nLine two",
  });
  assert.equal(stripSkillFrontmatter("plain body"), "plain body");

  await git(async (dir) => {
    const root = join(dir, ".agents", "skills");
    await putSkill(root, "missing-desc", "name: missing-desc");
    await put(
      join(root, "bad-yaml", "SKILL.md"),
      "---\nname: bad-yaml\ndescription: [unclosed\n---\nbody\n",
    );
    await putSkill(root, "long-desc", `name: long-desc\ndescription: ${"x".repeat(1025)}`);
    await putSkill(root, "Bad--Name_1", "description: Fallback to invalid directory name");
    await putSkill(root, "-edge-", "name: -edge-\ndescription: Leading and trailing hyphens");
    await putSkill(root, "a".repeat(65), `name: ${"a".repeat(65)}\ndescription: Too long name`);

    const { skills, diagnostics } = await discoverSkillsWithDiagnostics({
      userHomeDir: null,
      workspaces: [dir],
    });
    assert.equal(
      skills.some((s) => s.name === "missing-desc" || s.name === "bad-yaml"),
      false,
    );
    for (const name of ["long-desc", "Bad--Name_1", "-edge-", "a".repeat(65)]) {
      assert.ok(
        skills.some((s) => s.name === name),
        name,
      );
    }
    const missingErr = diagnostics.find(
      (d) => d.type === "error" && d.path.endsWith(join("missing-desc", "SKILL.md")),
    );
    assert.equal(missingErr?.message, "description is required");
    assert.ok(
      diagnostics.some((d) => d.type === "error" && d.path.endsWith(join("bad-yaml", "SKILL.md"))),
    );
    assert.ok(diagnostics.some((d) => d.type === "warning" && d.skillName === "long-desc"));
    assert.ok(
      diagnostics.filter((d) => d.type === "warning" && d.skillName === "Bad--Name_1").length >= 2,
    );
    assert.ok(diagnostics.some((d) => d.type === "warning" && d.skillName === "-edge-"));
    assert.ok(diagnostics.some((d) => d.type === "warning" && d.skillName === "a".repeat(65)));
  });
});
