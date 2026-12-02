import { type ContextFile, discoverContextFilesForWorkspaces } from "./context-files.ts";
import { type PromptContextOptions, resolveWorkspaces } from "./git-worktree.ts";
import {
  discoverSkillsWithDiagnosticsForWorkspaces,
  type SkillDiagnostic,
  type SkillInfo,
} from "./skills-discovery.ts";

export type ContextDiscovery = {
  readonly contextFiles: readonly ContextFile[];
  readonly skills: readonly SkillInfo[];
  readonly skillDiagnostics: readonly SkillDiagnostic[];
};

export async function discoverContext(options: PromptContextOptions): Promise<ContextDiscovery> {
  const workspaces = await resolveWorkspaces(options.workspaces);
  const [contextFiles, skillsResult] = await Promise.all([
    discoverContextFilesForWorkspaces(options, workspaces),
    discoverSkillsWithDiagnosticsForWorkspaces(options, workspaces),
  ]);
  return {
    contextFiles,
    skills: skillsResult.skills,
    skillDiagnostics: skillsResult.diagnostics,
  };
}
