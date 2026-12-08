import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { errorMessage, isRecord } from "../shared/guards.ts";
import { createIgnoreRule, type IgnoreRule, isIgnoredByRules } from "../shared/ignore.ts";
import { stripBom } from "../shared/json.ts";
import {
  canonicalizePath,
  type PromptContextOptions,
  pathKey,
  pathsEqual,
  type ResolvedWorkspace,
  readTextFile,
  resolveWorkspaces,
  statTarget,
} from "./git-worktree.ts";

export const SKILL_FILE = "SKILL.md";
export const AGENTS_SKILLS_DIR = ".agents/skills";

const IGNORE_FILENAMES = [".gitignore", ".ignore", ".fdignore"] as const;
const MAX_SKILL_NAME_LENGTH = 64;
const MAX_SKILL_DESCRIPTION_LENGTH = 1024;
const SKILL_NAME_RE = /^[a-z0-9-]+$/;

export type SkillInfo = {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly baseDir: string;
  readonly source: "global" | "workspace";
  readonly disableModelInvocation: boolean;
  readonly workspace?: string;
};

export type SkillDiagnostic = {
  readonly type: "warning" | "collision" | "error";
  readonly message: string;
  readonly path: string;
  readonly skillName?: string;
};

export type SkillTriggerMode = "model" | "user" | "disabled";

export type SkillPolicyMap = Readonly<Record<string, SkillTriggerMode>>;

type ExtractedFrontmatter = {
  readonly hasFrontmatter: boolean;
  readonly yamlText: string;
  readonly body: string;
};

function extractSkillFrontmatter(text: string): ExtractedFrontmatter {
  const normalized = stripBom(text).replace(/\r\n/g, "\n");
  const match = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n([\s\S]*))?$/.exec(normalized);
  if (match === null) {
    return { hasFrontmatter: false, yamlText: "", body: normalized };
  }
  return {
    hasFrontmatter: true,
    yamlText: match[1] ?? "",
    body: match[2] ?? "",
  };
}

export function stripSkillFrontmatter(content: string): string {
  return extractSkillFrontmatter(content).body;
}

type ParsedSkillFrontmatter = {
  readonly name?: string;
  readonly description?: string;
  readonly disableModelInvocation?: boolean;
};

type ParsedSkillDocument = {
  readonly frontmatter: ParsedSkillFrontmatter;
  readonly error?: string;
};

function parseSkillDocument(text: string): ParsedSkillDocument {
  const { hasFrontmatter, yamlText } = extractSkillFrontmatter(text);
  if (!hasFrontmatter) return { frontmatter: {} };

  let parsed: unknown;
  try {
    parsed = parseYaml(yamlText, { logLevel: "silent" });
  } catch (error) {
    return {
      frontmatter: {},
      error: errorMessage(error),
    };
  }

  if (parsed === null || parsed === undefined) return { frontmatter: {} };
  if (!isRecord(parsed)) {
    return { frontmatter: {}, error: "Skill frontmatter must be a YAML object" };
  }

  const rawName = parsed.name;
  const rawDescription = parsed.description;
  const rawDisableModelInvocation = parsed["disable-model-invocation"];

  const name = typeof rawName === "string" && rawName.trim() !== "" ? rawName.trim() : undefined;
  const description =
    typeof rawDescription === "string" && rawDescription.trim() !== ""
      ? rawDescription.trim()
      : undefined;
  const disableModelInvocation =
    typeof rawDisableModelInvocation === "boolean" ? rawDisableModelInvocation : undefined;

  return {
    frontmatter: {
      ...(name === undefined ? {} : { name }),
      ...(description === undefined ? {} : { description }),
      ...(disableModelInvocation === undefined ? {} : { disableModelInvocation }),
    },
  };
}

export function parseSkillFrontmatter(text: string): {
  name?: string;
  description?: string;
  disableModelInvocation?: boolean;
} {
  return { ...parseSkillDocument(text).frontmatter };
}

export function resolveSkillTriggerMode(
  skill: SkillInfo,
  policy?: SkillPolicyMap,
): SkillTriggerMode {
  const configured =
    policy !== undefined && Object.hasOwn(policy, skill.name) ? policy[skill.name] : undefined;
  if (configured !== undefined) return configured;
  return skill.disableModelInvocation ? "user" : "model";
}

async function readIgnoreRules(
  dir: string,
  base: string,
  presentNames: ReadonlySet<string>,
): Promise<IgnoreRule[]> {
  const existing = IGNORE_FILENAMES.filter((filename) => presentNames.has(filename));
  if (existing.length === 0) return [];
  const contents = await Promise.all(existing.map((filename) => readTextFile(join(dir, filename))));
  const rules: IgnoreRule[] = [];
  for (const raw of contents) {
    if (raw === undefined || raw.trim() === "") continue;
    rules.push(createIgnoreRule(base, raw));
  }
  return rules;
}

function skillAncestorsForWorkspace(workspace: ResolvedWorkspace): string[] {
  const repoDir = workspace.gitPaths?.repoDir;
  const chain: string[] = [];
  for (let index = workspace.rootToLeafAncestors.length - 1; index >= 0; index--) {
    const dir = workspace.rootToLeafAncestors[index];
    if (dir === undefined) continue;
    chain.push(dir);
    if (repoDir !== undefined && pathsEqual(dir, repoDir)) break;
  }
  return chain;
}

function validateSkillName(name: string, filePath: string, diagnostics: SkillDiagnostic[]): void {
  if (name.length > MAX_SKILL_NAME_LENGTH) {
    diagnostics.push({
      type: "warning",
      message: `Skill name "${name}" exceeds ${MAX_SKILL_NAME_LENGTH} characters (${name.length})`,
      path: filePath,
      skillName: name,
    });
  }
  if (!SKILL_NAME_RE.test(name)) {
    diagnostics.push({
      type: "warning",
      message: `Skill name "${name}" contains invalid characters (must match /^[a-z0-9-]+$/)`,
      path: filePath,
      skillName: name,
    });
  }
  if (name.startsWith("-") || name.endsWith("-")) {
    diagnostics.push({
      type: "warning",
      message: `Skill name "${name}" must not start or end with a hyphen`,
      path: filePath,
      skillName: name,
    });
  }
  if (name.includes("--")) {
    diagnostics.push({
      type: "warning",
      message: `Skill name "${name}" must not contain consecutive hyphens`,
      path: filePath,
      skillName: name,
    });
  }
}

type SkillCollectionState = {
  readonly skills: SkillInfo[];
  readonly skillsByName: Map<string, SkillInfo>;
  readonly seenFiles: Set<string>;
  readonly diagnostics: SkillDiagnostic[];
};

async function loadSkillFile(
  filePath: string,
  source: "global" | "workspace",
  workspace: string | undefined,
  state: SkillCollectionState,
): Promise<void> {
  const canonicalFileKey = pathKey(await canonicalizePath(filePath));
  if (state.seenFiles.has(canonicalFileKey)) return;
  state.seenFiles.add(canonicalFileKey);

  const text = await readTextFile(filePath);
  if (text === undefined) return;

  const fallbackName =
    basename(filePath) === SKILL_FILE ? basename(dirname(filePath)) : basename(filePath, ".md");
  const parsed = parseSkillDocument(text);
  if (parsed.error !== undefined) {
    state.diagnostics.push({
      type: "error",
      message: parsed.error,
      path: filePath,
      skillName: fallbackName,
    });
    return;
  }

  const name = parsed.frontmatter.name ?? fallbackName;
  const description = parsed.frontmatter.description;
  if (description === undefined || description === "") {
    state.diagnostics.push({
      type: "error",
      message: "description is required",
      path: filePath,
      skillName: name,
    });
    return;
  }

  validateSkillName(name, filePath, state.diagnostics);
  if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
    state.diagnostics.push({
      type: "warning",
      message: `Skill description exceeds ${MAX_SKILL_DESCRIPTION_LENGTH} characters (${description.length})`,
      path: filePath,
      skillName: name,
    });
  }

  const existing = state.skillsByName.get(name);
  if (existing !== undefined) {
    state.diagnostics.push({
      type: "collision",
      message: `Skill name "${name}" collision: "${filePath}" shadowed by "${existing.path}"`,
      path: filePath,
      skillName: name,
    });
    return;
  }

  const skill: SkillInfo = {
    name,
    description,
    path: filePath,
    baseDir: dirname(filePath),
    source,
    disableModelInvocation: parsed.frontmatter.disableModelInvocation === true,
    ...(workspace === undefined ? {} : { workspace }),
  };
  state.skillsByName.set(name, skill);
  state.skills.push(skill);
}

async function scanSkillsDirectory(
  dir: string,
  base: string,
  includeRootFiles: boolean,
  inheritedRules: readonly IgnoreRule[],
  visitedDirs: Set<string>,
  source: "global" | "workspace",
  workspace: string | undefined,
  state: SkillCollectionState,
): Promise<void> {
  const canonicalDirKey = pathKey(await canonicalizePath(dir));
  if (visitedDirs.has(canonicalDirKey)) return;
  visitedDirs.add(canonicalDirKey);

  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const presentNames = new Set<string>();
  for (const entry of entries) presentNames.add(entry.name);
  const localRules = await readIgnoreRules(dir, base, presentNames);
  const rules = localRules.length === 0 ? inheritedRules : [...inheritedRules, ...localRules];

  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

  if (!includeRootFiles) {
    const skillEntry = entries.find((entry) => entry.name === SKILL_FILE);
    if (skillEntry !== undefined) {
      const skillPath = join(dir, SKILL_FILE);
      const relSkillPath = base === "" ? SKILL_FILE : `${base}/${SKILL_FILE}`;
      const info = await statTarget(skillPath);
      if (info?.isFile() && !isIgnoredByRules(rules, relSkillPath, false)) {
        await loadSkillFile(skillPath, source, workspace, state);
        return;
      }
    }
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;

    const fullPath = join(dir, entry.name);
    const relPath = base === "" ? entry.name : `${base}/${entry.name}`;
    let entryIsDir: boolean;
    let entryIsFile: boolean;
    if (entry.isSymbolicLink()) {
      const info = await statTarget(fullPath);
      if (info === undefined) continue;
      entryIsDir = info.isDirectory();
      entryIsFile = info.isFile();
    } else {
      entryIsDir = entry.isDirectory();
      entryIsFile = entry.isFile();
    }

    if (!entryIsDir && !entryIsFile) continue;
    if (isIgnoredByRules(rules, relPath, entryIsDir)) continue;

    if (entryIsDir) {
      await scanSkillsDirectory(
        fullPath,
        relPath,
        false,
        rules,
        visitedDirs,
        source,
        workspace,
        state,
      );
    } else if (includeRootFiles && entryIsFile && entry.name.endsWith(".md")) {
      await loadSkillFile(fullPath, source, workspace, state);
    }
  }
}

async function scanSkillsRoot(
  rootDir: string,
  source: "global" | "workspace",
  workspace: string | undefined,
  state: SkillCollectionState,
): Promise<void> {
  const info = await statTarget(rootDir);
  if (info?.isDirectory() !== true) return;
  await scanSkillsDirectory(rootDir, "", true, [], new Set<string>(), source, workspace, state);
}

export async function discoverSkillsWithDiagnosticsForWorkspaces(
  options: PromptContextOptions,
  workspaces: readonly ResolvedWorkspace[],
): Promise<{
  readonly skills: readonly SkillInfo[];
  readonly diagnostics: readonly SkillDiagnostic[];
}> {
  const state: SkillCollectionState = {
    skills: [],
    skillsByName: new Map(),
    seenFiles: new Set(),
    diagnostics: [],
  };

  const globalHome = options.userHomeDir === null ? undefined : (options.userHomeDir ?? homedir());
  const globalSkillsDir =
    globalHome !== undefined && globalHome !== ""
      ? join(resolve(globalHome), AGENTS_SKILLS_DIR)
      : undefined;
  const [globalSkillsDirKey, hostGlobalSkillsDirKey] = await Promise.all([
    globalSkillsDir === undefined
      ? Promise.resolve(undefined)
      : canonicalizePath(globalSkillsDir).then(pathKey),
    // Never treat the host ~/.agents/skills as a workspace skill when walking non-git temp/home ancestors.
    canonicalizePath(join(resolve(homedir()), AGENTS_SKILLS_DIR)).then(pathKey),
  ]);

  const scannedRoots = new Set<string>();
  const workspaceSkillDirs = await Promise.all(
    workspaces.map(async (workspace) => {
      const candidates = await Promise.all(
        skillAncestorsForWorkspace(workspace).map(async (dir) => {
          const skillsDir = join(dir, AGENTS_SKILLS_DIR);
          const info = await statTarget(skillsDir);
          if (info?.isDirectory() !== true) return undefined;
          const canonicalRootKey = pathKey(await canonicalizePath(skillsDir));
          return { skillsDir, canonicalRootKey };
        }),
      );
      return { workspace: workspace.resolved, candidates };
    }),
  );

  for (const { workspace, candidates } of workspaceSkillDirs) {
    for (const candidate of candidates) {
      if (candidate === undefined) continue;
      if (
        candidate.canonicalRootKey === hostGlobalSkillsDirKey ||
        (globalSkillsDirKey !== undefined && candidate.canonicalRootKey === globalSkillsDirKey)
      ) {
        continue;
      }
      if (scannedRoots.has(candidate.canonicalRootKey)) continue;
      scannedRoots.add(candidate.canonicalRootKey);
      await scanSkillsRoot(candidate.skillsDir, "workspace", workspace, state);
    }
  }

  if (globalSkillsDir !== undefined) {
    const info = await statTarget(globalSkillsDir);
    if (info?.isDirectory()) {
      const canonicalRootKey = pathKey(await canonicalizePath(globalSkillsDir));
      if (!scannedRoots.has(canonicalRootKey)) {
        scannedRoots.add(canonicalRootKey);
        await scanSkillsRoot(globalSkillsDir, "global", undefined, state);
      }
    }
  }

  return {
    skills: state.skills,
    diagnostics: state.diagnostics,
  };
}

export async function discoverSkillsWithDiagnostics(options: PromptContextOptions): Promise<{
  readonly skills: readonly SkillInfo[];
  readonly diagnostics: readonly SkillDiagnostic[];
}> {
  const workspaces = await resolveWorkspaces(options.workspaces);
  return discoverSkillsWithDiagnosticsForWorkspaces(options, workspaces);
}

export async function discoverSkills(options: PromptContextOptions): Promise<SkillInfo[]> {
  const result = await discoverSkillsWithDiagnostics(options);
  return [...result.skills];
}
