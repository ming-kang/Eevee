import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  createBaseExtension,
  discoverSkills,
  expandSkillReferences,
  resolveSkillTriggerMode,
  type SkillInfo,
  type SkillPolicyMap,
} from "../src/context/index.ts";
import { promptInput, sectionByKey, withTempDir } from "./harness.ts";

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function putSkill(
  root: string,
  name: string,
  frontmatter: string,
  body = "body\n",
): Promise<string> {
  const path = join(root, name, "SKILL.md");
  await put(path, `---\n${frontmatter}\n---\n${body}`);
  return path;
}

test("resolveSkillTriggerMode and base-extension <available_skills> apply 3-mode policy and reader capability", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, ".agents", "skills");
    await putSkill(root, "model-default", "name: model-default\ndescription: Default model skill");
    await putSkill(
      root,
      "user-default",
      "name: user-default\ndescription: Default user-only skill\ndisable-model-invocation: true",
    );
    await putSkill(root, "to-disable", "name: to-disable\ndescription: Will be disabled by policy");

    const skills = await discoverSkills({ userHomeDir: null, workspaces: [dir] });
    const byName = new Map(skills.map((s) => [s.name, s]));
    const modelSkill = byName.get("model-default");
    const userSkill = byName.get("user-default");
    const disabledSkill = byName.get("to-disable");
    assert.ok(modelSkill && userSkill && disabledSkill);
    assert.equal(resolveSkillTriggerMode(modelSkill), "model");
    assert.equal(resolveSkillTriggerMode(userSkill), "user");

    let policy: SkillPolicyMap | undefined = {
      "user-default": "model",
      "model-default": "user",
      "to-disable": "disabled",
    };
    assert.equal(resolveSkillTriggerMode(userSkill, policy), "model");
    assert.equal(resolveSkillTriggerMode(modelSkill, policy), "user");
    assert.equal(resolveSkillTriggerMode(disabledSkill, policy), "disabled");

    const extension = createBaseExtension({
      userHomeDir: null,
      workspaces: [dir],
      skillPolicy: () => policy,
    });
    const section = sectionByKey(extension, "skills");
    assert.equal(await section.render(promptInput(dir, ["write"]), {} as never), undefined);

    const rendered1 = await section.render(promptInput(dir), {} as never);
    assert.ok(rendered1?.includes("<available_skills>"));
    assert.ok(rendered1?.includes("<name>user-default</name>"));
    assert.equal(rendered1?.includes("<name>model-default</name>"), false);
    assert.equal(rendered1?.includes("<name>to-disable</name>"), false);
    assert.ok(
      (await section.render(promptInput(dir, ["bash"]), {} as never))?.includes(
        "<available_skills>",
      ),
    );

    policy = { "model-default": "model", "user-default": "disabled" };
    const rendered2 = await section.render(promptInput(dir), {} as never);
    assert.ok(rendered2?.includes("<name>model-default</name>"));
    assert.ok(rendered2?.includes("<name>to-disable</name>"));
    assert.equal(rendered2?.includes("<name>user-default</name>"), false);
  });
});

test("expandSkillReferences handles leading prefixes, multiple skills, prose, code spans, boundaries, and blocked skills", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, ".agents", "skills");
    const pdfPath = await putSkill(
      root,
      "pdf",
      "name: pdf\ndescription: PDF basics",
      "\n# PDF\nRun scripts/parse.py\n",
    );
    const pdfBaseDir = join(root, "pdf");
    const pdfExtractPath = await putSkill(
      root,
      "pdf-extract",
      "name: pdf-extract\ndescription: Extract PDF tables",
      "Use table mode.\n",
    );
    const manualPath = await putSkill(
      root,
      "manual",
      "name: manual\ndescription: Manual only\ndisable-model-invocation: true",
      "Manual steps.\n",
    );
    await putSkill(
      root,
      "blocked",
      "name: blocked\ndescription: Disabled skill",
      "Should never appear.\n",
    );

    const skills = await discoverSkills({ userHomeDir: null, workspaces: [dir] });
    const policy: SkillPolicyMap = { blocked: "disabled" };
    const expand = (text: string) => expandSkillReferences(text, skills, { policy });
    const names = (result: Awaited<ReturnType<typeof expand>>) => result.invoked.map((i) => i.name);

    const leading = await expand("/skill:pdf extract page 1");
    assert.equal(
      leading.text,
      `<skill name="pdf" location="${pdfPath}">\nReferences are relative to ${pdfBaseDir}.\n\n# PDF\nRun scripts/parse.py\n</skill>\n\nextract page 1`,
    );
    assert.deepEqual(leading.invoked, [{ name: "pdf", path: pdfPath, mode: "model" }]);
    assert.deepEqual([leading.blocked, leading.errors], [[], []]);

    const solo = await expand("/skill:pdf");
    assert.equal(
      solo.text,
      `<skill name="pdf" location="${pdfPath}">\nReferences are relative to ${pdfBaseDir}.\n\n# PDF\nRun scripts/parse.py\n</skill>`,
    );

    const multiLead = await expand("/skill:pdf-extract /skill:manual inspect doc");
    assert.deepEqual(multiLead.invoked, [
      { name: "pdf-extract", path: pdfExtractPath, mode: "model" },
      { name: "manual", path: manualPath, mode: "user" },
    ]);
    assert.ok(multiLead.text.startsWith('<skill name="pdf-extract"'));
    assert.ok(multiLead.text.includes('<skill name="manual"'));
    assert.ok(multiLead.text.endsWith("</skill>\n\ninspect doc"));
    assert.equal(multiLead.text.includes("/skill:"), false);

    const prose = await expand("Please run /skill:pdf and then /skill:manual carefully.");
    assert.deepEqual(names(prose), ["pdf", "manual"]);
    assert.ok(
      prose.text.endsWith("</skill>\n\nPlease run /skill:pdf and then /skill:manual carefully."),
    );
    const mixedProse = await expand("/skill:pdf and then /skill:manual finish");
    assert.ok(mixedProse.text.endsWith("</skill>\n\n/skill:pdf and then /skill:manual finish"));

    const codeOnly = await expand(
      [
        "Literal `/skill:pdf` in inline code.",
        "Double ``/skill:manual`` in inline code.",
        "```md",
        "/skill:pdf",
        "```",
        "~~~",
        "/skill:manual",
        "~~~",
      ].join("\n"),
    );
    assert.deepEqual(codeOnly.invoked, []);
    assert.equal(codeOnly.text.includes("<skill "), false);
    assert.deepEqual(names(await expand("Ignore `/skill:manual` and run /skill:pdf on it.")), [
      "pdf",
    ]);
    assert.deepEqual(
      names(
        await expand(
          "Look at src/skill:pdf ./skill:pdf https://x.dev/skill:pdf /skill:pdf-other /skill:pdf2 /skill:pdf/sub",
        ),
      ),
      [],
    );
    assert.deepEqual(names(await expand("请用/skill:pdf处理这个文件。")), ["pdf"]);

    const repeated = await expand("/skill:pdf and /skill:pdf again");
    assert.equal(repeated.invoked.length, 1);
    assert.equal(repeated.text.split('<skill name="pdf"').length - 1, 1);

    const disabledOnly = await expand("/skill:blocked run now");
    assert.deepEqual(disabledOnly.invoked, []);
    assert.deepEqual(disabledOnly.blocked, [
      { name: "blocked", reason: 'Skill "blocked" is disabled' },
    ]);
    assert.equal(disabledOnly.text, "/skill:blocked run now");

    const mixedBlocked = await expand("/skill:pdf /skill:blocked run");
    assert.deepEqual(names(mixedBlocked), ["pdf"]);
    assert.deepEqual(mixedBlocked.blocked, [
      { name: "blocked", reason: 'Skill "blocked" is disabled' },
    ]);
    assert.ok(mixedBlocked.text.endsWith("</skill>\n\n/skill:blocked run"));

    const missingSkill: SkillInfo = {
      name: "ghost",
      description: "Missing on disk",
      path: join(dir, "missing", "SKILL.md"),
      baseDir: join(dir, "missing"),
      source: "workspace",
      disableModelInvocation: false,
    };
    const readErr = await expandSkillReferences("/skill:ghost", [missingSkill]);
    assert.deepEqual(readErr.invoked, []);
    assert.equal(readErr.errors.length, 1);
    assert.equal(readErr.errors[0]?.name, "ghost");
  });
});
