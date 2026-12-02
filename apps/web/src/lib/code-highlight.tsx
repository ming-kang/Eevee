import { common, createLowlight } from "lowlight";
import type { ReactNode } from "react";

const lowlight = createLowlight(common);

const LANG_ALIASES: Readonly<Record<string, string>> = {
  mjs: "javascript",
  cjs: "javascript",
  js: "javascript",
  jsx: "javascript",
  mts: "typescript",
  cts: "typescript",
  ts: "typescript",
  tsx: "typescript",
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  ps1: "powershell",
  psm1: "powershell",
  yml: "yaml",
  jsonc: "json",
  py: "python",
  rb: "ruby",
  rs: "rust",
  md: "markdown",
  mdx: "markdown",
  htm: "xml",
  html: "xml",
  svg: "xml",
};

type HastChildren = ReturnType<typeof lowlight.highlight>["children"];

export function resolveHighlightLanguage(hint: string | undefined): string | undefined {
  if (!hint) return undefined;
  const raw = hint.trim().toLowerCase().split(/\s+/)[0] ?? "";
  const key = LANG_ALIASES[raw] ?? raw;
  return key && lowlight.registered(key) ? key : undefined;
}

export function languageFromPath(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  const clean = filePath.replace(/\\/g, "/");
  const base = clean.slice(clean.lastIndexOf("/") + 1).toLowerCase();
  if (base === "dockerfile") return resolveHighlightLanguage("dockerfile");
  if (base === "makefile") return resolveHighlightLanguage("makefile");
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return undefined;
  return resolveHighlightLanguage(base.slice(dot + 1));
}

function renderHast(nodes: HastChildren, prefix: string): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${prefix}.${index}`;
    if (node.type === "text") return node.value;
    if (node.type !== "element") return null;
    const rawCls = node.properties?.className;
    const className = Array.isArray(rawCls)
      ? rawCls.filter((c): c is string => typeof c === "string").join(" ")
      : undefined;
    return (
      <span key={key} className={className}>
        {renderHast(node.children, key)}
      </span>
    );
  });
}

export function highlightCode(code: string, lang: string | undefined): ReactNode {
  const language = resolveHighlightLanguage(lang);
  if (!language || code.length > 80_000) return code;
  try {
    const tree = lowlight.highlight(language, code);
    return renderHast(tree.children, "hl");
  } catch {
    return code;
  }
}

export function highlightCodeLine(line: string, lang: string | undefined): ReactNode {
  if (!line || !lang || line.length > 1200) return line;
  return highlightCode(line, lang);
}
