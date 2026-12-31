import { defineExtension, type PromptInput, section } from "@earendil-works/pi-durable";
import { escapeXml, escapeXmlAttr } from "../shared/xml.ts";
import type { ContextFile } from "./context-files.ts";
import { type ContextDiscovery, discoverContext } from "./discovery.ts";
import type { PromptContextOptions } from "./git-worktree.ts";
import { replyRecoveryHook, replyRecoveryTask } from "./reply-recovery.ts";
import {
  resolveSkillTriggerMode,
  type SkillInfo,
  type SkillPolicyMap,
} from "./skills-discovery.ts";

export const BASE_EXTENSION = "eevee.base";

type BaseExtensionOptions = Omit<PromptContextOptions, "workspaces"> & {
  readonly workspaces?: readonly string[] | (() => readonly string[]);
  readonly skillPolicy?: SkillPolicyMap | (() => SkillPolicyMap | undefined);
};

function renderContextFiles(files: readonly ContextFile[]): string | undefined {
  const parts = files
    .map((file) => {
      const trimmed = file.content.trim();
      if (trimmed === "") return undefined;
      const attrs =
        file.workspace === undefined
          ? `path="${escapeXmlAttr(file.path)}"`
          : `path="${escapeXmlAttr(file.path)}" workspace="${escapeXmlAttr(file.workspace)}"`;
      return `<context-file ${attrs}>\n${trimmed}\n</context-file>`;
    })
    .filter((part): part is string => part !== undefined);
  if (parts.length === 0) return undefined;
  return ["Project instructions (already loaded):", ...parts].join("\n\n");
}

function renderSkills(
  skills: readonly SkillInfo[],
  reader: "read" | "bash" | "powershell" | undefined,
  policy?: SkillPolicyMap,
): string | undefined {
  if (reader === undefined) return undefined;
  const visible = skills.filter((skill) => resolveSkillTriggerMode(skill, policy) === "model");
  if (visible.length === 0) return undefined;
  const entries = visible
    .map(
      (skill) =>
        `  <skill>\n    <name>${escapeXml(skill.name)}</name>\n    <description>${escapeXml(skill.description)}</description>\n    <location>${escapeXml(skill.path)}</location>\n  </skill>`,
    )
    .join("\n");
  return [
    "The following skills provide specialized instructions for specific tasks.",
    `Use ${reader} to load a skill's file when the task matches its description.`,
    "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
    "",
    "<available_skills>",
    entries,
    "</available_skills>",
  ].join("\n");
}

function skillReader(agent: PromptInput["agent"]): "read" | "bash" | "powershell" | undefined {
  const toolNames = agent.tools.map((tool) => tool.name);
  if (toolNames.includes("read")) return "read";
  if (toolNames.includes("bash")) return "bash";
  if (toolNames.includes("powershell")) return "powershell";
  return undefined;
}

function renderRules(tools: readonly { readonly name: string }[]): string | undefined {
  if (tools.length === 0) return undefined;
  const offered = new Set(tools.map((tool) => tool.name));
  const rules: string[] = [];
  if (!offered.has("grep") && !offered.has("find") && !offered.has("ls")) {
    if (offered.has("bash")) rules.push("bash can list and search files (ls, rg, find).");
    else if (offered.has("powershell")) rules.push("powershell can list and search files.");
  }
  rules.push("Show file paths clearly when working with files");
  return rules.map((rule) => `- ${rule}`).join("\n");
}

export const DISCOVERY_CACHE_TTL_MS = 10_000;

export type DiscoveryCacheHooks = {
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly scan?: (options: PromptContextOptions) => Promise<ContextDiscovery>;
};

export function createDiscoveryCache(
  options: BaseExtensionOptions,
  hooks: DiscoveryCacheHooks = {},
): (fallbackCwd: string | undefined) => Promise<ContextDiscovery> {
  const ttlMs = hooks.ttlMs ?? DISCOVERY_CACHE_TTL_MS;
  const now = hooks.now ?? (() => Date.now());
  const scan = hooks.scan ?? discoverContext;
  let cache:
    | { readonly key: string; readonly at: number; readonly value: Promise<ContextDiscovery> }
    | undefined;

  return (fallbackCwd) => {
    const configured =
      typeof options.workspaces === "function" ? options.workspaces() : options.workspaces;
    const workspaces = configured ?? (fallbackCwd === undefined ? undefined : [fallbackCwd]);
    const key = JSON.stringify([
      workspaces ?? null,
      options.globalDir ?? null,
      options.userHomeDir ?? null,
      configured === undefined ? (fallbackCwd ?? null) : null,
    ]);
    const at = now();
    if (cache !== undefined && cache.key === key && at - cache.at < ttlMs) {
      return cache.value;
    }
    const value = Promise.resolve()
      .then(() =>
        scan({
          globalDir: options.globalDir,
          userHomeDir: options.userHomeDir,
          workspaces,
        }),
      )
      .catch((error: unknown) => {
        if (cache?.value === value) cache = undefined;
        throw error;
      });
    cache = { key, at, value };
    return value;
  };
}

export function createBaseExtension(options: BaseExtensionOptions = {}) {
  const discoverCached = createDiscoveryCache(options);
  const discoverOnce = (input: PromptInput): Promise<ContextDiscovery> =>
    discoverCached(input.agent.cwd);

  return defineExtension({
    name: BASE_EXTENSION,
    tasks: [replyRecoveryTask],
    hooks: [replyRecoveryHook],
    sections: [
      section(
        "preamble",
        async () =>
          "You are an Eevee agent, a coding assistant built on pi-durable. Help the user inspect files, run commands, and modify code.",
        { tag: false },
      ),
      section("rules", (input) => renderRules(input.agent.tools)),
      section("model", ({ agent: { model } }) =>
        model === undefined
          ? undefined
          : `You are powered by ${escapeXml(model.modelId)} (provider: ${escapeXml(model.provider)}).`,
      ),
      section(
        "cwd",
        ({ env }) =>
          env?.cwd?.replace(/\\/g, "/") ?? "Unavailable. No local execution environment.",
      ),
      section("agent-context", async (input) => {
        const discovery = await discoverOnce(input);
        return renderContextFiles(discovery.contextFiles);
      }),
      section("skills", async (input) => {
        const discovery = await discoverOnce(input);
        const reader = skillReader(input.agent);
        const policy =
          typeof options.skillPolicy === "function" ? options.skillPolicy() : options.skillPolicy;
        return renderSkills(discovery.skills, reader, policy);
      }),
    ],
  });
}
