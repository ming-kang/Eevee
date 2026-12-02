export {
  BASE_EXTENSION,
  type BaseExtensionOptions,
  createBaseExtension,
} from "./base-extension.ts";
export {
  CONTEXT_FILE,
  CONTEXT_FILENAMES,
  type ContextFile,
  discoverContextFiles,
} from "./context-files.ts";
export { type ContextDiscovery, discoverContext } from "./discovery.ts";
export type { PromptContextOptions } from "./git-worktree.ts";
export {
  type ExpandSkillsResult,
  expandSkillReferences,
  type InvokedSkill,
  type SkillInvocationResult,
} from "./skill-invocation.ts";
export {
  AGENTS_SKILLS_DIR,
  discoverSkills,
  discoverSkillsWithDiagnostics,
  parseSkillFrontmatter,
  resolveSkillTriggerMode,
  SKILL_FILE,
  type SkillDiagnostic,
  type SkillInfo,
  type SkillPolicyMap,
  type SkillTriggerMode,
  stripSkillFrontmatter,
} from "./skills-discovery.ts";
export {
  getToolPromptMeta,
  renderRulesSection,
  renderToolsSection,
  resolveToolPromptMeta,
  type ToolPromptMeta,
  withToolPromptMeta,
} from "./tool-meta.ts";
