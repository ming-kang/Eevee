import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { isRecord } from "../shared/guards.ts";
import { stripBom } from "../shared/json.ts";

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

export type PromptTemplate = {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
};

async function readTemplate(path: string, name: string): Promise<PromptTemplate | undefined> {
  try {
    const text = stripBom(await readFile(path, "utf8")).replace(/\r\n/g, "\n");
    const frontmatter = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/.exec(text);
    const metadata: unknown =
      frontmatter && parseYaml(frontmatter[1] ?? "", { logLevel: "silent" });
    const body = text.slice(frontmatter?.[0].length ?? 0).trim();
    if (!body) return undefined;
    const description =
      isRecord(metadata) && typeof metadata.description === "string"
        ? metadata.description.trim()
        : "";
    const hint = isRecord(metadata) ? metadata["argument-hint"] : undefined;
    return {
      name,
      description: description || (body.split("\n")[0] ?? "").slice(0, 160),
      ...(typeof hint === "string" && hint.trim() ? { argumentHint: hint.trim() } : {}),
      body,
    };
  } catch {
    return undefined;
  }
}

export async function discoverPromptTemplates(
  home: string,
  workspaces: readonly string[],
  only?: string,
) {
  const directories = [
    ...workspaces.flatMap((root) => [
      join(root, ".eevee", "prompts"),
      join(root, ".agents", "prompts"),
    ]),
    join(home, "prompts"),
  ];
  const listings = await Promise.all(
    directories.map((directory) => readdir(directory, { withFileTypes: true }).catch(() => [])),
  );
  const templates = new Map<string, PromptTemplate>();
  for (let dirIndex = 0; dirIndex < directories.length; dirIndex++) {
    const directory = directories[dirIndex] as string;
    const files = listings[dirIndex] ?? [];
    const candidates: { name: string; path: string }[] = [];
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".md")) continue;
      const name = file.name.slice(0, -3);
      if (!NAME.test(name) || name === "compact" || templates.has(name) || (only && only !== name))
        continue;
      candidates.push({ name, path: join(directory, file.name) });
    }
    if (candidates.length === 0) continue;
    const loaded = await Promise.all(
      candidates.map((candidate) => readTemplate(candidate.path, candidate.name)),
    );
    for (const template of loaded) {
      if (!template) continue;
      if (only) return [template];
      if (!templates.has(template.name)) templates.set(template.name, template);
    }
  }
  return [...templates.values()].sort((a, b) => a.name.localeCompare(b.name, "en"));
}

function parseArgs(raw: string): string[] {
  const args: string[] = [];
  let quote: string | undefined;
  let value: string | undefined;
  for (let index = 0; index < raw.length; index++) {
    const char = raw.charAt(index);
    const next = raw.charAt(index + 1);
    if (char === "\\" && quote !== "'" && next && /[\s"'\\]/.test(next)) {
      value = (value ?? "") + next;
      index++;
    } else if (quote) {
      if (quote === char) quote = undefined;
      else value = (value ?? "") + char;
    } else if (char === "'" || char === '"') {
      quote = char;
      value ??= "";
    } else if (/\s/.test(char)) {
      if (value !== undefined) args.push(value);
      value = undefined;
    } else {
      value = (value ?? "") + char;
    }
  }
  if (value !== undefined) args.push(value);
  return args;
}

export function substitutePromptArgs(body: string, raw: string): string {
  const args = parseArgs(raw);
  return body.replace(/\$\{(\d+):-([^}]*)\}|\$(@|\d+)/g, (_, fallbackIndex, fallback, token) =>
    token === "@" ? args.join(" ") : args[Number(fallbackIndex ?? token) - 1] || fallback || "",
  );
}

export async function expandPromptTemplate(
  home: string,
  workspaces: readonly string[],
  text: string,
) {
  const match = /^\/([a-zA-Z0-9][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const name = match?.[1];
  if (!name || name === "compact") return text;
  const [template] = await discoverPromptTemplates(home, workspaces, name);
  return template ? substitutePromptArgs(template.body, match?.[2] ?? "") : text;
}
