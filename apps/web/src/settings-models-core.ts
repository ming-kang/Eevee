import type { ModelChoice, ModelInfo, ThinkingLevel } from "@eevee/protocol";
import { thinkingLevels } from "./model-picker-core.ts";

export type ModelSettingsView = "daily" | "providers";

export type CanonicalSettingsSection = "general" | "models" | "skills" | "mcp" | "usage";

export type SettingsSection = CanonicalSettingsSection | "providers";

export type SettingsLocation = {
  tab: CanonicalSettingsSection;
  modelView: ModelSettingsView;
  target?: string;
};

export function settingsLocation(section: SettingsSection, target?: string): SettingsLocation {
  if (section === "providers") return { tab: "models", modelView: "providers", target };
  return { tab: section, modelView: "daily", target };
}

export function attentionTarget(
  current: SettingsLocation,
  problem: { section?: "providers" | "models"; provider?: string },
): { section: SettingsSection; target?: string } | undefined {
  if (!problem.section) return undefined;
  if (problem.section === "providers") {
    if (
      current.tab === "models" &&
      current.modelView === "providers" &&
      (!problem.provider || current.target === problem.provider)
    )
      return undefined;
    return { section: "providers", target: problem.provider };
  }
  if (current.tab === "models" && current.modelView === "daily") return undefined;
  return { section: "models", target: undefined };
}

export function addedProviderNeedsDetail(provider: {
  configured: boolean;
  models: readonly unknown[];
  authMethods: { apiKey: boolean; oauth: boolean; apiKeyLogin?: boolean };
}): boolean {
  if (!provider.configured && (provider.authMethods.apiKey || provider.authMethods.oauth))
    return true;
  return provider.models.length === 0;
}

export function hasThinkingChoice(model: ModelInfo | undefined) {
  return thinkingLevels(model).length > 1;
}

export function effectiveThinkingLevel(
  model: ModelInfo,
  choice: ModelChoice,
): ThinkingLevel | undefined {
  const levels = thinkingLevels(model);
  if (choice.thinkingLevel && levels.includes(choice.thinkingLevel)) return choice.thinkingLevel;
  if (levels.includes("off")) return "off";
  return levels[0];
}
