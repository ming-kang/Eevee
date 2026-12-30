import { sanitizeOutput } from "@eevee/protocol";
import type { Locale } from "../i18n.ts";
import { stripThinkingBlocks } from "../surfaces/history/lookup.ts";
import type { CodeModeChild, CodeModeStepInput } from "./codemode-model.ts";
import { statusLabel } from "./codemode-summary.ts";

export type CodeModeChildPresentation = {
  readonly statusLabel: string;
  readonly argsPreview?: string;
  readonly argsNote?: string;
  readonly errorText?: string;
  readonly resultNote: string;
};

export type CodeModeScriptDetails = {
  readonly scriptOutput: string;
  readonly scriptDiagnostics: readonly string[];
  readonly scriptErrorFirstLine?: string;
  readonly fullOutputPath?: string;
};

function publicArgs(value: unknown): unknown {
  const stripped = stripThinkingBlocks(value);
  if (Array.isArray(stripped)) return stripped.map(publicArgs);
  if (stripped !== null && typeof stripped === "object") {
    return Object.fromEntries(
      Object.entries(stripped)
        .filter(([key]) => key !== "signature" && key !== "thinkingSignature")
        .map(([key, item]) => [key, publicArgs(item)]),
    );
  }
  return stripped;
}

export function codeModeChildPresentation(
  child: CodeModeChild,
  locale: Locale,
): CodeModeChildPresentation {
  const zh = locale === "zh-CN";
  const argsPreview =
    child.argsState === "full" && child.parsedArgs !== undefined
      ? JSON.stringify(publicArgs(child.parsedArgs), null, 2)
      : undefined;
  const argsNote = zh
    ? child.argsState === "cut"
      ? "仅保留了参数预览"
      : child.argsState === "missing"
        ? "参数未记录"
        : undefined
    : child.argsState === "cut"
      ? "Only an argument preview was recorded"
      : child.argsState === "missing"
        ? "Arguments not recorded"
        : undefined;
  const errorText = child.status === "error" ? child.error : undefined;
  return {
    statusLabel: statusLabel(child.status, locale),
    ...(argsPreview !== undefined ? { argsPreview } : {}),
    ...(argsNote !== undefined ? { argsNote } : {}),
    ...(errorText !== undefined ? { errorText } : {}),
    resultNote: zh ? "子调用输出未记录" : "Child output not recorded",
  };
}

function scriptText(output: unknown): string {
  if (typeof output === "string") return output;
  if (!Array.isArray(output)) return "";
  return output
    .filter(
      (block): block is Record<string, unknown> =>
        block !== null &&
        typeof block === "object" &&
        !Array.isArray(block) &&
        block.type === "text",
    )
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .join("\n");
}

function firstErrorLine(scriptOutput: string): string | undefined {
  const lines = scriptOutput.split("\n").map((line) => line.trim());
  const marker = lines.indexOf("Script error:");
  const candidate =
    marker !== -1
      ? lines.slice(marker + 1).find((line) => line.length > 0)
      : lines.find((line) => /^(?:[A-Za-z]*Error|Script timed out):/.test(line));
  if (!candidate) return undefined;
  return candidate.length > 140 ? `${candidate.slice(0, 137)}…` : candidate;
}

export function codeModeScriptDetails(step: CodeModeStepInput): CodeModeScriptDetails {
  const rawText = scriptText(step.output)
    .replace(/<harness>\n[\s\S]*?\n<\/harness>/g, "")
    .replace(/^Script [^\n]+\n(?:Wall time[^\n]*\n)?Output:\n\n?/, "");
  const scriptOutput = sanitizeOutput(rawText).trim();
  const details =
    step.details !== null && typeof step.details === "object"
      ? (step.details as Record<string, unknown>)
      : undefined;
  const fullOutputPath =
    details && typeof details.fullOutputPath === "string" && details.fullOutputPath
      ? details.fullOutputPath
      : undefined;
  const scriptDiagnostics = Array.isArray(step.diagnostics)
    ? step.diagnostics.flatMap((item) =>
        item !== null &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        item.code !== "aborted" &&
        typeof (item as Record<string, unknown>).message === "string"
          ? [sanitizeOutput((item as Record<string, unknown>).message as string).trim()]
          : [],
      )
    : [];
  const cleanDiagnostics = scriptDiagnostics.filter(Boolean);
  const errorLine = firstErrorLine(scriptOutput);
  return {
    scriptOutput,
    scriptDiagnostics: cleanDiagnostics,
    ...(errorLine !== undefined ? { scriptErrorFirstLine: errorLine } : {}),
    ...(fullOutputPath !== undefined ? { fullOutputPath } : {}),
  };
}
