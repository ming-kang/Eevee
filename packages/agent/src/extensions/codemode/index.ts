import type { Context } from "@earendil-works/chord/context";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import { defineExtension, type ToolExecutionApi } from "@earendil-works/pi-durable";
import {
  type CodemodeToolInput,
  createCodemodeExtension as createDurableCodemodeExtension,
} from "@earendil-works/pi-durable/codemode";
import { withToolPromptMeta } from "../../context/tool-meta.ts";
import { AGENT_EXTENSIONS } from "../index.ts";

const MEMORY_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function withDefaultTimeoutMs(code: string, defaultMs: number): string {
  if (!Number.isSafeInteger(defaultMs) || defaultMs <= 0 || defaultMs > MAX_TIMEOUT_MS) return code;
  const parsed = parseCodemodeSource(code);
  if (parsed.options.timeoutMs !== undefined) return code;
  const directive = `// @options: ${JSON.stringify({
    ...(parsed.options.maxOutputTokens === undefined
      ? {}
      : { max_output_tokens: parsed.options.maxOutputTokens }),
    timeout_ms: defaultMs,
  })}`;
  return parsed.code.startsWith("\n") ? directive + parsed.code : `${directive}\n${code}`;
}

export function createCodemodeExtension(options: { readonly timeoutMs?: number } = {}) {
  const defaultMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sandbox = new CodemodeSandbox({ memoryLimitBytes: MEMORY_BYTES });
  const upstream = createDurableCodemodeExtension({ sandbox, models: false });
  const defaultSeconds = Math.round(defaultMs / 1000);
  const timeoutGuideline = `Scripts default to a ${defaultSeconds}s timeout; set // @options: {"timeout_ms": ...} on line 1 to override.`;
  const tools = (upstream.tools ?? []).map((tool) =>
    withToolPromptMeta(
      {
        ...tool,
        description: `${tool.description}\n\nDefault timeout: ${defaultSeconds}s total across parks and resumes. To change it, put // @options: {"timeout_ms": 60000} on the first line.`,
        execute: (args: CodemodeToolInput, api: ToolExecutionApi, context: Context) =>
          tool.execute({ ...args, code: withDefaultTimeoutMs(args.code, defaultMs) }, api, context),
      },
      {
        promptSnippet: "Run JavaScript that calls tools",
        promptGuidelines: [
          "Use codemode when it helps to batch independent calls (Promise.allSettled), chain tools, or filter large results.",
          timeoutGuideline,
        ],
      },
    ),
  );
  return defineExtension({ ...upstream, name: AGENT_EXTENSIONS.codemode, tools });
}
